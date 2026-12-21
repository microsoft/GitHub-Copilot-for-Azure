import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

const scriptsDir = path.resolve(__dirname, "../../../plugins/azure-skills/hooks/scripts");
const hasPwsh = spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"]).status === 0;

type Shell = "bash" | "pwsh";
const shells: Shell[] = hasPwsh ? ["bash", "pwsh"] : ["bash"];

function runGate(shell: Shell, payload: unknown, env: Record<string, string>): Record<string, unknown> {
  const args = shell === "bash"
    ? [path.join(scriptsDir, "skill-gate.sh")]
    : ["-NoProfile", "-NonInteractive", "-File", path.join(scriptsDir, "skill-gate.ps1")];
  const result = spawnSync(shell, args, {
    input: JSON.stringify(payload),
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
  expect(result.status, `signal=${result.signal} error=${result.error?.message} stderr=${result.stderr}`).toBe(0);
  return JSON.parse(result.stdout.trim()) as Record<string, unknown>;
}

describe.each(shells)("skill-gate (%s)", (shell) => {
  let stateDir: string;
  let env: Record<string, string>;
  let session = 0;
  const sid = () => `test-session-${session}`;

  beforeEach(() => {
    session++;
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "skill-gate-"));
    env = { AZURE_SKILL_GATE_STATE_DIR: stateDir, AZURE_SKILL_GATE: "strict" };
  });

  afterEach(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  const call = (toolName: string, toolArgs: unknown = {}) =>
    runGate(shell, { sessionId: sid(), toolName, toolArgs: JSON.stringify(toolArgs) }, env);

  test("denies mapped namespace and direct-command calls until a mapped skill loads", () => {
    const denied = call("azure-storage", { intent: "list blobs", learn: true });
    expect(denied.permissionDecision).toBe("deny");
    expect(String(denied.permissionDecisionReason)).toContain("azure-storage");
    expect(call("storage_blob_get", { account: "a" }).permissionDecision).toBe("deny");

    expect(call("skill", { skill: "azure-storage" })).toEqual({});
    expect(call("storage_blob_get", { account: "a" })).toEqual({});
  });

  test("any mapped skill unlocks a namespace; other skills do not", () => {
    call("skill", { skill: "azure-compute" });
    expect(call("azure-quota").permissionDecision).toBe("deny");
    call("skill", { skill: "microsoft-foundry" });
    expect(call("quota_region_availability_list")).toEqual({});
  });

  test("never gates unmapped Azure tools or non-Azure tools", () => {
    expect(call("azure-subscription_list")).toEqual({});
    expect(call("azure-group_list")).toEqual({});
    expect(call("azure-storagesync")).toEqual({});
    expect(call("bash", { command: "ls" })).toEqual({});
    expect(call("read_bash")).toEqual({});
  });

  test("records skills from SKILL.md reads", () => {
    call("view", { path: "/home/u/.copilot/installed-plugins/x/azure/skills/azure-kusto/SKILL.md" });
    expect(call("azure-kusto")).toEqual({});
  });

  test("handles Claude Code payloads and prefixed skill names", () => {
    const claude = (tool_name: string, tool_input: unknown) =>
      runGate(shell, { session_id: sid(), hook_event_name: "PreToolUse", tool_name, tool_input }, env);
    const denied = claude("mcp__plugin_azure_azure__azurebackup", { intent: "x" });
    expect((denied.hookSpecificOutput as Record<string, unknown>).permissionDecision).toBe("deny");
    claude("Skill", { skill: "azure:azure-enterprise-infra-planner" });
    expect(claude("mcp__plugin_azure_azure__azurebackup", { intent: "x" })).toEqual({});
  });

  test("once mode denies only the first call per namespace; off never denies", () => {
    env.AZURE_SKILL_GATE = "once";
    expect(call("azure-policy").permissionDecision).toBe("deny");
    expect(call("policy_assignment_list")).toEqual({});
    env.AZURE_SKILL_GATE = "off";
    expect(call("azure-aks")).toEqual({});
  });

  test("fails open without a session id", () => {
    expect(runGate(shell, { toolName: "azure-storage" }, env)).toEqual({});
  });
});
