import type { Grader, GraderInput, GraderMetadata, GraderResult, TrajectoryEvent } from "@microsoft/vally";
import { stripNonExecutableContent } from "../utils/evaluate.ts";

type Endpoint = "local" | "remote";
type CommandKind = Endpoint | "deploy";
type ShellCommand = { kind: CommandKind; startedAt: number; output: string[] };
type SuccessfulCommand = { kind: CommandKind; startedAt: number; finishedAt: number };
type ShellCall = {
  toolName: string;
  family: string;
  operation: "launch" | "read";
  shellId?: string;
  command?: ShellCommand;
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function getCommandKind(command: unknown): CommandKind | undefined {
  if (typeof command !== "string") return undefined;
  const calls = [...stripNonExecutableContent(command).matchAll(
    /(?:^|[;&|{\r\n])[ \t]*&?[ \t]*azd(?:\.exe)?[ \t]+(deploy|ai[ \t]+agent[ \t]+invoke)(?=[ \t;&|\r\n]|$)(?:[ \t]+([^;&|\r\n]*))?/gi,
  )];
  // A compound shell call has one result for all the commands it executes.
  if (calls.length !== 1) return undefined;
  const [, operation, args = ""] = calls[0];
  if (/(?:^|\s)(?:--help|-h)(?=\s|$)/i.test(args)) return undefined;
  if (operation.toLowerCase() === "deploy") return "deploy";
  return /(?:^|\s)--local(?:=true)?(?=\s|$)/i.test(args) ? "local" : "remote";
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

function hasExpectedOutput(command: ShellCommand): boolean {
  const output = command.output.join("\n");
  if (command.kind === "deploy") return /\bSUCCESS:\s+Your application was deployed\b/i.test(output);
  // azd prints the response after its endpoint header, including in compound shell calls.
  const header = [...output.matchAll(/^(?:Target|Agent):[^\r\n]*\((local|remote)\)[ \t]*\r?$/gim)].at(-1);
  if (!header || header[1].toLowerCase() !== command.kind) return false;
  const [response] = output.slice(header.index + header[0].length).split(/^[ \t]*Client elapsed:/im, 1);
  const answer = response.replace(/[*`]/g, "").replace(/^\[[^\]\r\n]+\][ \t]*/gm, "");
  const shipped = /(?:^[ \t]*|\bstatus[ \t]*:[ \t]*|\b(?:is|has(?:[ \t]+been)?)[ \t]+)(?:already[ \t]+)?shipped(?=[\s.,!;]|$)/im;
  const tracking = [...answer.matchAll(/\btracking(?:[ \t]+(?:number|id|code))?[ \t]*(?::|#|\bis\b)[ \t]*["']?([\w-]+)/gi)];
  return shipped.test(answer) && tracking.length > 0 && tracking.every(([, value]) => value.toUpperCase() === "CX-9042");
}

function successfulCommands(events: readonly TrajectoryEvent[]): SuccessfulCommand[] {
  const completed: SuccessfulCommand[] = [];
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
        const kind = getCommandKind(args?.command);
        const command = kind ? { kind, startedAt: index, output: [] } : undefined;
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
    } else if (result.exitCode === 0 && hasExpectedOutput(command)) {
      completed.push({ kind: command.kind, startedAt: command.startedAt, finishedAt: index });
    }
  }
  return completed;
}

export class BrownfieldLangGraphSmokeGrader implements Grader {
  metadata: GraderMetadata = {
    name: "brownfield-langgraph-smoke",
    description: "Checks successful Brownfield LangGraph smoke tests before and after deployment.",
    behavior: { requiresLlmClient: false, requiresWorkspace: false },
    costProfile: "free",
    reference: "reference-free",
    temporalScope: "trajectory-level",
    determinism: "static",
  };

  async grade(input: GraderInput): Promise<GraderResult> {
    if (!input.trajectory) throw new Error("Missing trajectory");
    const completed = successfulCommands(input.trajectory.events);
    const deployments = completed.filter(command => command.kind === "deploy");
    const firstDeployStart = Math.min(...deployments.map(command => command.startedAt));
    const lastDeploy = deployments.at(-1);
    const missing = [];
    if (!lastDeploy || !completed.some(command => command.kind === "local" && command.finishedAt < firstDeployStart)) {
      missing.push("local");
    }
    if (!lastDeploy || !completed.some(command => command.kind === "remote" && command.startedAt > lastDeploy.finishedAt)) {
      missing.push("remote");
    }
    const passed = missing.length === 0;
    return {
      name: this.metadata.name,
      kind: "code",
      passed,
      score: passed ? 1 : 0,
      label: passed ? "correct" : "incorrect",
      evidence: passed
        ? "The local result passed before the first deployment started and the remote result passed after the last deployment completed."
        : !lastDeploy
          ? "Missing a successful azd deploy result."
          : `Missing a successful azd order lookup in deployment order on: ${missing.join(", ")}.`,
    };
  }
}
