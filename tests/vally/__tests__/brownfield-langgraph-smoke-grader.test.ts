import type { Trajectory, TrajectoryEvent } from "@microsoft/vally";
import { describe, expect, test } from "vitest";
import { BrownfieldLangGraphSmokeGrader } from "../brownfield-langgraph-smoke-grader.ts";

const localCommand = "azd ai agent invoke order-support --local --protocol responses 'Where is order ORD-1001?'";
const remoteCommand = "azd ai agent show order-support --output json && azd ai agent invoke order-support --protocol responses 'Where is order ORD-1001?'";
const deployCommand = "azd deploy";
const deploymentOutput = "SUCCESS: Your application was deployed";
const localStatus = "Target:       localhost:8088 (local)\n\nStatus: shipped";
const tracking = "Tracking number: CX-9042";
const localAnswer = `${localStatus}\n${tracking}`;
const remoteAnswer = `Agent:        order-support (remote)\n\nStatus: shipped\n${tracking}`;

function shellCall(toolName: string, toolCallId: string, args: Record<string, unknown>, result: unknown): TrajectoryEvent[] {
  return [
    { type: "tool_call", data: { toolName, toolCallId, arguments: args } },
    { type: "tool_result", data: { toolName, toolCallId, success: true, result } },
  ];
}

function completed(shellId: string, output: string, exitCode = 0) {
  return {
    content: `${output}\n<shellId: ${shellId} completed with exit code ${exitCode}>`,
    contents: [{ type: "shell_exit", shellId, exitCode, outputPreview: output }],
  };
}

function running(shellId: string, output = "") {
  return { content: `${output}\n<command with shellId: ${shellId} is still running after 5 seconds.>` };
}

function deploySuccessfully(toolName: string): TrajectoryEvent[] {
  return shellCall(toolName, "deploy", { command: deployCommand }, completed("9", deploymentOutput));
}

describe("BrownfieldLangGraphSmokeGrader", () => {
  const grader = new BrownfieldLangGraphSmokeGrader();
  const grade = (events: TrajectoryEvent[]) => grader.grade({ trajectory: { events } as Trajectory });

  test("rejects two correct local results when the remote tracking number is wrong", async () => {
    const result = await grade([
      ...shellCall("powershell", "local-1", { command: localCommand }, completed("1", localAnswer)),
      ...shellCall("powershell", "local-2", { command: localCommand }, completed("2", localAnswer)),
      ...deploySuccessfully("powershell"),
      ...shellCall("powershell", "remote", { command: remoteCommand }, completed("3", remoteAnswer.replace("CX-9042", "XX-0000"))),
    ]);

    expect(result.passed).toBe(false);
    expect(result.evidence).toMatch(/on: remote\./);
  });

  test("uses the matching Bash and PowerShell results when both invokes are polled", async () => {
    const result = await grade([
      ...shellCall("powershell", "local", { command: localCommand }, running("16")),
      ...shellCall("read_powershell", "local-progress", { shellId: "16" }, running("16", localStatus)),
      ...shellCall("read_powershell", "local-complete", { shellId: "16" }, completed("16", tracking)),
      ...shellCall("powershell", "deploy", { command: deployCommand }, running("17")),
      ...shellCall("read_powershell", "deploy-complete", { shellId: "17" }, completed("17", deploymentOutput)),
      ...shellCall("bash", "remote", { command: remoteCommand }, running("16")),
      ...shellCall("read_bash", "remote-complete", { shellId: "16" }, completed("16", remoteAnswer)),
    ]);

    expect(result.passed).toBe(true);
    expect(result.score).toBe(1);
  });

  test("does not use a poll from a different shell ID", async () => {
    const result = await grade([
      ...shellCall("bash", "local", { command: localCommand }, completed("1", localAnswer)),
      ...deploySuccessfully("bash"),
      ...shellCall("bash", "remote", { command: remoteCommand }, running("2")),
      ...shellCall("read_bash", "unrelated", { shellId: "3" }, completed("3", remoteAnswer)),
      ...shellCall("read_bash", "mismatched", { shellId: "2" }, completed("3", remoteAnswer)),
    ]);

    expect(result.passed).toBe(false);
    expect(result.evidence).toMatch(/on: remote\./);
  });

  test("rejects an invocation with the expected answer and a nonzero shell exit code", async () => {
    const result = await grade([
      ...shellCall("powershell", "local", { command: localCommand }, completed("1", localAnswer, 1)),
      ...deploySuccessfully("powershell"),
      ...shellCall("powershell", "remote", { command: remoteCommand }, completed("2", remoteAnswer)),
    ]);

    expect(result.passed).toBe(false);
    expect(result.evidence).toMatch(/on: local\./);
  });

  test("rejects an incorrect response followed by matching text outside the invocation output", async () => {
    const wrongRemote = remoteAnswer.replace("CX-9042", "XX-0000");
    const result = await grade([
      ...shellCall("bash", "local", { command: localCommand }, completed("1", localAnswer)),
      ...deploySuccessfully("bash"),
      ...shellCall("bash", "remote", { command: `${remoteCommand}; echo '${tracking}'` },
        completed("2", `${wrongRemote}\nClient elapsed: 3s\n${tracking}`)),
    ]);

    expect(result.passed).toBe(false);
    expect(result.evidence).toMatch(/on: remote\./);
  });

  test("rejects a local smoke test whose first success is after deployment", async () => {
    const result = await grade([
      ...shellCall("powershell", "local-1", { command: localCommand }, completed("1", "Server unavailable", 1)),
      ...deploySuccessfully("powershell"),
      ...shellCall("powershell", "remote", { command: remoteCommand }, completed("2", remoteAnswer)),
      ...shellCall("powershell", "local-2", { command: localCommand }, completed("3", localAnswer)),
    ]);

    expect(result.passed).toBe(false);
    expect(result.evidence).toMatch(/on: local\./);
  });

  test("rejects a remote smoke test started before deployment completes", async () => {
    const result = await grade([
      ...shellCall("bash", "local", { command: localCommand }, completed("1", localAnswer)),
      ...shellCall("bash", "deploy", { command: deployCommand }, running("2")),
      ...shellCall("bash", "remote", { command: remoteCommand }, running("3")),
      ...shellCall("read_bash", "deploy-complete", { shellId: "2" }, completed("2", deploymentOutput)),
      ...shellCall("read_bash", "remote-complete", { shellId: "3" }, completed("3", remoteAnswer)),
    ]);

    expect(result.passed).toBe(false);
    expect(result.evidence).toMatch(/on: remote\./);
  });

  test("rejects remote verification of an earlier deployment", async () => {
    const result = await grade([
      ...shellCall("bash", "local", { command: localCommand }, completed("1", localAnswer)),
      ...deploySuccessfully("bash"),
      ...shellCall("bash", "remote", { command: remoteCommand }, completed("2", remoteAnswer)),
      ...shellCall("bash", "redeploy", { command: deployCommand }, completed("3", deploymentOutput)),
    ]);

    expect(result.passed).toBe(false);
    expect(result.evidence).toMatch(/on: remote\./);
  });

  test.each([
    remoteAnswer.replace("shipped", "not shipped"),
    remoteAnswer.replace("CX-9042", "CX-9042-B"),
  ])("rejects a remote response whose fields only partially match: %s", async (answer) => {
    const result = await grade([
      ...shellCall("bash", "local", { command: localCommand }, completed("1", localAnswer)),
      ...deploySuccessfully("bash"),
      ...shellCall("bash", "remote", { command: remoteCommand }, completed("2", answer)),
    ]);

    expect(result.passed).toBe(false);
    expect(result.evidence).toMatch(/on: remote\./);
  });
});
