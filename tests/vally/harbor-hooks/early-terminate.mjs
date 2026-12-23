#!/usr/bin/env node
/**
 * Early-terminate hook for exported Harbor tasks.
 *
 * Re-implements the hook-observable subset of the custom executor's `earlyTerminate`
 * tag (see tests/vally/tag-helpers.ts) for Copilot CLI and Claude Code hooks:
 *   - skill-call        -> PostToolUse on the skill tool (`skill` / `Skill`)
 *   - tool-call-count   -> PreToolUse; terminates when a call would exceed `count`
 *   - tool-call-match   -> PreToolUse; tool name and serialized arguments match
 *   - tool-call-result  -> PostToolUse; tool name and optional arguments match
 *
 * Usage: node early-terminate.mjs --harness copilot|claude --event pre|post
 * The hook payload is read from stdin. Conditions are read from
 * ../early-terminate/conditions.json relative to this script, or from
 * $VALLY_EARLY_TERMINATE_CONDITIONS.
 *
 * Once a condition matches, termination is sticky: every later PreToolUse call is
 * denied and every hook asks the agent to stop. A marker describing the match is
 * written to $VALLY_EARLY_TERMINATE_LOG_DIR/early-terminate.json (default /logs/agent).
 *
 * Exit codes: always 0. Hook failures fail open so a broken hook never fails a task.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const INLINE_PATTERN_FLAGS = /^\(\?([ims]+)\)/;
const SCOPED_INLINE_PATTERN_FLAGS = /^\(\?([ims]+):([\s\S]*)\)$/;

export const SUPPORTED_CONDITION_TYPES = ["skill-call", "tool-call-count", "tool-call-match", "tool-call-result"];

/** Mirrors compileEarlyTerminatePattern in tests/vally/tag-helpers.ts. */
export function compilePattern(pattern) {
  const scoped = SCOPED_INLINE_PATTERN_FLAGS.exec(pattern);
  if (scoped) {
    return new RegExp(scoped[2], scoped[1]);
  }
  const inline = INLINE_PATTERN_FLAGS.exec(pattern);
  if (inline) {
    return new RegExp(pattern.slice(inline[0].length), inline[1]);
  }
  return new RegExp(pattern);
}

/**
 * Normalizes Copilot CLI (camelCase, toolArgs) and Claude Code (snake_case, tool_input) payloads.
 */
export function normalizePayload(payload) {
  const toolName = String(payload.toolName ?? payload.tool_name ?? "");
  let args = payload.toolArgs ?? payload.tool_input ?? {};
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      // Keep the raw string; it is still matched as serialized arguments.
    }
  }
  const sessionId = String(payload.sessionId ?? payload.session_id ?? "default");
  return { toolName, args, sessionId };
}

/** Matches argsString in tests/utils/evaluate.ts. */
export function serializeArgs(args) {
  try {
    return typeof args === "string" ? args : JSON.stringify(args ?? {});
  } catch {
    return String(args);
  }
}

function skillMatches(requested, skill) {
  if (typeof requested !== "string") {
    return false;
  }
  // Claude Code namespaces plugin skills, e.g. "azure:azure-prepare".
  return requested === skill || requested.endsWith(`:${skill}`);
}

/**
 * Returns a human-readable reason for the first matching condition, or undefined.
 * @param conditions Early-terminate conditions (unsupported types are ignored).
 * @param event "pre" (before the tool runs) or "post" (after it produced a result).
 * @param call Normalized tool call.
 * @param toolCallCount Number of tool calls started so far, including this one for "pre".
 */
export function evaluateConditions(conditions, event, call, toolCallCount) {
  const serializedArgs = serializeArgs(call.args);
  for (const condition of conditions) {
    if (condition.type === "skill-call" && event === "post") {
      if (/^skill$/i.test(call.toolName) && skillMatches(call.args?.skill, condition.skill)) {
        return `Early terminate due to skill invoked: ${condition.skill}`;
      }
    } else if (condition.type === "tool-call-count" && event === "pre") {
      if (toolCallCount > condition.count) {
        return `Early terminate due to tool call counts exceeding: ${condition.count}`;
      }
    } else if (condition.type === "tool-call-match" && event === "pre") {
      if (compilePattern(condition.toolPattern).test(call.toolName)
        && compilePattern(condition.argsPattern).test(serializedArgs)) {
        return `Early terminate due to tool call matching pattern: tool ${condition.toolPattern}, args ${condition.argsPattern}`;
      }
    } else if (condition.type === "tool-call-result" && event === "post") {
      if (compilePattern(condition.toolPattern).test(call.toolName)
        && (!condition.argsPattern || compilePattern(condition.argsPattern).test(serializedArgs))) {
        return `Early terminate due to tool call result matching pattern: tool ${condition.toolPattern}, args ${condition.argsPattern ?? "*"}`;
      }
    }
  }
  return undefined;
}

/** Instruction shown to the model; Copilot CLI ignores `continue: false`, so the model must stop itself. */
export function buildStopHint(reason) {
  return `${reason}. This automated evaluation has collected everything it needs. `
    + "Do not call any more tools. Reply with a one-sentence summary of what you were doing and end your turn.";
}

/** Builds the hook stdout that asks the harness to stop the session. */
export function buildStopOutput(harness, event, reason) {
  const hint = buildStopHint(reason);
  // Claude Code honors `continue: false`; Copilot CLI only sees the hint.
  const output = { continue: false, stopReason: reason };
  if (event === "pre") {
    output.hookSpecificOutput = {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: hint,
    };
    if (harness === "copilot") {
      output.permissionDecision = "deny";
      output.permissionDecisionReason = hint;
    }
  } else {
    output.hookSpecificOutput = { hookEventName: "PostToolUse", additionalContext: hint };
    if (harness === "copilot") {
      output.additionalContext = hint;
    }
  }
  return output;
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    const value = argv[i + 1];
    if ((key !== "--harness" && key !== "--event") || value === undefined) {
      throw new Error(`Usage: early-terminate.mjs --harness copilot|claude --event pre|post (got ${argv.join(" ")})`);
    }
    options[key.slice(2)] = value;
  }
  if (!["copilot", "claude"].includes(options.harness) || !["pre", "post"].includes(options.event)) {
    throw new Error("--harness must be copilot|claude and --event must be pre|post");
  }
  return options;
}

function stateDirFor(sessionId) {
  const root = process.env.VALLY_EARLY_TERMINATE_STATE_DIR || "/tmp/vally-early-terminate";
  const dir = path.join(root, sessionId.replace(/[^A-Za-z0-9_.-]/g, "_"));
  mkdirSync(dir, { recursive: true });
  return dir;
}

function writeMarker(record) {
  const logDir = process.env.VALLY_EARLY_TERMINATE_LOG_DIR || "/logs/agent";
  try {
    mkdirSync(logDir, { recursive: true });
    writeFileSync(path.join(logDir, "early-terminate.json"), `${JSON.stringify(record, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`early-terminate: cannot write marker in ${logDir}: ${error}\n`);
  }
}

export function run(argv, stdin) {
  const { harness, event } = parseArgs(argv);
  const conditionsPath = process.env.VALLY_EARLY_TERMINATE_CONDITIONS
    || path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "early-terminate", "conditions.json");
  const { conditions = [] } = JSON.parse(readFileSync(conditionsPath, "utf8"));
  const call = normalizePayload(stdin.trim() ? JSON.parse(stdin) : {});
  const stateDir = stateDirFor(call.sessionId);
  const terminatedPath = path.join(stateDir, "terminated.json");

  if (existsSync(terminatedPath)) {
    const { reason } = JSON.parse(readFileSync(terminatedPath, "utf8"));
    return buildStopOutput(harness, event, reason);
  }

  let toolCallCount = 0;
  if (event === "pre") {
    // One line per started tool call; O_APPEND keeps concurrent hooks from losing counts.
    const callsPath = path.join(stateDir, "tool-calls.log");
    appendFileSync(callsPath, `${call.toolName}\n`);
    toolCallCount = readFileSync(callsPath, "utf8").split("\n").filter(Boolean).length;
  }

  const reason = evaluateConditions(conditions, event, call, toolCallCount);
  if (!reason) {
    return undefined;
  }
  const record = {
    reason,
    harness,
    event,
    toolName: call.toolName,
    toolCallCount,
    sessionId: call.sessionId,
    timestamp: new Date().toISOString(),
  };
  writeFileSync(terminatedPath, JSON.stringify(record));
  writeMarker(record);
  return buildStopOutput(harness, event, reason);
}

// realpath: import.meta.url is symlink-resolved, argv[1] is not.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    const output = run(process.argv.slice(2), readFileSync(0, "utf8"));
    if (output) {
      process.stdout.write(`${JSON.stringify(output)}\n`);
    }
  } catch (error) {
    process.stderr.write(`early-terminate: ${error instanceof Error ? error.message : String(error)}\n`);
  }
  process.exitCode = 0;
}
