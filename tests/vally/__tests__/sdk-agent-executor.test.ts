import type {
  ExecutorOptions,
  Stimulus,
  Trajectory,
} from "@microsoft/vally";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type {
  AgentMetadata,
  AgentRunConfig,
  IAgentRunner,
} from "../../utils/agent-runner.ts";
import type { SessionEvent } from "@github/copilot-sdk";

const mocks = vi.hoisted(() => ({
  convertToTrajectoryEvents: vi.fn(),
  createMarkdownReport: vi.fn(),
  deleteResourceGroup: vi.fn(),
  getAzureFixtureManifestPath: vi.fn(),
  getAzureScopePrompt: vi.fn(),
  getEarlyTerminateCondition: vi.fn(),
  getRequiredSkillsCondition: vi.fn(),
  getSkillName: vi.fn(),
  getSystemPrompt: vi.fn(),
  getTakeScreenshotCondition: vi.fn(),
  listPlugins: vi.fn(),
  provision: vi.fn(),
  readManifest: vi.fn(),
  runPostTestScript: vi.fn(),
}));

vi.mock("../../utils/agent-runner.ts", () => ({
  convertToTrajectoryEvents: mocks.convertToTrajectoryEvents,
  createMarkdownReport: mocks.createMarkdownReport,
  getAzureScopePrompt: mocks.getAzureScopePrompt,
}));

vi.mock("../../utils/skill-loader.ts", () => ({
  listPlugins: mocks.listPlugins,
}));

vi.mock("../../azure-fixtures/fixture-common.ts", () => ({
  deleteResourceGroup: mocks.deleteResourceGroup,
  readManifest: mocks.readManifest,
}));

vi.mock("../../azure-fixtures/provision-fixture.ts", () => ({
  provision: mocks.provision,
  runPostTestScript: mocks.runPostTestScript,
}));

vi.mock("../tag-helpers.ts", () => ({
  getAzureFixtureManifestPath: mocks.getAzureFixtureManifestPath,
  getEarlyTerminateCondition: mocks.getEarlyTerminateCondition,
  getRequiredSkillsCondition: mocks.getRequiredSkillsCondition,
  getSkillName: mocks.getSkillName,
  getSystemPrompt: mocks.getSystemPrompt,
  getTakeScreenshotCondition: mocks.getTakeScreenshotCondition,
}));

import { SdkAgentExecutor } from "../sdk-agent-executor.ts";

const convertedEvents: Trajectory["events"] = [
  {
    type: "assistant_message",
    data: {
      content: "Agent response",
    },
  },
];

const agentMetadata: AgentMetadata = {
  events: [],
  testComments: [],
  turnCount: 1,
  toolCounts: {},
  skillFiles: {},
  skillsLoaded: [
    {
      pluginDirname: "test-plugin",
      name: "target-skill",
    },
  ],
};

const defaultStimulus: Stimulus = {
  name: "executor test",
  prompt: "Initial prompt",
  tags: {
    skill: "target-skill",
  },
};

const defaultOptions: ExecutorOptions = {
  timeout: 30_000,
  workDir: "/tmp/sdk-agent-executor-test",
  model: "test-model",
};

class FakeAgentRunner implements IAgentRunner {
  readonly run = vi.fn<(config: AgentRunConfig) => Promise<AgentMetadata>>();
  readonly cleanup = vi.fn<() => Promise<void>>();

  constructor() {
    this.run.mockResolvedValue(agentMetadata);
    this.cleanup.mockResolvedValue();
  }
}

class TestSdkAgentExecutor extends SdkAgentExecutor {
  constructor(runner: IAgentRunner) {
    super({
      name: "test-sdk-agent-runner",
      createRunner: () => runner,
    });
  }

  async shutdown(): Promise<void> {
    // no-op
  }
}

// Warning: These tests mock environment variables by setting and resetting them.
// Disable concurrent to avoid race conditions.
// If parallel is needed, configure vitest to use isolated worker processes.
describe("SdkAgentExecutor", { concurrent: false }, () => {
  let runner: FakeAgentRunner;
  let executor: TestSdkAgentExecutor;
  let originalExactSkill: string | undefined;
  let originalPreserveWorkspaceRoot: string | undefined;

  beforeEach(() => {
    originalExactSkill = process.env.VALLY_RUNNER_EXACT_SKILL;
    originalPreserveWorkspaceRoot = process.env.VALLY_PRESERVE_WORKSPACE_ROOT;
    delete process.env.VALLY_RUNNER_EXACT_SKILL;
    delete process.env.VALLY_PRESERVE_WORKSPACE_ROOT;

    vi.clearAllMocks();
    mocks.convertToTrajectoryEvents.mockReturnValue(convertedEvents);
    mocks.createMarkdownReport.mockResolvedValue(undefined);
    mocks.getAzureFixtureManifestPath.mockReturnValue(undefined);
    mocks.getAzureScopePrompt.mockReturnValue("Azure scope");
    mocks.getEarlyTerminateCondition.mockReturnValue({});
    mocks.getRequiredSkillsCondition.mockReturnValue(undefined);
    mocks.getSkillName.mockReturnValue("target-skill");
    mocks.getSystemPrompt.mockReturnValue(undefined);
    mocks.getTakeScreenshotCondition.mockReturnValue({});
    mocks.listPlugins.mockReturnValue([
      {
        dirname: "test-plugin",
        skills: [
          {
            pluginDirname: "test-plugin",
            name: "target-skill",
          },
          {
            pluginDirname: "test-plugin",
            name: "dependency-skill",
          },
        ],
      },
    ]);

    runner = new FakeAgentRunner();
    executor = new TestSdkAgentExecutor(runner);
  });

  afterEach(() => {
    if (originalExactSkill === undefined) {
      delete process.env.VALLY_RUNNER_EXACT_SKILL;
    } else {
      process.env.VALLY_RUNNER_EXACT_SKILL = originalExactSkill;
    }
    if (originalPreserveWorkspaceRoot === undefined) {
      delete process.env.VALLY_PRESERVE_WORKSPACE_ROOT;
    } else {
      process.env.VALLY_PRESERVE_WORKSPACE_ROOT = originalPreserveWorkspaceRoot;
    }
  });

  test("builds the run configuration and trajectory for multiple turns", async () => {
    mocks.getRequiredSkillsCondition.mockReturnValue(["dependency-skill"]);
    const stimulus: Stimulus = {
      ...defaultStimulus,
      turns: ["First turn", "Second turn", "Third turn"],
      constraints: {
        max_turns: 7,
      },
    };

    const trajectory = await executor.execute(stimulus, defaultOptions);
    const runConfig = runner.run.mock.calls[0][0];
    const uvCacheDir = runConfig.env?.UV_CACHE_DIR;

    expect(uvCacheDir).toBeDefined();
    const relUvCacheDir = path.relative(defaultOptions.workDir, uvCacheDir!);
    expect(relUvCacheDir.startsWith("..") || path.isAbsolute(relUvCacheDir)).toBe(true);
    expect(fs.existsSync(uvCacheDir!)).toBe(false);
    expect(runner.run).toHaveBeenCalledWith({
      workspace: defaultOptions.workDir,
      env: {
        UV_CACHE_DIR: uvCacheDir,
      },
      model: defaultOptions.model,
      prompt: "First turn",
      shouldEarlyTerminate: undefined,
      followUp: ["Second turn", "Third turn"],
      systemPrompt: undefined,
      timeout: defaultOptions.timeout,
      takeScreenshot: undefined,
      requiredSkills: [
        {
          pluginDirname: "test-plugin",
          name: "dependency-skill",
        },
      ],
      includeSkills: undefined,
      maxTurns: 7,
      preserveWorkspace: true,
    });
    expect(mocks.createMarkdownReport).toHaveBeenCalledWith(
      "target-skill_executor_test",
      expect.objectContaining({
        prompt: "First turn",
      }),
      agentMetadata,
    );
    expect(runner.cleanup).toHaveBeenCalledOnce();
    expect(trajectory).toMatchObject({
      stimulus,
      events: convertedEvents,
      output: "Agent response",
      workDir: defaultOptions.workDir,
      metadata: {
        model: defaultOptions.model,
        executor: "test-sdk-agent-runner",
        skillsLoaded: ["target-skill"],
        sessionID: "unknown",
      },
    });
  });

  test("uses stimulus.prompt and exact-skill mode when turns are absent", async () => {
    process.env.VALLY_RUNNER_EXACT_SKILL = "true";

    await executor.execute(defaultStimulus, defaultOptions);

    expect(runner.run).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: defaultStimulus.prompt,
        followUp: undefined,
        requiredSkills: [
          {
            pluginDirname: "test-plugin",
            name: "target-skill",
          },
        ],
        includeSkills: [
          {
            pluginDirname: "test-plugin",
            name: "target-skill",
          },
        ],
      }),
    );
  });

  test("snapshots the provided workspace for deferred grading", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "deferred-grading-"));
    const source = path.join(root, "source");
    const persistentRoot = path.join(root, "preserved");
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, "seed.txt"), "prepared workspace", "utf8");
    process.env.VALLY_PRESERVE_WORKSPACE_ROOT = persistentRoot;

    try {
      const trajectory = await executor.execute(defaultStimulus, {
        ...defaultOptions,
        workDir: source,
      });
      const runConfig = runner.run.mock.calls[0][0];
      const snapshots = fs.readdirSync(persistentRoot);

      expect(runConfig.workspace).toBe(source);
      expect(fs.readFileSync(
        path.join(persistentRoot, snapshots[0], "seed.txt"),
        "utf8"
      )).toBe("prepared workspace");
      expect(fs.readFileSync(
        path.join(persistentRoot, snapshots[0], ".vally-source-workspace"),
        "utf8"
      )).toBe(source);
      expect(trajectory.workDir).toBe(source);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("exports evaluation-answer billing from SDK usage events", async () => {
    runner.run.mockResolvedValue({
      ...agentMetadata,
      events: [{
        id: "usage",
        timestamp: new Date().toISOString(),
        parentId: null,
        type: "assistant.usage",
        data: {
          model: "test-model",
          copilotUsage: { totalNanoAiu: 1_250_000_000 },
        },
      } as SessionEvent],
      completionStatus: "completed",
    });

    const trajectory = await executor.execute(defaultStimulus, defaultOptions);

    expect(trajectory.metadata).toMatchObject({
      evaluationAnswerBilling: {
        source: "copilot_usage.totalNanoAiu",
        usageEvents: 1,
        usageEventsWithBilling: 1,
        reportedAiCredits: 1.25,
        completeAiCredits: 1.25,
      },
      completionStatus: "completed",
    });
  });

  test("cleans up the runner when execution fails", async () => {
    const executionError = new Error("run failed");
    let uvCacheDirDuringRun: string | undefined;
    let existedDuringRun = false;
    runner.run.mockImplementation(async (config) => {
      uvCacheDirDuringRun = config.env?.UV_CACHE_DIR;
      existedDuringRun = Boolean(uvCacheDirDuringRun && fs.existsSync(uvCacheDirDuringRun));
      throw executionError;
    });

    await expect(executor.execute(defaultStimulus, defaultOptions))
      .rejects.toBe(executionError);
    expect(runner.cleanup).toHaveBeenCalledOnce();
    expect(existedDuringRun).toBe(true);
    expect(uvCacheDirDuringRun).toBeDefined();
    expect(fs.existsSync(uvCacheDirDuringRun!)).toBe(false);
  });

  test("cleans up the runner when trajectory conversion fails", async () => {
    const conversionError = new Error("conversion failed");
    mocks.convertToTrajectoryEvents.mockImplementation(() => {
      throw conversionError;
    });

    await expect(executor.execute(defaultStimulus, defaultOptions))
      .rejects.toBe(conversionError);
    expect(runner.cleanup).toHaveBeenCalledOnce();
  });

  test("cleans up the runner when report creation fails", async () => {
    const reportError = new Error("report failed");
    mocks.createMarkdownReport.mockRejectedValue(reportError);

    await expect(executor.execute(defaultStimulus, defaultOptions))
      .rejects.toBe(reportError);
    expect(runner.cleanup).toHaveBeenCalledOnce();
  });

  test("preserves execution and cleanup errors when both fail", async () => {
    const executionError = new Error("run failed");
    const cleanupError = new Error("cleanup failed");
    runner.run.mockRejectedValue(executionError);
    runner.cleanup.mockRejectedValue(cleanupError);

    const result = executor.execute(defaultStimulus, defaultOptions);

    await expect(result).rejects.toMatchObject({
      errors: [executionError, cleanupError],
      cause: executionError,
    });
  });

  test("rejects fixture paths that escape the skill fixture directory", async () => {
    mocks.getAzureFixtureManifestPath.mockReturnValue("../../outside.json");

    await expect(executor.execute(defaultStimulus, defaultOptions))
      .rejects.toThrow("azureFixture must resolve under");
    expect(mocks.readManifest).not.toHaveBeenCalled();
    expect(runner.run).not.toHaveBeenCalled();
  });

  test("provisions and cleans up a non-persisted fixture", async () => {
    const manifest = {
      bicepConfigs: [],
      postTestScript: {
        path: "verify.ts",
      },
    };
    const context = {
      runId: "run-id",
      suffix: "suffix",
      subscriptionId: "subscription-id",
      tenantId: "tenant-id",
      resourceGroupNames: {
        test: "test-rg",
      },
      testPrincipalId: "principal-id",
    };
    mocks.getAzureFixtureManifestPath.mockReturnValue("fixture.json");
    mocks.readManifest.mockReturnValue(manifest);
    mocks.provision.mockReturnValue({
      context,
      output: JSON.stringify({
        resourceGroups: ["test-rg", "dependency-rg"],
      }),
    });

    await executor.execute(defaultStimulus, defaultOptions);

    expect(runner.run).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: `${defaultStimulus.prompt}\nAzure scope`,
      }),
    );
    expect(mocks.runPostTestScript).toHaveBeenCalledWith(
      context,
      manifest,
      expect.stringMatching(/target-skill$/u),
    );
    expect(mocks.deleteResourceGroup.mock.calls).toEqual([
      ["test-rg"],
      ["dependency-rg"],
    ]);
  });

  test("does not delete temporary fixture resource groups", async () => {
    mocks.getAzureFixtureManifestPath.mockReturnValue("fixture.json");
    mocks.readManifest.mockReturnValue({
      bicepConfigs: [],
      persistence: "temporary",
    });
    mocks.provision.mockReturnValue({
      context: {},
      output: JSON.stringify({
        resourceGroups: ["persisted-rg"],
      }),
    });

    await executor.execute(defaultStimulus, defaultOptions);

    expect(mocks.deleteResourceGroup).not.toHaveBeenCalled();
  });

  test("does not delete permanent fixture resource groups", async () => {
    mocks.getAzureFixtureManifestPath.mockReturnValue("fixture.json");
    mocks.readManifest.mockReturnValue({
      bicepConfigs: [],
      persistence: "permanent",
    });
    mocks.provision.mockReturnValue({
      context: {},
      output: JSON.stringify({
        resourceGroups: ["persisted-rg"],
      }),
    });

    await executor.execute(defaultStimulus, defaultOptions);

    expect(mocks.deleteResourceGroup).not.toHaveBeenCalled();
  });
});
