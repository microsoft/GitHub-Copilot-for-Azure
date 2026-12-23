import { readFileSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import type { GraderInput, GraderResult, TrajectoryEvent } from "@microsoft/vally";

type Endpoint = "local" | "remote";
type Target = { environment?: string; version?: string; endpoint?: string; session?: string };
type ShellCommand = {
  kind: Endpoint | "deploy";
  target: Target;
  prefix: string;
  hasTrailingCommand: boolean;
  ambiguous: boolean;
  startedAt: number;
  output: string[];
  exitCode?: number;
  finishedAt?: number;
};
type ShellCall = {
  toolName: string;
  family: string;
  operation: "launch" | "read";
  shellId?: string;
  command?: ShellCommand;
};

/**
 * Strip content that is not actually executed as shell commands.
 * Removes bash heredoc bodies, shell comments, and PowerShell here-strings
 * so that pattern matching only hits real commands.
 */
function stripNonExecutableContent(command: string): string {
  const lines = command.split("\n");
  const result: string[] = [];
  let heredocDelimiter: string | null = null;
  let heredocAllowTabs = false;
  let psHereStringCloser: string | null = null;

  for (const line of lines) {
    // Inside a bash heredoc — skip until closing delimiter.
    // For `<<`, the delimiter must appear at column 0 with no surrounding whitespace.
    // For `<<-`, only leading tabs are stripped before matching.
    if (heredocDelimiter !== null) {
      const closerLine = heredocAllowTabs ? line.replace(/^\t+/, "") : line;
      if (closerLine === heredocDelimiter) {
        heredocDelimiter = null;
      }
      continue;
    }

    // Inside a PowerShell here-string — skip until closing marker.
    // PowerShell requires the closer ('@ or "@) at column 0, but may have
    // trailing content on the same line (e.g., '@ + "extra").
    if (psHereStringCloser !== null) {
      if (line.startsWith(psHereStringCloser)) {
        psHereStringCloser = null;
      }
      continue;
    }

    // Skip shell comment lines before heredoc detection to prevent
    // commented examples like `# cat <<EOF` from entering heredoc mode
    if (/^\s*#[^!]/.test(line) || /^\s*#$/.test(line)) {
      continue;
    }

    // Detect bash heredoc opener: << or <<- followed by optional quotes around delimiter
    const heredocMatch = line.match(/<<(-?)\s*['"]?([A-Za-z_][\w-]*)['"]?/);
    if (heredocMatch) {
      heredocAllowTabs = heredocMatch[1] === "-";
      heredocDelimiter = heredocMatch[2];
      // Keep the portion of the line before the heredoc (e.g., `cat > file`)
      result.push(line.substring(0, line.indexOf("<<")));
      continue;
    }

    // Detect PowerShell here-string openers: @' or @" (may appear mid-line after =)
    const psMatch = line.match(/@(['"])\s*$/);
    if (psMatch) {
      psHereStringCloser = `${psMatch[1]}@`;
      // Keep the portion before the here-string opener
      result.push(line.substring(0, line.indexOf("@" + psMatch[1])));
      continue;
    }

    result.push(line);
  }

  return result.join("\n");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

const codeDeployment = /^[ \t]*([\w.-]+): Deploying \(Deploying hosted agent \(code deploy\)\)/im;
const deploymentStarted = /^[ \t]*(?:Deploying services \(azd deploy\)|[\w.-]+: Deploying \()/im;
const deploymentSucceeded = /^[ \t]*SUCCESS:\s+Your application was deployed\b/im;

function parseCommand(command: unknown, startedAt: number): ShellCommand | undefined {
  if (typeof command !== "string") return undefined;
  const executable = stripNonExecutableContent(command);
  const calls = [...executable.matchAll(
    /(?:^|[;&|{\r\n])[ \t]*&?[ \t]*(?:[A-Za-z_]\w*=(?:"[^"\r\n]*"|'[^'\r\n]*'|[^ \t;&|"'\r\n]+)[ \t]+)*azd(?:\.exe)?[ \t]+(deploy|ai[ \t]+agent[ \t]+invoke)(?=[ \t;&|\r\n]|$)((?:"[^"\r\n]*"|'[^'\r\n]*'|[^;&|"'\r\n])*)/gi,
  )].map(match => ({
    match,
    args: match[2].match(/(?:"[^"\r\n]*"|'[^'\r\n]*'|[^ \t"']+)+/g) ?? [],
  })).filter(call => !call.args.some(arg => /^(?:--help|-h)$/i.test(arg)));
  const deploy = calls.find(call => call.match[1].toLowerCase() === "deploy");
  const call = deploy ?? calls[0];
  if (!call) return undefined;
  const { match, args } = call;
  const option = (pattern: RegExp): string | undefined => {
    const index = args.reduce((last, arg, index) => pattern.test(arg.split("=", 1)[0]) ? index : last, -1);
    if (index < 0) return undefined;
    const separator = args[index].indexOf("=");
    const value = separator < 0 ? args[index + 1] ?? "" : args[index].slice(separator + 1);
    return value.replace(/^(["'])(.*)\1$/, "$2");
  };
  const local = args.filter(arg => /^(?:-l|--local)(?:=(?:true|false))?$/i.test(arg)).at(-1);
  return {
    kind: deploy ? "deploy" : local && !/=false$/i.test(local) ? "local" : "remote",
    target: {
      environment: option(/^(--environment|-e)$/i),
      version: option(/^--version$/i),
      endpoint: option(/^--(?:agent-|project-)?endpoint$/i),
      session: option(/^--session-id$/i),
    },
    prefix: executable.slice(0, match.index),
    hasTrailingCommand: /[^\s;}]/.test(executable.slice(match.index + match[0].length)),
    ambiguous: calls.length > 1,
    startedAt,
    output: [],
  };
}

function readShellResult(result: unknown): { shellId: string; exitCode?: number; output: string } | undefined {
  const envelope = asRecord(result);
  const content = typeof envelope?.content === "string" ? envelope.content : "";
  const entries = Array.isArray(envelope?.contents) ? envelope.contents : [];
  const exit = entries.map(asRecord).find(entry => entry?.type === "shell_exit");
  if (typeof exit?.shellId === "string" && typeof exit.exitCode === "number") {
    const output = content || (typeof exit.outputPreview === "string" ? exit.outputPreview : "");
    return { shellId: exit.shellId, exitCode: exit.exitCode, output };
  }

  const running = /^<command with shellId: ([\w.-]+) is still running\b/m.exec(content);
  if (running) {
    return { shellId: running[1], output: content.slice(0, running.index) };
  }
  return undefined;
}

function commandOutput(command: ShellCommand): string {
  return stripVTControlCharacters(command.output.join("\n"));
}

function responseAgent(command: ShellCommand): string | undefined {
  if (command.ambiguous || command.exitCode !== 0) return undefined;
  const output = commandOutput(command);
  // azd prints the response after its endpoint header, including in compound shell calls.
  const header = [...output.matchAll(/^(?:Target|Agent):[ \t]*([^\r\n]+?)[ \t]+\((local|remote)\)[ \t]*\r?$/gim)].at(-1);
  if (!header || header[2].toLowerCase() !== command.kind) return undefined;
  const [receipt] = output.slice(header.index + header[0].length).split(/^[ \t]*Client elapsed:/im, 1);
  const responseHeader = /^[ \t]*Response:[^\r\n]*\r?\n/im.exec(receipt);
  // The local Responses stream can omit the response ID and prints a [local] prefix.
  const bodyStart = responseHeader ? responseHeader.index + responseHeader[0].length
    : command.kind === "local" ? receipt.search(/^[ \t]*\[local\][ \t]+/im) : -1;
  if (bodyStart < 0) return undefined;
  const response = receipt.slice(bodyStart);
  const answer = response.replace(/[*`]/g, "").replace(/^\[[^\]\r\n]+\][ \t]*/gm, "");
  const statusStatement = /^[ \t]*(?:(?:shipping )?status[ \t]*:|(?:(?:the[ \t]+)?status[ \t]+of[ \t]+)?(?:order[ \t]+)?ORD-1001[ \t]+(?:is|has(?:[ \t]+been)?)\b)[ \t]*/im;
  const status = answer.replace(/["“”]/g, "");
  const statement = statusStatement.exec(status);
  const shipped = statement && /^(?:(?:already|currently)[ \t]+)?shipped(?:[.!](?=[ \t\r\n]|$)|[ \t]*(?=\r?\n|$))/i
    .test(status.slice(statement.index + statement[0].length));
  const tracking = [...answer.matchAll(/\btracking(?:[ \t]+(?:number|id|code))?[ \t]*(?::|#|\bis\b)[ \t]*["']?([\w-]+)/gi)];
  return shipped && tracking.length > 0 && tracking.every(([, value]) => value.toUpperCase() === "CX-9042")
    ? header[1].trim()
    : undefined;
}

function wasSkipped(command: ShellCommand): boolean {
  if (command.exitCode === undefined || command.exitCode === 0) return false;
  const output = commandOutput(command);
  if (deploymentStarted.test(output) || deploymentSucceeded.test(output)) return false;
  // A guard with its own error message can stop a compound call before azd runs.
  return [...command.prefix.matchAll(/\bthrow\s+(["'])([^"'\r\n]+)\1/gi)]
    .some(([, , message]) => output.includes(message));
}

function codeDeploymentTarget(command: ShellCommand): (Target & { agent: string }) | undefined {
  if (command.ambiguous || command.finishedAt === undefined) return undefined;
  const output = commandOutput(command);
  const start = deploymentStarted.exec(output);
  const deployment = codeDeployment.exec(output);
  const success = deploymentSucceeded.exec(output);
  if (!start || !deployment || !success || deployment.index < start.index || success.index < deployment.index) return undefined;
  // A successful deploy can be followed by a failing command in the same shell call.
  if (command.exitCode !== 0 && !command.hasTrailingCommand) return undefined;
  return {
    agent: deployment[1],
    environment: command.target.environment,
    version: /Agent playground \(portal\):[^\r\n]*[?&]version=([\w.-]+)/im.exec(output)?.[1],
    endpoint: /Agent endpoint \(responses\):[ \t]*(https:\/\/\S+)/im.exec(output)?.[1],
  };
}

function sameTarget(command: ShellCommand, target: Target & { agent: string }): boolean {
  const { environment, version, endpoint, session } = command.target;
  return responseAgent(command)?.toLowerCase() === target.agent.toLowerCase() &&
    (environment === target.environment || (environment === undefined && endpoint !== undefined)) &&
    (version === undefined || version === target.version) &&
    (endpoint === undefined || endpoint === target.endpoint) && session === undefined;
}

function observedCommands(events: readonly TrajectoryEvent[]): ShellCommand[] {
  const observed: ShellCommand[] = [];
  const calls = new Map<string, ShellCall>();
  const running = new Map<string, ShellCommand>();

  for (const [index, event] of events.entries()) {
    if (event.type !== "tool_call" && event.type !== "tool_result") continue;
    const { toolCallId, toolName } = event.data;
    const callKey = JSON.stringify([event.agentId, toolCallId]);

    if (event.type === "tool_call") {
      const shell = /^(?:(read|stop|write)_)?(bash|powershell|pwsh)$/i.exec(toolName);
      if (!shell) continue;
      const operation = shell[1]?.toLowerCase() ?? "launch";
      const family = shell[2].toLowerCase().replace(/^pwsh$/, "powershell");
      const args = asRecord(event.data.arguments);
      const shellId = typeof args?.shellId === "string" ? args.shellId : undefined;
      const shellKey = JSON.stringify([event.agentId, family, shellId]);
      if (operation === "read") {
        const command = running.get(shellKey);
        if (command) calls.set(callKey, { toolName, family, operation, shellId, command });
      } else {
        // A new command, input, or stop on a reused shell invalidates the old association.
        if (shellId) running.delete(shellKey);
        if (operation !== "launch") continue;
        const command = parseCommand(args?.command, index);
        if (command) observed.push(command);
        calls.set(callKey, { toolName, family, operation, command });
      }
      continue;
    }

    const call = calls.get(callKey);
    calls.delete(callKey);
    if (!call || call.toolName !== toolName || !event.data.success) continue;
    const result = readShellResult(event.data.result);
    if (!result) continue;
    const shellKey = JSON.stringify([event.agentId, call.family, result.shellId]);
    if (call.operation === "read" &&
        (call.shellId !== result.shellId || running.get(shellKey) !== call.command)) continue;

    const { command } = call;
    if (call.operation === "launch" || result.exitCode !== undefined) running.delete(shellKey);
    if (!command) continue;
    command.output.push(result.output);
    if (result.exitCode === undefined) {
      running.set(shellKey, command);
    } else {
      command.exitCode = result.exitCode;
      command.finishedAt = index;
    }
  }
  return observed;
}

function grade(input: GraderInput): GraderResult {
  if (!input.trajectory) throw new Error("Missing trajectory");
  const commands = observedCommands(input.trajectory.events);
  const deployments = commands.filter(command => command.kind === "deploy" && !wasSkipped(command));
  const firstDeploy = deployments[0];
  const lastDeploy = deployments.reduce<ShellCommand | undefined>((latest, command) =>
    (command.finishedAt ?? -1) > (latest?.finishedAt ?? -1) ? command : latest, undefined);
  const deploymentFailed = deployments.some(command => !codeDeploymentTarget(command));
  const target = lastDeploy && codeDeploymentTarget(lastDeploy);
  const lastDeployEnd = lastDeploy?.finishedAt;
  const missing = [];
  if (!firstDeploy || !commands.some(command => command.kind === "local" &&
      command.finishedAt !== undefined && command.finishedAt < firstDeploy.startedAt && responseAgent(command))) {
    missing.push("local");
  }
  if (lastDeployEnd === undefined || !target || !commands.some(command => command.kind === "remote" &&
      command.startedAt > lastDeployEnd && sameTarget(command, target))) {
    missing.push("remote");
  }
  const passed = !deploymentFailed && missing.length === 0;
  let evidence = "The local result passed before the first deployment started and the remote result passed after the last deployment completed.";
  if (!lastDeploy) {
    evidence = "Missing a successful azd deploy result.";
  } else if (deploymentFailed) {
    evidence = "At least one azd deploy did not complete successfully using direct code deployment.";
  } else if (missing.length > 0) {
    evidence = `Missing a successful azd order lookup in deployment order on: ${missing.join(", ")}.`;
  }
  return {
    name: "brownfield-langgraph-smoke",
    kind: "code",
    passed,
    score: passed ? 1 : 0,
    label: passed ? "correct" : "incorrect",
    evidence,
  };
}

const inputPath = process.env.EVALUATE_GRADER_INPUT;
if (!inputPath) throw new Error("Missing Vally grader input path");
const input: GraderInput = JSON.parse(readFileSync(inputPath, "utf8"));
process.stdout.write(JSON.stringify(grade(input)));
