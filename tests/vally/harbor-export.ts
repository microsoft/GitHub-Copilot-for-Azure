/*
cd tests && npx --no-install vally export --eval-spec ../evals/azure-skills/azure-aigateway/eval.yaml --exporter @microsoft/vally-exporter-harbor --grader-plugin ../../../tests/vally/vally-graders.ts --output-dir ../harbor/azure-aigateway -- baseImage=ubuntu:24.04
*/

import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { harborTaskName } from "./harbor-task-name.ts";
import type { EarlyTerminateCondition } from "./tag-helpers.ts";

const repoRoot = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const evalsDir = path.join(repoRoot, "evals");
const require = createRequire(import.meta.url);
/** Directory, relative to the task's environment/ build context, holding test-only hooks. */
export const HARBOR_HOOKS_CONTEXT_DIR = "vally-hooks";
/** Well-defined location of the test-only hooks inside the task image. */
export const HARBOR_HOOKS_IMAGE_DIR = "/opt/vally/hooks";
const earlyTerminateScriptSource = fileURLToPath(new URL("./harbor-hooks/early-terminate.mjs", import.meta.url));
const earlyTerminateScriptImagePath = `${HARBOR_HOOKS_IMAGE_DIR}/scripts/early-terminate.mjs`;
const hookConditionTypes = new Set<EarlyTerminateCondition["type"]>([
  "skill-call", "tool-call-count", "tool-call-match", "tool-call-result",
]);

type HookEventName = "PreToolUse" | "PostToolUse";

type TaskConfig = {
  stimulus: string;
  dependencies: string[];
  earlyTerminate: EarlyTerminateCondition[];
};

/**
 * Builds the test-only hook files for a stimulus's earlyTerminate conditions.
 * Returns undefined when no condition can be enforced by a hook.
 * Keys are paths relative to the hooks directory; values are file contents.
 */
export function buildEarlyTerminateHookFiles(stimulus: string, conditions: EarlyTerminateCondition[]): Record<string, string> | undefined {
  const supported = conditions.filter(condition => hookConditionTypes.has(condition.type));
  if (supported.length === 0) {
    return undefined;
  }
  const events: HookEventName[] = [];
  if (supported.some(c => c.type === "tool-call-count" || c.type === "tool-call-match")) {
    events.push("PreToolUse");
  }
  if (supported.some(c => c.type === "skill-call" || c.type === "tool-call-result")) {
    events.push("PostToolUse");
  }
  const command = (harness: "copilot" | "claude", event: HookEventName) =>
    `node ${earlyTerminateScriptImagePath} --harness ${harness} --event ${event === "PreToolUse" ? "pre" : "post"}`;

  const copilotHooks = Object.fromEntries(events.map(event => [event, [{
    type: "command",
    timeoutSec: 10,
    osx: command("copilot", event),
    linux: command("copilot", event),
    bash: command("copilot", event),
  }]]));
  const claudeHooks = Object.fromEntries(events.map(event => [event, [{
    hooks: [{ type: "command", command: command("claude", event), timeout: 10 }],
  }]]));
  const unsupported = conditions.filter(condition => !hookConditionTypes.has(condition.type));

  const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
  return {
    "copilot-hooks.json": json({ hooks: copilotHooks }),
    "claude-hooks.json": json({ hooks: claudeHooks }),
    "early-terminate/conditions.json": json({ stimulus, conditions: supported, unsupported }),
  };
}

function readEarlyTerminateTag(entry: object, location: string): EarlyTerminateCondition[] {
  const tags = "tags" in entry ? entry.tags : undefined;
  if (!tags || typeof tags !== "object" || !("earlyTerminate" in tags)) {
    return [];
  }
  const raw = tags.earlyTerminate;
  const message = `${location}: tags.earlyTerminate must be a JSON-encoded array of conditions`;
  if (typeof raw !== "string") {
    throw new Error(message);
  }
  let conditions: unknown;
  try {
    conditions = JSON.parse(raw);
  } catch (error) {
    throw new Error(message, { cause: error });
  }
  if (!Array.isArray(conditions)) {
    throw new Error(message);
  }
  return conditions as EarlyTerminateCondition[];
}

/**
 * Writes early-terminate hooks into the task's build context.
 * Returns the Dockerfile instruction that copies them, or undefined when the stimulus has none.
 */
function addEarlyTerminateHooks(taskDir: string, config: TaskConfig): string | undefined {
  const files = buildEarlyTerminateHookFiles(config.stimulus, config.earlyTerminate);
  if (!files) {
    return undefined;
  }
  const hooksDir = path.join(taskDir, "environment", HARBOR_HOOKS_CONTEXT_DIR);
  for (const [relativePath, content] of Object.entries(files)) {
    const filePath = path.join(hooksDir, relativePath);
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, content);
  }
  mkdirSync(path.join(hooksDir, "scripts"), { recursive: true });
  copyFileSync(earlyTerminateScriptSource, path.join(hooksDir, "scripts", "early-terminate.mjs"));
  return `COPY ["${HARBOR_HOOKS_CONTEXT_DIR}/", "${HARBOR_HOOKS_IMAGE_DIR}/"]`;
}

const azdVersion = "1.23.13";
const dependencyBlocks = new Map<string, readonly string[]>([
  ["azd", [
    "# Harbor dependency: azd",
    "RUN set -eu; \\",
    "    apt-get update; \\",
    "    apt-get install -y --no-install-recommends ca-certificates curl; \\",
    "    case \"$(dpkg --print-architecture)\" in \\",
    "      amd64) arch=amd64; sha=b8e09ea88135285440c320586f2798830032af1da1eb1b4bae00457b07e10e0c ;; \\",
    "      arm64) arch=arm64; sha=88d9ceaf4c8c3b16ff81cab07b32ba0b967b5f1b77725ea5a30e24003aa7826d ;; \\",
    "      *) echo 'Unsupported architecture for azd' >&2; exit 1 ;; \\",
    "    esac; \\",
    "    tmp=$(mktemp -d); \\",
    "    trap 'rm -rf \"$tmp\"' EXIT; \\",
    `    curl -fsSL "https://github.com/Azure/azure-dev/releases/download/azure-dev-cli_${azdVersion}/azd-linux-\${arch}.tar.gz" -o "$tmp/azd.tar.gz"; \\`,
    "    printf '%s  %s\\n' \"$sha\" \"$tmp/azd.tar.gz\" | sha256sum -c -; \\",
    "    tar -xzf \"$tmp/azd.tar.gz\" -C \"$tmp\" \"azd-linux-$arch\"; \\",
    "    install -m 0755 \"$tmp/azd-linux-$arch\" /usr/local/bin/azd; \\",
    "    azd version; \\",
    "    rm -rf /var/lib/apt/lists/*",
  ]],
]);

function readDependencyTag(entry: object, location: string): string[] | undefined {
  const tags = "tags" in entry ? entry.tags : undefined;
  if (!tags || typeof tags !== "object" || !("harborDependencies" in tags)) {
    return undefined;
  }
  const raw = tags.harborDependencies;
  const message = `${location}: tags.harborDependencies must be a JSON-encoded array of dependency IDs`;
  if (typeof raw !== "string") {
    throw new Error(message);
  }
  let ids: unknown;
  try {
    ids = JSON.parse(raw);
  } catch (error) {
    throw new Error(message, { cause: error });
  }
  if (!Array.isArray(ids)) {
    throw new Error(message);
  }
  const blocks = new Set<readonly string[]>();
  for (const id of ids) {
    if (typeof id !== "string") {
      throw new Error(message);
    }
    const block = dependencyBlocks.get(id);
    if (!block) {
      throw new Error(`${location}: unknown Harbor dependency "${id}"`);
    }
    blocks.add(block);
  }
  return [...blocks].flat();
}

function readTaskConfigs(evalPath: string): Map<string, TaskConfig> {
  const suite: unknown = parse(readFileSync(evalPath, "utf8"));
  if (!suite || typeof suite !== "object" || !("stimuli" in suite) || !Array.isArray(suite.stimuli)) {
    throw new Error(`${evalPath}: expected a stimuli list`);
  }
  const defaults = readDependencyTag(suite, evalPath) ?? [];
  const tasks = new Map<string, TaskConfig>();
  for (const [index, stimulus] of suite.stimuli.entries()) {
    if (!stimulus || typeof stimulus !== "object" ||
        typeof stimulus.name !== "string" || !stimulus.name.trim()) {
      throw new Error(`${evalPath}: stimulus ${index + 1} needs a non-empty name`);
    }
    const name = harborTaskName(stimulus.name);
    if (tasks.has(name)) {
      throw new Error(`${evalPath}: duplicate Harbor task name "${name}"`);
    }
    const location = `${evalPath}: stimulus "${stimulus.name}"`;
    tasks.set(name, {
      stimulus: stimulus.name,
      dependencies: readDependencyTag(stimulus, location) ?? defaults,
      earlyTerminate: readEarlyTerminateTag(stimulus, location),
    });
  }
  return tasks;
}

/**
 * Export all vally stimuli from an eval yaml file to Harbor tasks and patch the task files with necessary changes.
 * The reported Harbor tasks will be written to <repo-root>/harbor/{skill-name}/{normalized-stimuli-name}/**
 * Stimuli with hook-enforceable earlyTerminate tags also get test-only hooks copied to /opt/vally/hooks
 * (see docs/harbor-early-terminate-hooks.md).
 * @param evalYamlPath Absolute path to the eval yaml file.
 *
 * Requires built plugin output and the installed Vally Harbor exporter.
 * Run from tests/: npx tsx vally/harbor-export.ts /absolute/path/to/eval.yaml
 */
export function harborExport(evalYamlPath: string): void {
  if (!path.isAbsolute(evalYamlPath)) {
    throw new Error("evalYamlPath must be an absolute path");
  }
  const evalPath = path.normalize(evalYamlPath);
  const skill = path.basename(path.dirname(evalPath));
  const plugin = path.basename(path.dirname(path.dirname(evalPath)));
  if (path.dirname(path.dirname(path.dirname(evalPath))) !== evalsDir) {
    throw new Error("Expected an eval at <repo-root>/evals/<plugin>/<skill>/<file>.yaml");
  }
  if (!statSync(evalPath).isFile()) {
    throw new Error(`Eval is not a file: ${evalPath}`);
  }
  const skillsPath = path.join(repoRoot, "output", plugin, "skills");
  if (!statSync(skillsPath).isDirectory()) {
    throw new Error(`Built skills directory is missing: ${skillsPath}`);
  }

  exportEval(evalPath, path.join(repoRoot, "harbor", skill));
}

function exportEval(evalPath: string, outputDir: string): void {
  const taskConfigs = readTaskConfigs(evalPath);
  const vallyEntry = path.join(
    path.dirname(require.resolve("@microsoft/vally-cli/package.json")),
    "dist",
    "index.js",
  );

  // Check ancestors too: batch output directories follow the nested eval paths.
  for (let dir = outputDir; dir !== repoRoot; dir = path.dirname(dir)) {
    if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error(`Refusing to export through a symlinked output directory: ${dir}`);
    }
  }
  if (existsSync(outputDir)) {
    for (const entry of readdirSync(outputDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        rmSync(path.join(outputDir, entry.name), { recursive: true });
      }
    }
  }

  execFileSync(process.execPath, [
    vallyEntry, "export",
    "--eval-spec", evalPath,
    "--exporter", require.resolve("@microsoft/vally-exporter-harbor"),
    "--grader-plugin", fileURLToPath(new URL("./vally-graders.ts", import.meta.url)),
    "--output-dir", outputDir,
    "--", "baseImage=ubuntu:24.04",
  ], { cwd: path.join(repoRoot, "tests"), stdio: "inherit" });

  const tasks = readdirSync(outputDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory());
  if (tasks.length === 0) {
    throw new Error(`No Harbor tasks were exported to ${outputDir}`);
  }
  const exportedNames = new Set(tasks.map(task => task.name));
  for (const name of taskConfigs.keys()) {
    if (!exportedNames.has(name)) {
      throw new Error(`${evalPath}: expected Harbor task "${name}" was not exported`);
    }
  }
  for (const task of tasks) {
    const config = taskConfigs.get(task.name);
    if (!config) {
      throw new Error(`${evalPath}: unexpected exported Harbor task "${task.name}"`);
    }
    const taskDir = path.join(outputDir, task.name);
    const environmentDir = path.join(taskDir, "environment");
    const dockerfilePath = path.join(environmentDir, "Dockerfile");
    const dockerfile = readFileSync(dockerfilePath, "utf8");
    if (!/^USER root\s*$/m.test(dockerfile)) {
      throw new Error(`Missing USER root in ${dockerfilePath}`);
    }

    let patched = dockerfile.replace(/^USER root\s*$/m, () => [
      "USER root",
      "ENV npm_config_registry=https://packagefeedproxy.microsoft.io/npm/",      
      "ENV USE_COPILOT_CLI_VERSION=1.0.112",
      "RUN command apt-get update && apt-get install -y --no-install-recommends build-essential python3 libicu74",
      ...config.dependencies,
    ].join("\n"));
    // Test-only early-terminate hooks; the runtime merges them with the production hooks.
    const copyHooks = addEarlyTerminateHooks(taskDir, config);
    if (copyHooks) {
      patched = `${patched.replace(/\n*$/, "")}\n${copyHooks}\n`;
    }
    writeFileSync(dockerfilePath, patched);
  }
}

function findEvalYamlFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory() && entry.name !== "fixture") {
      files.push(...findEvalYamlFiles(entryPath));
    } else if (entry.isFile() && entry.name.endsWith(".yaml")) {
      files.push(entryPath);
    }
  }
  return files;
}

export function harborExportAll(): void {
  const harborDir = path.join(repoRoot, "harbor");
  const batchDir = path.join(harborDir, "_batch");
  for (const dir of [harborDir, batchDir]) {
    if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error(`Refusing to export through a symlinked output directory: ${dir}`);
    }
  }
  rmSync(batchDir, { recursive: true, force: true });

  const failures: string[] = [];
  for (const evalPath of findEvalYamlFiles(evalsDir).sort()) {
    const relativeEvalPath = path.relative(evalsDir, evalPath);
    try {
      exportEval(evalPath, path.join(batchDir, relativeEvalPath));
    } catch (error) {
      failures.push(`${relativeEvalPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (failures.length > 0) {
    throw new Error(failures.join("\n"));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const evalPath = process.argv[2];
  if (evalPath === "" || process.argv.length > 3) {
    console.error("Usage: npx tsx vally/harbor-export.ts [absolute-eval-yaml-path]");
    process.exitCode = 2;
  } else {
    try {
      if (evalPath === undefined) {
        harborExportAll();
      } else {
        harborExport(evalPath);
      }
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  }
}
