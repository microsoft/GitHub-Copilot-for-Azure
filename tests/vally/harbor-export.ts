/*
cd tests && npx --no-install vally export --eval-spec ../evals/azure-skills/azure-aigateway/eval.yaml --exporter @microsoft/vally-exporter-harbor --grader-plugin ../../../tests/vally/vally-graders.ts --output-dir ../harbor/azure-aigateway -- baseImage=ubuntu:24.04
*/

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const evalsDir = path.join(repoRoot, "evals");
const require = createRequire(import.meta.url);

/**
 * Export all vally stimuli from an eval yaml file to Harbor tasks and patch the task files with necessary changes.
 * The reported Harbor tasks will be written to <repo-root>/harbor/{skill-name}/{normalized-stimuli-name}/**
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
  for (const task of tasks) {
    const taskDir = path.join(outputDir, task.name);
    const environmentDir = path.join(taskDir, "environment");
    const dockerfilePath = path.join(environmentDir, "Dockerfile");
    const dockerfile = readFileSync(dockerfilePath, "utf8");
    if (!/^USER root\s*$/m.test(dockerfile)) {
      throw new Error(`Missing USER root in ${dockerfilePath}`);
    }
    
    // Step 3: Patch the Dockerfile generated at harbor/{skill-name}/{normalized-stimuli-name}/environment/Dockerfile to include these additional lines right after USER root
    // - ENV npm_config_registry=https://packagefeedproxy.microsoft.io/npm/
    // - RUN command apt-get update && apt-get install -y --no-install-recommends build-essential python3 libicu74
    const patched = dockerfile.replace(/^USER root\s*$/m, [
      "USER root",
      "ENV npm_config_registry=https://packagefeedproxy.microsoft.io/npm/",      
      "ENV USE_COPILOT_CLI_VERSION=1.0.112",
      "RUN command apt-get update && apt-get install -y --no-install-recommends build-essential python3 libicu74",
    ].join("\n"));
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
