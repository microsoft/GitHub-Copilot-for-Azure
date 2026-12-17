import { afterEach, describe, expect, test, vi } from "vitest";
import type { CopilotClientOptions, SessionConfig, SessionEvent } from "@github/copilot-sdk";
import { useAgentRunner } from "../copilot-sdk-runner.ts";
import { getSkillsForTest } from "../skill-loader.ts";
import { collectEvaluationAnswerBilling } from "../../skill-improvement/billing.ts";

const scenario = vi.hoisted(() => ({
  mode: "completed",
  listener: undefined as ((event: SessionEvent) => Promise<void>) | undefined,
  clientOptions: vi.fn<(options: CopilotClientOptions) => void>(),
  sessionConfig: vi.fn<(config: SessionConfig) => void>(),
}));

vi.mock("@github/copilot-sdk", () => ({
  CopilotClient: class {
    constructor(options: CopilotClientOptions) {
      scenario.clientOptions(options);
    }
    async createSession(config: SessionConfig) {
      scenario.sessionConfig(config);
      return {
        on: (listener: (event: SessionEvent) => Promise<void>) => { scenario.listener = listener; },
        send: async () => {
          await scenario.listener?.({
            id: "first-turn", timestamp: new Date().toISOString(), parentId: null,
            type: "assistant.turn_start", data: { turnId: "first" },
          });
          await scenario.listener?.({
            id: "usage", timestamp: new Date().toISOString(), parentId: "first-turn",
            type: "assistant.usage", ephemeral: true,
            data: { model: "test", copilotUsage: { totalNanoAiu: 1_250_000_000 } },
          });
          await scenario.listener?.({
            id: "turn", timestamp: new Date().toISOString(), parentId: "usage",
            type: "assistant.turn_start", data: { turnId: "second" },
          });
          if (scenario.mode !== "timeout") {
            await scenario.listener?.({
              id: "idle", timestamp: new Date().toISOString(), parentId: "turn",
              type: "session.idle", ephemeral: true, data: {},
            });
          }
        },
        abort: async () => {},
        disconnect: async () => {},
      };
    }
    async stop() {}
  },
  RuntimeConnection: { forStdio: () => ({}) },
  approveAll: () => {},
}));

vi.mock("../skill-loader.ts", () => ({
  DEFAULT_SKILL_CHAR_BUDGET: 1000,
  getSkillsForTest: vi.fn(async () => ({
    pluginDirectories: ["/test-output/test-plugin"],
    skillsLoaded: [],
    skillDirectories: [],
  })),
}));

afterEach(() => vi.unstubAllEnvs());

test("SDK registers built plugins and disables Azure MCP without removing the plugin", async () => {
  vi.stubEnv("VALLY_RUNNER_DISABLE_AZURE_MCP", "true");
  scenario.mode = "completed";
  await useAgentRunner({ testName: "copilot-sdk-plugin-setup" }).run({ prompt: "offline plugin setup test" });

  expect(scenario.clientOptions).toHaveBeenCalledWith(expect.objectContaining({
    builtinPluginDirectories: ["/test-output/test-plugin"],
    env: expect.objectContaining({ AZURE_MCP_COLLECT_TELEMETRY: "false" }),
  }));
  expect(scenario.sessionConfig).toHaveBeenCalledWith(expect.objectContaining({
    disabledMcpServers: ["azure"],
    enableSkills: false,
  }));
  const [sessionConfig] = scenario.sessionConfig.mock.calls[0];
  expect(sessionConfig).not.toHaveProperty("skillDirectories");
  expect(sessionConfig).not.toHaveProperty("mcpServers");
});

test("SDK skill selection uses the configured budget and ignores the deprecated includeSkills option", async () => {
  scenario.mode = "completed";
  const runner = useAgentRunner({ testName: "copilot-sdk-skill-selection" });
  const requiredSkills = [{ pluginDirname: "test-plugin", name: "required-skill" }];
  await runner.run({
    prompt: "offline skill selection test",
    requiredSkills,
    env: { SKILL_CHAR_BUDGET: "1234" },
    includeSkills: [{ pluginDirname: "test-plugin", name: "legacy-skill" }],
  });
  expect(getSkillsForTest).toHaveBeenCalledExactlyOnceWith(requiredSkills, 1234);
});

describe("SDK answer billing completion", () => {
  test.each(["completed", "timeout", "max-turns", "early-termination"])(
    "propagates %s without treating earlier requests as complete", async mode => {
      scenario.mode = mode;
      const runner = useAgentRunner({ testName: "copilot-sdk-billing" });
      const metadata = await runner.run({
        prompt: "offline billing test",
        timeout: mode === "timeout" ? 10 : undefined,
        maxTurns: mode === "max-turns" ? 1 : undefined,
        shouldEarlyTerminate: mode === "early-termination"
          ? metadata => metadata.events.some(event => event.type === "assistant.usage")
          : undefined,
      });
      expect(metadata.completionStatus).toBe(mode === "completed" ? "completed" : "aborted");
      expect(collectEvaluationAnswerBilling(metadata.events, metadata.completionStatus === "completed"))
        .toMatchObject({
          usageEvents: 1, usageEventsWithBilling: 1,
          completeAiCredits: mode === "completed" ? 1.25 : null,
        });
    }
  );
});
