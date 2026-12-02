import {
  computeMetrics,
  type Executor,
  type ExecutorOptions,
  type Stimulus,
  type Trajectory,
} from "@microsoft/vally";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  deleteResourceGroup,
  type FixtureManifest,
  type PostTestScriptConfig,
  type ProvisionScriptOutput,
  readManifest,
} from "../azure-fixtures/fixture-common.ts";
import {
  provision,
  type ProvisionManifestOutput,
  runPostTestScript,
} from "../azure-fixtures/provision-fixture.ts";
import {
  collectEvaluationAnswerBilling,
  type EvaluationAnswerBilling,
} from "../skill-improvement/billing.ts";
import {
  convertToTrajectoryEvents,
  createMarkdownReport,
  getAzureScopePrompt,
  type AgentMetadata,
  type AgentRunConfig,
  type AgentRunnerConfig,
  type IAgentRunner,
} from "../utils/agent-runner.ts";
import { listPlugins, type Plugin, type SkillRef } from "../utils/skill-loader.ts";
import {
  getAzureFixtureManifestPath,
  getEarlyTerminateCondition,
  getRequiredSkillsCondition,
  getSkillName,
  getSystemPrompt,
  getTakeScreenshotCondition,
} from "./tag-helpers.ts";
import { normalizeTestName } from "./utils.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const modelOverride = process.env.MODEL_OVERRIDE?.trim() || undefined;
const SOURCE_WORKSPACE_MARKER = ".vally-source-workspace";

function preserveWorkspace(source: string): void {
  const persistentRoot = process.env.VALLY_PRESERVE_WORKSPACE_ROOT?.trim();
  if (!persistentRoot) {
    return;
  }

  fs.mkdirSync(persistentRoot, { recursive: true });
  const target = fs.mkdtempSync(path.join(persistentRoot, "workspace-"));
  for (const entry of fs.readdirSync(source)) {
    fs.cpSync(path.join(source, entry), path.join(target, entry), {
      recursive: true,
    });
  }
  fs.writeFileSync(path.join(target, SOURCE_WORKSPACE_MARKER), source, "utf8");
}

type BilledTrajectory = Trajectory & {
  metadata: Trajectory["metadata"] & {
    evaluationAnswerBilling: EvaluationAnswerBilling;
    completionStatus: AgentMetadata["completionStatus"];
  };
};

export type SdkAgentExecutorConfig = {
  name: string;
  createRunner: (config: AgentRunnerConfig) => IAgentRunner;
};

export abstract class SdkAgentExecutor implements Executor {
  readonly name: string;
  readonly supportsMultiTurn = true;
  readonly supportsPreparedWorkspace = true;

  private config: SdkAgentExecutorConfig;

  protected constructor(config: SdkAgentExecutorConfig) {
    this.config = config;
    this.name = config.name;
  }

  async execute(stimulus: Stimulus, options: ExecutorOptions): Promise<BilledTrajectory> {
    const startedAt = new Date();
    const tags = stimulus.tags;
    const skillName = getSkillName(tags);
    const normalizedTestName = normalizeTestName(skillName, stimulus.name);
    const agentRunner = this.config.createRunner({ testName: normalizedTestName });
    const workDir = options.workDir;
    const model = modelOverride ?? options.model ?? "claude-sonnet-5";
    const { shouldEarlyTerminate } = getEarlyTerminateCondition(tags);
    const systemPrompt = getSystemPrompt(tags);
    const { takeScreenshot } = getTakeScreenshotCondition(tags);
    const requiredSkills = getRequiredSkillsCondition(tags);
    const plugins = listPlugins();
    const plugin: Plugin | undefined = plugins.find(candidate =>
      candidate.skills.some(skillRef => skillRef.name === skillName));
    const requiredSkillRefs: SkillRef[] = [];

    for (const requiredSkill of requiredSkills ?? [skillName]) {
      const owningPlugin = plugins.find(candidate =>
        candidate.skills.some(skillRef => skillRef.name === requiredSkill));
      if (owningPlugin) {
        requiredSkillRefs.push({
          pluginDirname: owningPlugin.dirname,
          name: requiredSkill,
        });
      }
    }

    const prompt = stimulus.turns ? stimulus.turns[0] : stimulus.prompt;
    const followUps = stimulus.turns ? stimulus.turns.slice(1) : undefined;
    // Keep uv's cache outside workDir so it never pollutes workspace diffs, repo
    // snapshots, or preserved workspace copies while remaining isolated per run.
    const uvCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "vally-uv-cache-"));
    const runConfig: AgentRunConfig = {
      workspace: workDir,
      env: {
        ...options.env,
        UV_CACHE_DIR: uvCacheDir,
      },
      model,
      prompt,
      shouldEarlyTerminate,
      followUp: followUps,
      systemPrompt,
      timeout: options.timeout,
      takeScreenshot,
      requiredSkills: requiredSkillRefs.length > 0 ? requiredSkillRefs : undefined,
      includeSkills: process.env.VALLY_RUNNER_EXACT_SKILL === "true"
        ? requiredSkillRefs
        : undefined,
      maxTurns: stimulus.constraints?.max_turns,
      preserveWorkspace: true,
    };

    let fixtureResourceGroups: string[] = [];
    let postTestScriptConfig: PostTestScriptConfig | undefined;
    let persistFixture = false;
    let provisionOutput: ProvisionManifestOutput | undefined;
    let manifest: FixtureManifest | undefined;
    let absoluteManifestPath: string | undefined;
    const relativeManifestPath = getAzureFixtureManifestPath(tags);

    try {
      if (!plugin?.dirname) {
        throw new Error(`Unable to resolve plugin for skill ${skillName}`);
      }

      if (relativeManifestPath) {
        const fixtureBaseDir = path.resolve(
          __dirname,
          `../../evals/${plugin.dirname}/${skillName}`,
        );
        absoluteManifestPath = path.resolve(fixtureBaseDir, relativeManifestPath);
        const relativePath = path.relative(fixtureBaseDir, absoluteManifestPath);
        if (relativePath.startsWith("..") || path.isAbsolute(relativePath)) {
          throw new Error(
            `azureFixture must resolve under ${fixtureBaseDir}: ${relativeManifestPath}`,
          );
        }

        manifest = readManifest(absoluteManifestPath);

        provisionOutput = await provision(absoluteManifestPath, manifest);
        const parsedProvisionOutput: ProvisionScriptOutput = JSON.parse(
          provisionOutput.output,
        );
        runConfig.prompt += `\n${getAzureScopePrompt(parsedProvisionOutput)}`;
        fixtureResourceGroups = parsedProvisionOutput.resourceGroups;
        postTestScriptConfig = manifest.postTestScript;
        persistFixture = manifest.persistence === "temporary" || manifest.persistence === "permanent";
      }

      let trajectory: BilledTrajectory | undefined;
      let executionError: unknown;
      try {
        const agentMetadata: AgentMetadata = await agentRunner.run(runConfig);
        const completedAt = new Date();
        const events = convertToTrajectoryEvents(agentMetadata);
        const metrics = computeMetrics(events);
        const agentOutput = events
          .filter(event => event.type === "assistant_message")
          .map(event => event.data.content)
          .join("\n");
        const sessionId = agentMetadata.events.find(event => event.type === "session.start")?.data.sessionId;

        await createMarkdownReport(normalizedTestName, runConfig, agentMetadata);

        const trajectoryMetadata: BilledTrajectory["metadata"] = {
          startedAt,
          completedAt,
          model,
          executor: this.name,
          skillsLoaded: agentMetadata.skillsLoaded.map(ref => ref.name),
          sessionID: sessionId ?? "unknown",
          evaluationAnswerBilling: collectEvaluationAnswerBilling(
            agentMetadata.events,
            agentMetadata.completionStatus === "completed",
          ),
          completionStatus: agentMetadata.completionStatus,
        };

        trajectory = {
          id: crypto.randomUUID(),
          stimulus,
          events,
          output: agentOutput,
          workDir,
          metadata: trajectoryMetadata,
          metrics: {
            ...metrics,
            wallTimeMs: completedAt.getTime() - startedAt.getTime(),
          },
        };
      } catch (error) {
        executionError = error;
      }

      let cleanupError: unknown;
      try {
        await agentRunner.cleanup();
      } catch (error) {
        cleanupError = error;
      }

      if (executionError !== undefined && cleanupError !== undefined) {
        throw new AggregateError(
          [executionError, cleanupError],
          "Agent execution and cleanup both failed.",
          { cause: executionError },
        );
      }
      if (executionError !== undefined) {
        throw executionError;
      }
      if (cleanupError !== undefined) {
        throw cleanupError;
      }

      if (postTestScriptConfig) {
        runPostTestScript(
          provisionOutput!.context,
          manifest!,
          path.dirname(absoluteManifestPath!),
        );
      }

      preserveWorkspace(workDir);
      return trajectory!;
    } finally {
      try {
        fs.rmSync(uvCacheDir, { recursive: true, force: true });
      } catch {
        // Suppress cache cleanup failures so they do not mask test results.
      }
      if (!persistFixture) {
        for (const resourceGroupName of fixtureResourceGroups) {
          try {
            deleteResourceGroup(resourceGroupName);
          } catch {
            // Suppress cleanup failures so they do not mask test results.
          }
        }
      }
    }
  }

  abstract shutdown(): Promise<void>;
}
