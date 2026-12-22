import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { EarlyTerminateCondition } from "../tag-helpers.ts";
import { buildStopHint, run } from "../harbor-hooks/early-terminate.mjs";

const scriptPath = fileURLToPath(new URL("../harbor-hooks/early-terminate.mjs", import.meta.url));

describe("early-terminate hook", () => {
  let workDir: string;
  let logDir: string;

  function useConditions(conditions: EarlyTerminateCondition[]): void {
    const conditionsPath = path.join(workDir, "conditions.json");
    writeFileSync(conditionsPath, JSON.stringify({ conditions }));
    process.env.VALLY_EARLY_TERMINATE_CONDITIONS = conditionsPath;
  }

  beforeEach(() => {
    workDir = mkdtempSync(path.join(tmpdir(), "vally-et-"));
    logDir = path.join(workDir, "logs");
    process.env.VALLY_EARLY_TERMINATE_STATE_DIR = path.join(workDir, "state");
    process.env.VALLY_EARLY_TERMINATE_LOG_DIR = logDir;
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
    delete process.env.VALLY_EARLY_TERMINATE_CONDITIONS;
    delete process.env.VALLY_EARLY_TERMINATE_STATE_DIR;
    delete process.env.VALLY_EARLY_TERMINATE_LOG_DIR;
  });

  test("stops Claude Code after a namespaced skill call completes and writes a marker", () => {
    useConditions([{ type: "skill-call", skill: "azure-kusto" }]);
    const payload = (skill: string) => JSON.stringify({ session_id: "s1", tool_name: "Skill", tool_input: { skill } });

    expect(run(["--harness", "claude", "--event", "pre"], payload("azure:azure-kusto"))).toBeUndefined();
    expect(run(["--harness", "claude", "--event", "post"], payload("azure:azure-other"))).toBeUndefined();
    const reason = "Early terminate due to skill invoked: azure-kusto";
    expect(run(["--harness", "claude", "--event", "post"], payload("azure:azure-kusto"))).toEqual({
      continue: false,
      stopReason: reason,
      hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: buildStopHint(reason) },
    });
    expect(JSON.parse(readFileSync(path.join(logDir, "early-terminate.json"), "utf8")))
      .toMatchObject({ harness: "claude", event: "post", toolName: "Skill" });
  });

  test("denies the call that exceeds the tool call count and keeps denying later Copilot CLI calls", () => {
    useConditions([{ type: "tool-call-count", count: 2 }]);
    const pre = () => run(["--harness", "copilot", "--event", "pre"], JSON.stringify({ sessionId: "s1", toolName: "bash", toolArgs: "{}" }));

    expect(pre()).toBeUndefined();
    expect(pre()).toBeUndefined();
    expect(pre()).toMatchObject({ continue: false, permissionDecision: "deny" });
    expect(run(["--harness", "copilot", "--event", "post"], JSON.stringify({ sessionId: "s1", toolName: "bash" })))
      .toMatchObject({ continue: false });
    expect(pre()).toMatchObject({ permissionDecision: "deny" });
  });

  test("matches Copilot CLI string tool arguments the same way as SDK arguments, including inline flags", () => {
    useConditions([{ type: "tool-call-match", toolPattern: "^bash$", argsPattern: "(?i)AZ GROUP LIST" }]);
    const pre = (command: string) => run(["--harness", "copilot", "--event", "pre"],
      JSON.stringify({ sessionId: "s1", toolName: "bash", toolArgs: JSON.stringify({ command }) }));

    expect(pre("ls")).toBeUndefined();
    expect(pre("az group list")).toMatchObject({
      stopReason: "Early terminate due to tool call matching pattern: tool ^bash$, args (?i)AZ GROUP LIST",
    });
  });

  test("tool-call-result only fires after the matching tool produced a result", () => {
    useConditions([{ type: "tool-call-result", toolPattern: "^azure-", argsPattern: "subscription" }]);
    const payload = JSON.stringify({ session_id: "s1", tool_name: "azure-group_list", tool_input: { subscription: "x" } });

    expect(run(["--harness", "claude", "--event", "pre"], payload)).toBeUndefined();
    expect(run(["--harness", "claude", "--event", "post"], payload)).toMatchObject({ continue: false });
  });

  test("fails open and exits 0 when the conditions file is missing", () => {
    const output = execFileSync(process.execPath, [scriptPath, "--harness", "claude", "--event", "pre"], {
      input: JSON.stringify({ tool_name: "Bash" }),
      env: { ...process.env, VALLY_EARLY_TERMINATE_CONDITIONS: path.join(workDir, "missing.json") },
      stdio: ["pipe", "pipe", "pipe"],
    });

    expect(output.toString()).toBe("");
  });
});
