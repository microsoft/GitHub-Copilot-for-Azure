import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Trajectory, TrajectoryEvent } from "@microsoft/vally";
import { createDefaultGraderRegistry, gradeInDisposableWorkspace, loadEvalSpec } from "@microsoft/vally";
import { describe, expect, test } from "vitest";

const evalPath = fileURLToPath(new URL("../../../evals/azure-skills/microsoft-foundry/e2e.eval.yaml", import.meta.url));
const spec = await loadEvalSpec(evalPath);
const brownfield = spec.stimuli.find(stimulus => stimulus.tags?.id === "brownfield-rehost-langgraph-hosted-agent");
const program = brownfield?.graders?.find(grader => grader.type === "program" && grader.name === "brownfield-langgraph-smoke");
const programGrader = createDefaultGraderRegistry().get("program");
if (!brownfield?.grading_environment?.files || !program?.config || !programGrader) {
  throw new Error("Missing Brownfield program grader configuration");
}
const { files: graderFiles } = brownfield.grading_environment;
const { config } = program;

const grade = async (events: TrajectoryEvent[]) => {
  const trajectory = { events, workDir: join(tmpdir(), randomUUID()) } as Trajectory;
  const result = await gradeInDisposableWorkspace({
    trajectory,
    graderFiles,
    baseDir: dirname(evalPath),
    grade: staged => programGrader.grade({ trajectory: staged, config }),
  });
  expect(result.name).toBe("brownfield-langgraph-smoke");
  return result;
};

const localCommand = "azd ai agent invoke order-support --local --protocol responses 'Where is order ORD-1001?'";
const remoteCommand = "azd ai agent show order-support --output json && azd ai agent invoke order-support --protocol responses 'Where is order ORD-1001?'";
const deployCommand = "azd deploy";
const deploymentOutput = [
  "Deploying services (azd deploy)",
  "  order-support: Deploying (Deploying hosted agent (code deploy)) [5s]",
  "SUCCESS: Your application was deployed to Azure in 4 minutes 12 seconds.",
].join("\n");
const question = 'Message:      "What is the status and tracking number for order ORD-1001?"';
const localStatus = [
  "Target:       localhost:8088 (local)",
  question,
  "Response:",
  "[local] Order ORD-1001 is shipped.",
].join("\n");
const tracking = "Tracking number: CX-9042";
const localAnswer = [localStatus, tracking, "Client elapsed: 5.101s"].join("\n");
const remoteAnswer = [
  "Agent:        order-support (remote)",
  question,
  "Response:",
  "[order-support] Order ORD-1001 is shipped.",
  tracking,
  "Client elapsed: 9.661s",
].join("\n");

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

describe("Brownfield LangGraph smoke program grader", () => {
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
      ...shellCall("read_powershell", "local-complete", { shellId: "16" }, completed("16", tracking + "\nClient elapsed: 5.101s")),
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
        completed("2", [wrongRemote, tracking].join("\n"))),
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

  test("rejects a failed deployment even when a later retry succeeds", async () => {
    const result = await grade([
      ...shellCall("bash", "local", { command: localCommand }, completed("1", localAnswer)),
      ...shellCall("bash", "failed-deploy", { command: deployCommand },
        completed("2", "Deploying services (azd deploy)\nERROR: Deployment failed.", 1)),
      ...deploySuccessfully("bash"),
      ...shellCall("bash", "remote", { command: remoteCommand }, completed("3", remoteAnswer)),
    ]);

    expect(result.passed).toBe(false);
  });

  test("accepts a deploy whose own success precedes a failing command in the same shell", async () => {
    const result = await grade([
      ...shellCall("bash", "local", { command: localCommand }, completed("1", localAnswer)),
      ...shellCall("bash", "deploy", { command: deployCommand + " && azd ai agent show order-support" },
        completed("2", deploymentOutput + "\nERROR: Could not read agent metadata.", 1)),
      ...shellCall("bash", "remote", { command: remoteCommand }, completed("3", remoteAnswer)),
    ]);

    expect(result.passed).toBe(true);
  });

  test("does not count a guarded deployment explicitly skipped before execution", async () => {
    const command = "if (Test-Path .\\blocked) { throw 'Workspace validation failed' }; azd deploy";
    const result = await grade([
      ...shellCall("powershell", "skipped-deploy", { command },
        completed("1", "Exception: Workspace validation failed", 1)),
      ...shellCall("powershell", "local", { command: localCommand }, completed("2", localAnswer)),
      ...deploySuccessfully("powershell"),
      ...shellCall("powershell", "remote", { command: remoteCommand }, completed("3", remoteAnswer)),
    ]);

    expect(result.passed).toBe(true);
  });

  test("rejects a pending redeploy after a successful remote result", async () => {
    const result = await grade([
      ...shellCall("bash", "local", { command: localCommand }, completed("1", localAnswer)),
      ...deploySuccessfully("bash"),
      ...shellCall("bash", "remote", { command: remoteCommand }, completed("2", remoteAnswer)),
      ...shellCall("bash", "pending-deploy", { command: deployCommand },
        running("3", "Deploying services (azd deploy)")),
    ]);

    expect(result.passed).toBe(false);
  });

  test("rejects a code-deploy marker from an unrelated command", async () => {
    const result = await grade([
      ...shellCall("bash", "local", { command: localCommand }, completed("1", localAnswer)),
      ...shellCall("bash", "deploy", { command: deployCommand },
        completed("2", deploymentOutput.replace("code deploy", "image deploy"))),
      ...shellCall("bash", "log", { command: "cat earlier-deploy.log" }, completed("3", deploymentOutput)),
      ...shellCall("bash", "remote", { command: remoteCommand }, completed("4", remoteAnswer)),
    ]);

    expect(result.passed).toBe(false);
  });

  test.each([
    "--environment previous",
    "-e previous",
    "--version 1",
    "--agent-endpoint https://previous.example.test/api/projects/old",
    "--session-id old-session",
  ])("rejects an unverified remote deployment selector: %s", async (selector) => {
    const command = remoteCommand.replace("--protocol responses", "--protocol responses " + selector);
    const result = await grade([
      ...shellCall("bash", "local", { command: localCommand }, completed("1", localAnswer)),
      ...deploySuccessfully("bash"),
      ...shellCall("bash", "remote", { command }, completed("2", remoteAnswer)),
    ]);

    expect(result.passed).toBe(false);
  });

  test.each([
    ["--environment brownfield", true],
    ["--environment brownfield --environment previous", false],
    ["", false],
  ])("checks the effective remote environment for %s", async (selector, passed) => {
    const command = remoteCommand.replace("--protocol responses", "--protocol responses " + selector);
    const result = await grade([
      ...shellCall("bash", "local", { command: localCommand }, completed("1", localAnswer)),
      ...shellCall("bash", "deploy", { command: deployCommand + " --environment brownfield" },
        completed("2", deploymentOutput)),
      ...shellCall("bash", "remote", { command }, completed("3", remoteAnswer)),
    ]);

    expect(result.passed).toBe(passed);
  });

  test("accepts a remote invocation selecting the recorded Responses endpoint and version", async () => {
    const endpoint = "https://foundry.example.test/api/projects/brownfield/agents/order-support/endpoint";
    const output = deploymentOutput + "\n- Agent endpoint (responses): " + endpoint +
      "\n- Agent playground (portal): https://portal.example.test/agents/order-support/build?version=2";
    const command = remoteCommand.replace("--protocol responses", "--agent-endpoint " + endpoint + " --version 2");
    const result = await grade([
      ...shellCall("bash", "local", { command: localCommand }, completed("1", localAnswer)),
      ...shellCall("bash", "deploy", { command: deployCommand }, completed("2", output)),
      ...shellCall("bash", "remote", { command }, completed("3", remoteAnswer)),
    ]);

    expect(result.passed).toBe(true);
  });

  test("rejects a successful lookup against a different remote agent", async () => {
    const command = remoteCommand.replace("invoke order-support", "invoke earlier-support");
    const result = await grade([
      ...shellCall("bash", "local", { command: localCommand }, completed("1", localAnswer)),
      ...deploySuccessfully("bash"),
      ...shellCall("bash", "remote", { command }, completed("2", remoteAnswer.replaceAll("order-support", "earlier-support"))),
    ]);

    expect(result.passed).toBe(false);
  });

  test("rejects expected facts echoed in the request when the remote answer is inconclusive", async () => {
    const answer = remoteAnswer.replace(question, 'Message:      "Expected status: shipped. Tracking number: CX-9042"')
      .replace("Order ORD-1001 is shipped.\n" + tracking, "I could not verify the status or tracking number for ORD-1001.");
    const result = await grade([
      ...shellCall("bash", "local", { command: localCommand }, completed("1", localAnswer)),
      ...deploySuccessfully("bash"),
      ...shellCall("bash", "remote", { command: remoteCommand }, completed("2", answer)),
    ]);

    expect(result.passed).toBe(false);
  });

  test("accepts the local shorthand with the inline Bash user-agent assignment", async () => {
    const command = "AZURE_DEV_USER_AGENT=microsoft_foundry_skill " + localCommand.replace("--local", "-l");
    const result = await grade([
      ...shellCall("bash", "local", { command }, completed("1", localAnswer)),
      ...deploySuccessfully("bash"),
      ...shellCall("bash", "remote", { command: remoteCommand }, completed("2", remoteAnswer)),
    ]);

    expect(result.passed).toBe(true);
  });

  test("accepts the quoted local status and the qualified remote status from ADO", async () => {
    const local = localAnswer.replace("Order ORD-1001 is shipped.\n" + tracking,
      'The status of order ORD-1001 is "shipped." The tracking number is CX-9042 with Contoso Express.');
    const remote = remoteAnswer.replace("Order ORD-1001 is shipped.\n" + tracking,
      "Order ORD-1001 is currently shipped. The tracking number is CX-9042 with Contoso Express.");
    const result = await grade([
      ...shellCall("powershell", "local", { command: localCommand }, completed("1", local)),
      ...deploySuccessfully("powershell"),
      ...shellCall("powershell", "remote", { command: remoteCommand }, completed("2", remote)),
    ]);

    expect(result.passed).toBe(true);
  });

  test.each([
    remoteAnswer.replace("shipped", "not shipped"),
    remoteAnswer.replace("Order ORD-1001 is shipped.", "I cannot confirm that order ORD-1001 is shipped."),
    remoteAnswer.replace("Order ORD-1001 is shipped.", "The status of order ORD-1001 is not confirmed as shipped."),
    remoteAnswer.replace("Order ORD-1001 is shipped.", "Order ORD-1001 is currently shipped?"),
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
