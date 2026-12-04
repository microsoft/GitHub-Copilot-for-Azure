// Run the AzureBench pipeline scripts against a stub msbench-cli.
//
// npm --prefix scripts test -- src/azurebench/__tests__/pipeline.test.ts
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "vitest";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../../../..");
const SCRIPTS = path.join(ROOT, "pipelines/azurebench/scripts");
const HELPERS = path.resolve(HERE, "..");
const SELF = "https://github.com/microsoft/GitHub-Copilot-for-Azure";
const SHA = "a".repeat(40);

// Records each call's arguments and CAPI environment, then writes a fully resolved report.
const STUB = `#!/usr/bin/env bash
printf '%s\\n' "$@" '--END--' >> "$CAPTURE/args.txt"
printf '%s|%s|%s|%s|%s\\n' "\${CES_PROXY_BYPASS:-}" "\${CES_PROXY_FORCE:-}" "\${CES_PROXY_INTEGRATION_ID:-}" "\${CAPI_HMAC_KEY:-}" "\${GITHUB_COPILOT_INTEGRATION_ID:-}" > "$CAPTURE/env.txt"
if [ "$1" = run ]; then
  echo '{"event": "run_started", "data": {"run_id": "123"}}' > "$RESULTS_DIR/events.jsonl"
  echo '{"requested_instance_count": 1, "summary": {"benchmarks_overview": {"b": {"totals": {"num_passed_cases": 1}}}}}' > "$RESULTS_DIR/report.json"
fi
`;

type Env = Record<string, string | undefined>;
interface Result { status: number | null; stdout: string; stderr: string }

const temporary: string[] = [];
const temp = () => {
  const folder = mkdtempSync(path.join(tmpdir(), "azurebench-"));
  temporary.push(folder);
  return folder;
};
afterEach(() => {
  for (const folder of temporary.splice(0)) rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
});
const posix = (p: string) => p.split(path.sep).join("/");
const read = (p: string) => readFileSync(p, "utf8");
const pipeline = (name: string) => read(path.join(ROOT, "pipelines", name));
const write = (file: string, text: string) => writeFileSync(file, text, { mode: 0o755 });

function withBin(files: Record<string, string>): { folder: string; env: Env } {
  const folder = temp();
  const bin = path.join(folder, "bin");
  mkdirSync(bin);
  for (const [name, text] of Object.entries(files)) write(path.join(bin, name), text);
  return { folder, env: { PATH: bin + path.delimiter + process.env.PATH, CAPTURE: posix(folder) } };
}

function bash(script: string, args: string[], env: Env, cwd = ROOT): Result {
  const r = spawnSync("bash", [posix(script), ...args], { cwd, env: { ...process.env, ...env }, encoding: "utf8" });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

// Returns the script result, each msbench-cli call's arguments, and the CAPI environment it saw.
function runScript(script: string, args: string[], env: Env): { result: Result; calls: string[][]; seen?: string } {
  const { folder, env: base } = withBin({ "msbench-cli": STUB });
  const result = bash(path.join(SCRIPTS, script), args, { ...base, ...env });
  const captured = path.join(folder, "args.txt");
  const calls: string[][] = [];
  if (existsSync(captured)) {
    let call: string[] = [];
    for (const line of read(captured).split("\n").slice(0, -1)) {
      if (line === "--END--") {
        calls.push(call);
        call = [];
      } else {
        call.push(line);
      }
    }
  }
  const seen = existsSync(captured) ? read(path.join(folder, "env.txt")).trim() : undefined;
  return { result, calls, seen };
}

// Values after a flag, up to the next option.
function option(args: string[], flag: string): string[] | undefined {
  const at = args.indexOf(flag);
  if (at < 0) return undefined;
  const end = args.findIndex((a, i) => i > at && a.startsWith("-"));
  return args.slice(at + 1, end < 0 ? undefined : end);
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args], { encoding: "utf8" }).trim();
}

function helper(script: string, args: string[]): Result {
  const r = spawnSync(process.execPath, ["--import", "tsx", path.join(HELPERS, script), ...args], {
    cwd: path.join(ROOT, "scripts"), encoding: "utf8",
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe("TypeScript helpers", () => {
  test.each(["combine.ts", "check-release.ts", "check-results.ts"])("%s preserves usage errors", script => {
    const result = helper(script, []);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /Usage: npm --prefix scripts run azurebench:/);
  });

  test.each([
    { requested: 1, passed: 1, status: "0", expected: 0 },
    { requested: 1, passed: 0, status: "0", expected: 1 },
    { requested: 1, passed: 1, status: "1", expected: 1 },
    { requested: 0, passed: 0, status: "0", expected: 1 },
  ])("checks results from repository-relative paths: %j", ({ requested, passed, status, expected }) => {
    const folder = temp();
    write(path.join(folder, "report.json"), JSON.stringify({
      requested_instance_count: requested,
      summary: { benchmarks_overview: { b: { totals: { num_passed_cases: passed } } } },
    }));
    const result = helper("check-results.ts", [path.relative(ROOT, folder), status]);
    assert.equal(result.status, expected, result.stderr);
    assert.match(result.stdout, new RegExp(`Resolved ${passed}/${requested}`));
  });
});

describe("eval", () => {
  function evaluate(capi: string, useIdentity: string, env: Env = {}) {
    return runScript("run-eval.sh", [], {
      BENCHMARK: "azurebench@1.0.0", MODEL: "label", BACKEND: "ces-dev1", PACKAGE_DIR: "package",
      RESULTS_DIR: posix(temp()), CAPI: capi, USE_RUN_IDENTITY: useIdentity, CES_PROXY_FORCE: "true",
      CES_PROXY_INTEGRATION_ID: "stray",
      RUN_IDENTITY_CLIENT_ID: "client", RUN_IDENTITY_TENANT_ID: "tenant", RUN_IDENTITY_SUBSCRIPTION_ID: "sub",
      ...env,
    });
  }

  test("yaml is opt-in and uses our service connection", () => {
    const yaml = pipeline("azurebench-eval.yml");
    assert.match(yaml, /- name: submit\n(?:\s+\w+:.*\n)*?\s+default: false/);
    assert.match(yaml, /- name: authorizeCapi\n(?:\s+\w+:.*\n)*?\s+default: false/);
    assert.match(yaml, /- name: capi\n(?:\s+.*\n)*?\s+values:\n\s+- msbench\n\s+- ours\n/);
    assert.match(yaml, /- name: serviceConnection\n\s+value: azurebench_sc\n/);
    assert.doesNotMatch(yaml.slice(0, yaml.indexOf("\nvariables:")), /- name: serviceConnection/);
    assert.match(yaml, /- task: NodeTool@0/);
    assert.match(yaml, /npm ci --prefix scripts/);
  });

  test("msbench uses CES proxy without bypass or credentials", () => {
    const { result, calls, seen } = evaluate("msbench", "True", {
      CAPI_HMAC_KEY: "stray", GITHUB_COPILOT_INTEGRATION_ID: "stray", CES_PROXY_BYPASS: "true",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Resolved 1\/1/);
    const [args] = calls;
    assert.equal(option(args, "--encrypted-env"), undefined);
    assert.deepEqual(option(args, "--run_identity_client_id"), ["client"]);
    assert.ok(args.includes("harbor.keepIdentityForRun=true"));
    assert.equal(seen, "||||");
  });

  test("run ID is exported only in Azure Pipelines", () => {
    let { result } = evaluate("msbench", "False", { TF_BUILD: "" });
    assert.match(result.stdout, /Run ID: 123/);
    assert.doesNotMatch(result.stdout, /##vso/);
    ({ result } = evaluate("msbench", "False", { TF_BUILD: "True" }));
    assert.ok(result.stdout.includes("##vso[task.setvariable variable=RUN_ID;isOutput=true]123"));
    assert.ok(result.stdout.includes("##vso[build.addbuildtag]msbench-run-123"));
    assert.match(pipeline("azurebench-eval.yml"), /\$\(RunEval\.RUN_ID\)"\n\s+displayName: Display run ID\n/);
  });

  test("ours passes secret names only and rejects bad input", () => {
    const good = { GITHUB_COPILOT_INTEGRATION_ID: "test-id", CAPI_HMAC_KEY: "test-key", CES_PROXY_BYPASS: "true" };
    for (const bad of [{ CAPI_HMAC_KEY: "" }, { GITHUB_COPILOT_INTEGRATION_ID: "$(azurebench-capi-id)" }]) {
      const { result, calls } = evaluate("ours", "False", { ...good, ...bad });
      assert.equal(result.status, 2);
      assert.equal(calls.length, 0);
    }
    const { result, calls, seen } = evaluate("ours", "False", good);
    assert.equal(result.status, 0, result.stderr);
    const [args] = calls;
    assert.deepEqual(option(args, "--encrypted-env"), ["GITHUB_COPILOT_INTEGRATION_ID", "CAPI_HMAC_KEY"]);
    assert.equal(option(args, "--run_identity_client_id"), undefined);
    assert.ok(!args.includes("test-key"));
    assert.equal(seen, "|||test-key|test-id");
  });

  test("ours with BYOI clears bypass and passes credentials", () => {
    const good = { GITHUB_COPILOT_INTEGRATION_ID: "test-id", CAPI_HMAC_KEY: "test-key", CES_PROXY_BYPASS: "true" };
    const evaluated = evaluate("ours", "True", good);
    const { seen } = evaluated;
    let { result, calls } = evaluated;
    assert.equal(result.status, 0, result.stderr);
    const [args] = calls;
    assert.deepEqual(option(args, "--encrypted-env"), ["GITHUB_COPILOT_INTEGRATION_ID", "CAPI_HMAC_KEY"]);
    assert.deepEqual(option(args, "--run_identity_client_id"), ["client"]);
    assert.deepEqual(option(args, "--run_identity_tenant_id"), ["tenant"]);
    assert.deepEqual(option(args, "--run_identity_subscription_id"), ["sub"]);
    assert.ok(args.includes("harbor.keepIdentityForRun=true"));
    assert.ok(!args.includes("test-key") && !args.includes("test-id"));
    assert.equal(seen, "|||test-key|test-id");

    ({ result, calls } = evaluate("ours", "True", { ...good, RUN_IDENTITY_CLIENT_ID: "" }));
    assert.equal(result.status, 2);
    assert.equal(calls.length, 0);
  });
});

describe("eval.sh", () => {
  // Stub pip and agent generator, without submitting.
  function runEval(env: Env = {}): { result: Result; model?: string } {
    const { folder, env: base } = withBin({
      python: '#!/usr/bin/env bash\necho "$*" >> "$CAPTURE/pip.txt"\n',
      "msbench-agent-github-copilot-cli":
        '#!/usr/bin/env bash\nmkdir -p "$3/agent"\nfor f in agent-downloader.sh entry.sh agent_profile.yml setup.sh; do touch "$3/agent/$f"; done\n',
    });
    const result = bash(path.join(SCRIPTS, "eval.sh"), [], {
      ...base, BENCHMARK: "azurebench@1.0.0", MODEL: "label", BACKEND: "ces-dev1", CAPI: "msbench", COPILOT_MODEL: "auto",
      USE_RUN_IDENTITY: "True", SUBMIT: "False", AUTHORIZE_CAPI: "False", OUTPUT_DIR: posix(path.join(folder, "out")), ...env,
    });
    const model = path.join(folder, "out/agent-package/model.env");
    return { result, model: existsSync(model) ? read(model).trim() : undefined };
  }

  test("auto model follows CAPI and build-only skips submit", () => {
    for (const [capi, expected] of [["msbench", "claude-opus-4.5"], ["ours", "claude-opus-5.5"]]) {
      const { result, model } = runEval({ CAPI: capi });
      assert.equal(result.status, 0, result.stderr);
      assert.ok(model?.includes(`sweagent-capi:${expected}'`), model);
      assert.match(result.stdout, /built the agent package only/);
    }
    assert.ok(runEval({ COPILOT_MODEL: "sweagent-capi:other" }).model?.includes("sweagent-capi:other'"));
  });

  test("ours submit requires authorization before building", () => {
    const { result, model } = runEval({ CAPI: "ours", SUBMIT: "True" });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /AUTHORIZE_CAPI/);
    assert.equal(model, undefined);
  });
});

describe("release", () => {
  const releaseEnv = (env: Env = {}): Env => ({
    BENCHMARK: "azurebench", VERSION: "1.0.0", METADATA: "benchmarks/azurebench/registry.json",
    DATASET: "", PRIVATE: "True", BACKEND: "ces-dev1", SOURCE_REPOSITORY: SELF, SOURCE_COMMIT: SHA, ...env,
  });

  // This repository's dataset, pinned to HEAD as combine.ts does.
  function selfDataset(commit = git(ROOT, "rev-parse", "HEAD")): string {
    const row = JSON.parse(read(path.join(ROOT, "benchmarks/azurebench/dataset.jsonl")).split("\n")[0]);
    const file = path.join(temp(), "dataset.jsonl");
    write(file, JSON.stringify({ ...row, task_repo_commit: commit }) + "\n");
    return posix(file);
  }

  test("yaml has one informational parameter and uses our service connection", () => {
    const yaml = pipeline("azurebench-release.yml");
    const params = yaml.slice(yaml.indexOf("\nparameters:"), yaml.indexOf("\nvariables:"));
    assert.deepEqual([...params.matchAll(/- name: (\w+)/g)].map((m) => m[1]), ["about"]);
    assert.match(params, /values:\n\s+- combined\n/);
    assert.match(yaml, /- name: serviceConnection\n\s+value: azurebench_sc\n/);
  });

  test("export, validate and publish run as separate stages", () => {
    const yaml = pipeline("azurebench-release.yml");
    assert.deepEqual([...yaml.matchAll(/^ {6}- stage: (\w+)/gm)].map((m) => m[1]), ["ExportAzureSdk", "Validate", "Publish"]);
    const [exportSdk, rest] = yaml.split(/^ {6}- stage: Validate\n/m);
    const [validate, publish] = rest.split(/^ {6}- stage: Publish\n/m);
    assert.match(validate, /^ {8}dependsOn: ExportAzureSdk\n {8}condition: succeeded\(\)\n/);
    assert.match(publish, /^ {8}dependsOn: Validate\n {8}condition: succeeded\(\)\n/);
    assert.match(publish, /environment: azurebench-release\n/);
    // azure-sdk-pr code runs only in the export stage, which never sees the Registry connection.
    const exportStage = exportSdk.slice(exportSdk.indexOf("- stage: ExportAzureSdk"));
    assert.doesNotMatch(exportStage, /variables\.serviceConnection|checkout: self/);
    assert.match(exportStage, /artifactName: azure-sdk-split\n\s+targetPath: \$\(azureSdkSplitDir\)\n/);
    assert.doesNotMatch(validate + publish, /azurebench-export\.yml|storageServiceConnection/);
    assert.match(validate, /input: pipelineArtifact\n\s+artifactName: azure-sdk-split\n\s+targetPath: \$\(azureSdkSplitDir\)\n/);
    assert.match(validate, /- checkout: azure_sdk\n/);
    assert.match(validate, /npm --prefix scripts run azurebench:combine -- benchmarks\/azurebench\/sources\.json /);
    assert.match(validate, /1ES\.PublishPipelineArtifact@1[\s\S]*artifactName: azurebench-release\n\s+targetPath: \$\(releaseDir\)\n/);
    assert.doesNotMatch(publish, /azure_sdk|azurebench:combine/);
    assert.equal([...yaml.matchAll(/npm ci --prefix scripts/g)].length, 2);
    assert.match(publish, /input: pipelineArtifact\n\s+artifactName: azurebench-release\n\s+targetPath: \$\(releaseDir\)\n/);
    assert.deepEqual([...yaml.matchAll(/VERSION: (\S+)/g)].map((m) => m[1]), ["auto", "auto"]);
    assert.deepEqual([...yaml.matchAll(/arguments: (\w+)/g)].map((m) => m[1]), ["validate", "publish"]);
    assert.deepEqual([...yaml.matchAll(/METADATA: (\S+)/g)].map((m) => m[1]), ["$(releaseDir)/registry.json", "$(releaseDir)/registry.json"]);
    assert.ok(!existsSync(path.join(ROOT, "pipelines/azurebench/combine-sources.yml")));
  });

  test("validate only validates; publish validates then publishes", () => {
    const DATASET = selfDataset();
    let { result, calls } = runScript("release.sh", ["validate"], releaseEnv({ DATASET }));
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].slice(0, 4), ["registry", "add", "benchmark", "azurebench@1.0.0"]);
    assert.ok(calls[0].includes("--validate-only") && calls[0].includes("--private"));
    assert.ok(!calls[0].includes("--management-mode"));

    ({ result, calls } = runScript("release.sh", ["publish"], releaseEnv({ DATASET })));
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(calls.length, 2);
    assert.ok(calls[0].includes("--validate-only"));
    assert.deepEqual(calls[1], calls[0].filter((a) => a !== "--validate-only"));
    assert.ok(!calls[1].includes("--management-mode"));

    ({ result, calls } = runScript("release.sh", ["validate"], releaseEnv({ DATASET, VERSION: "auto", BUILD_BUILDID: "4242" })));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(calls[0][3], "azurebench@1.0.4242");

    ({ result, calls } = runScript("release.sh", ["upload"], releaseEnv({ DATASET })));
    assert.equal(result.status, 2);
    assert.equal(calls.length, 0);
  }, 15_000);

  test("unpushed pin stops validate before msbench; publish needs only a full SHA", () => {
    const DATASET = selfDataset("0".repeat(40));
    let { result, calls } = runScript("release.sh", ["validate"], releaseEnv({ DATASET }));
    assert.equal(result.status, 1);
    assert.match(result.stdout, /is not pushed/);
    assert.equal(calls.length, 0);
    ({ result } = runScript("release.sh", ["publish"], releaseEnv({ DATASET })));
    assert.equal(result.status, 0, result.stdout + result.stderr);

    ({ result, calls } = runScript("release.sh", ["publish"], releaseEnv({ DATASET: selfDataset("main") })));
    assert.equal(result.status, 1);
    assert.match(result.stdout, /full commit SHA/);
    assert.equal(calls.length, 0);
  });
});

describe("combine", () => {
  const REPO = "https://github.com/Azure/azure-sdk-pr";

  function makeSource(taskToml = true, row: Record<string, unknown> = {}): { folder: string; commit: string } {
    const folder = temp();
    const source = path.join(folder, "azure-sdk-pr");
    const task = path.join(source, "evals/storage");
    mkdirSync(task, { recursive: true });
    if (taskToml) write(path.join(task, "task.toml"), "version = '1.0'\n");
    const base = { instance_id: "storage", image_tag: "img:1", task_style: "harbor-native", task_repo: REPO, task_repo_type: "github", task_path: "evals/storage" };
    write(path.join(source, "dataset.jsonl"), JSON.stringify({ ...base, ...row }) + "\n");
    execFileSync("git", ["init", "-q", source]);
    git(source, "add", ".");
    git(source, "commit", "-qm", "tasks");
    return { folder, commit: git(source, "rev-parse", "HEAD") };
  }

  function combine(folder: string, override: Record<string, string> = {}): { result: Result; output: string } {
    const external = { split: "azure-sdk", repository: REPO, branch: "main", checkout: "azure-sdk-pr", dataset: "dataset.jsonl", ...override };
    const config = { benchmark: "azurebench", sources: [
      { split: "azure-skills", repository: SELF, dataset: "benchmarks/azurebench/dataset.jsonl" }, external] };
    write(path.join(folder, "sources.json"), JSON.stringify(config));
    const output = path.join(folder, "out");
    const result = helper("combine.ts", [path.relative(ROOT, path.join(folder, "sources.json")), path.relative(ROOT, folder), path.relative(ROOT, output)]);
    return { result, output };
  }

  const release = (output: string) => runScript("release.sh", ["validate"], {
    BENCHMARK: "azurebench", VERSION: "1.1.0", METADATA: "benchmarks/azurebench/registry.json",
    DATASET: posix(path.join(output, "dataset.jsonl")), SPLITS_DIR: posix(path.join(output, "splits")),
    SOURCES_LOCK: posix(path.join(output, "sources.lock.json")),
    PRIVATE: "True", BACKEND: "ces-dev1", SOURCE_REPOSITORY: SELF, SOURCE_COMMIT: SHA,
  });

  test("pins every source to its checked-out commit and publishes one split per source", () => {
    const { folder, commit } = makeSource();
    const { result, output } = combine(folder);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const head = git(ROOT, "rev-parse", "HEAD");
    const lock = JSON.parse(read(path.join(output, "sources.lock.json")));
    assert.deepEqual(lock.sources.map((s: { branch: string | null; commit: string }) => [s.branch, s.commit]), [[null, head], ["main", commit]]);
    const rows = read(path.join(output, "dataset.jsonl")).trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(rows.map((r) => r.instance_id), ["function_deployment_skill", "storage"]);
    assert.deepEqual(rows.map((r) => [r.benchmark, r.task_repo, r.task_repo_type, r.task_repo_commit]), [
      ["azurebench", SELF, "github", head], ["azurebench", REPO, "github", commit]]);
    assert.equal(read(path.join(output, "splits/azure-sdk.txt")), "storage\n");

    const { result: released, calls } = release(output);
    const pushed = git(ROOT, "branch", "-r", "--contains", head) !== "";
    if (!pushed) {
      // HEAD is a local commit: validation must stop before msbench-cli.
      assert.equal(released.status, 1);
      assert.match(released.stdout, /is not pushed/);
      return;
    }
    assert.equal(released.status, 0, released.stdout + released.stderr);
    const splits = calls[0].filter((_, i) => calls[0][i - 1] === "--split");
    assert.deepEqual(splits.map((s) => s.split("=")[0]), ["azure-sdk", "azure-skills"]);
    assert.ok(splits.every((s) => s.includes("=@")));
  });

  test("missing external task stops before msbench", () => {
    const { folder } = makeSource(false);
    const { result, output } = combine(folder);
    assert.equal(result.status, 0, result.stdout);
    const { result: released, calls } = release(output);
    assert.equal(released.status, 1);
    assert.match(released.stdout, /task\.toml not found/);
    assert.equal(calls.length, 0);
  });

  test("rejects invalid or duplicate sources and mismatched rows", () => {
    const { folder } = makeSource();
    for (const [override, message] of [
      [{ branch: "" }, "branch is required"],
      [{ checkout: "missing" }, "is not a git checkout"],
      [{ dataset: "../dataset.jsonl" }, "relative path"],
      [{ split: "azure-skills" }, "split names must be unique"],
      [{ repository: "https://github.com/Azure/other" }, "needs task_repo https://github.com/Azure/other"],
    ] as [Record<string, string>, string][]) {
      const { result, output } = combine(folder, override);
      assert.equal(result.status, 1, JSON.stringify(override));
      assert.ok(result.stdout.includes(message), result.stdout);
      assert.ok(!existsSync(path.join(output, "dataset.jsonl")));
    }
    for (const [row, message] of [
      [{ task_repo_commit: "0".repeat(40) }, "expected source commit"],
      [{ instance_id: "function_deployment_skill" }, "is in both azure-skills and azure-sdk"],
      [{ task_repo_type: "git" }, "needs task_repo_type github"],
    ] as [Record<string, string>, string][]) {
      const { result } = combine(makeSource(true, row).folder);
      assert.equal(result.status, 1);
      assert.ok(result.stdout.includes(message), result.stdout);
    }
  }, 15_000);

  test("release always combines the checked-in sources", () => {
    const config = JSON.parse(read(path.join(ROOT, "benchmarks/azurebench/sources.json")));
    assert.deepEqual(config.sources.map((s: { split: string }) => s.split), ["azure-skills", "azure-sdk"]);
    assert.equal(config.sources[0].repository, SELF);
    const sdk = config.sources[1];
    assert.equal(sdk.dataset, "sdk-agentic-evaluations/Evaluations/azurebench/output/dataset.jsonl");
    assert.equal(sdk.task_storage, "https://azsdkprharbortasks.blob.core.windows.net/azurebench");
    const yaml = pipeline("azurebench-release.yml");
    const resource = yaml.match(/- repository: azure_sdk\n((?:\s{6}\w+:.*\n)+)/)?.[1] ?? "";
    assert.match(resource, /endpoint: Azure\n/);
    assert.match(resource, new RegExp(`ref: refs/heads/${sdk.branch}\n`));
    assert.match(yaml, new RegExp(`- checkout: azure_sdk\\n\\s+path: sources/${sdk.checkout}\\n`));
    // The export stage writes the dataset; Validate places it where combine reads it.
    const exported = yaml.match(/- template: eng\/pipelines\/templates\/steps\/azurebench-export\.yml@azure_sdk\n\s+parameters:\n((?:\s+\w+: .*\n)+)/)?.[1] ?? "";
    assert.match(exported, new RegExp(`repoRoot: \\$\\(Agent\\.BuildDirectory\\)/sources/${sdk.checkout}\\n`));
    assert.match(exported, /outputDirectory: \$\(azureSdkSplitDir\)\n/);
    assert.match(exported, /storageServiceConnection: \$\{\{ variables\.storageServiceConnection \}\}\n/);
    assert.match(yaml, /- name: storageServiceConnection\n\s+value: azurebench_storage_sc\n/);
    assert.ok(yaml.includes(`cp "$(azureSdkSplitDir)/dataset.jsonl" "$output/dataset.jsonl"`));
    assert.ok(yaml.includes(`output="$(Agent.BuildDirectory)/sources/${sdk.checkout}/${path.posix.dirname(sdk.dataset)}"`));
    assert.ok(yaml.indexOf("Place exported azure-sdk dataset") < yaml.indexOf("azurebench:combine"));
    const row = JSON.parse(read(path.join(ROOT, "benchmarks/azurebench/dataset.jsonl")).split("\n")[0]);
    assert.equal(row.task_repo_commit, undefined);
  });

  test("azureblob sources keep their content-addressed ZIP rows unpinned", () => {
    const STORAGE = "https://azsdkprharbortasks.blob.core.windows.net/azurebench";
    const blob = {
      task_repo: STORAGE, task_repo_type: "azureblob", task_path: `tasks/storage/${"a".repeat(64)}.zip`,
      task_repo_client_id: "9e0c741d-5c6b-4cbf-9960-613e4ccb383b", task_repo_tenant_id: "72f988bf-86f1-41af-91ab-2d7cd011db47",
      task_repo_auth_type: "SERVICE_PRINCIPAL",
    };
    const { folder, commit } = makeSource(false, blob);
    const { result, output } = combine(folder, { task_storage: STORAGE });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const rows = read(path.join(output, "dataset.jsonl")).trim().split("\n").map((l) => JSON.parse(l));
    const storage = rows.find((r) => r.instance_id === "storage");
    assert.deepEqual(storage, { instance_id: "storage", image_tag: "img:1", task_style: "harbor-native", ...blob, benchmark: "azurebench" });
    const lock = JSON.parse(read(path.join(output, "sources.lock.json")));
    assert.deepEqual([lock.sources[1].commit, lock.sources[1].task_storage], [commit, STORAGE]);
    assert.equal(lock.sources[0].task_storage, null);

    const only = path.join(folder, "blob.jsonl");
    write(only, JSON.stringify(storage) + "\n");
    const checkArgs = (file: string) => ["azurebench", "benchmarks/azurebench/registry.json", path.relative(ROOT, file)];
    let checked = helper("check-release.ts", checkArgs(only));
    assert.equal(checked.status, 0, checked.stdout + checked.stderr);
    write(only, JSON.stringify({ ...storage, task_repo_commit: commit, task_path: "tasks/storage" }) + "\n");
    checked = helper("check-release.ts", checkArgs(only));
    assert.equal(checked.status, 1);
    assert.match(checked.stdout, /must not set task_repo_commit/);
    assert.match(checked.stdout, /must name a \.zip/);

    assert.match(combine(folder, { task_storage: `${STORAGE}/` }).result.stdout, /task_storage must be/);
    for (const [row, message] of [
      [{ task_repo: "https://other.blob.core.windows.net/azurebench" }, `needs task_repo ${STORAGE}`],
      [{ task_repo_type: "github" }, "needs task_repo_type azureblob"],
      [{ task_path: "tasks/storage" }, "task_path ending in .zip"],
      [{ task_repo_commit: commit }, "must not set task_repo_commit"],
      [{ task_repo_client_id: "" }, "needs task_repo_client_id"],
    ] as [Record<string, string>, string][]) {
      const { result: rejected, output: none } = combine(makeSource(false, { ...blob, ...row }).folder, { task_storage: STORAGE });
      assert.equal(rejected.status, 1, JSON.stringify(row));
      assert.ok(rejected.stdout.includes(message), rejected.stdout);
      assert.ok(!existsSync(path.join(none, "dataset.jsonl")));
    }
  }, 20_000);

  test("every checked-out repository is declared for 1ES SDL", () => {
    const yaml = pipeline("azurebench-release.yml");
    const resources = yaml.slice(yaml.indexOf("\nresources:"), yaml.indexOf("\nextends:"));
    const checkedOut = [...resources.matchAll(/- repository: (\w+)/g)].map((m) => m[1]).filter((r) => r !== "1ESPipelineTemplates");
    const scan = yaml.slice(yaml.indexOf("sourceRepositoriesToScan:"), yaml.indexOf("psscriptanalyzer:"));
    assert.deepEqual([...scan.matchAll(/- repository: (\w+)/g)].map((m) => m[1]).sort(), checkedOut.sort());
  });
});

describe("runner", () => {
  // agent/runner.sh with stub agent files and a stub az.
  function runRunner(env: Env = {}): { seen: string; az?: string } {
    const folder = temp();
    const agent = path.join(folder, "agent");
    cpSync(path.join(ROOT, "pipelines/azurebench/agent"), agent, { recursive: true });
    write(path.join(agent, "activate-copilot.sh"), "");
    write(path.join(agent, "runner-base.sh"),
      'printf "%s|%s|%s|%s\\n" "$COPILOT_API_URL" "$GITHUB_COPILOT_INTEGRATION_ID" "${GITHUB_COPILOT_API_TOKEN:-}" "$COPILOT_AGENT_MODEL" > "$CAPTURE"\n');
    write(path.join(agent, "model.env"), "export COPILOT_AGENT_MODEL='m'\n");
    const { env: base } = withBin({ az: '#!/usr/bin/env bash\necho "$*" > "$AZ_ARGS"\necho proxy-token\n' });
    const capture = path.join(folder, "env.txt");
    const azArgs = path.join(folder, "az.txt");
    const clean: Env = Object.fromEntries(Object.keys(process.env)
      .filter((k) => /^(COPILOT_|GITHUB_COPILOT_|CAPI_)/.test(k)).map((k) => [k, undefined]));
    const r = spawnSync("bash", [posix(path.join(agent, "runner.sh"))], {
      env: { ...process.env, ...clean, PATH: base.PATH, AGENT_DIR: posix(agent), CAPTURE: posix(capture), AZ_ARGS: posix(azArgs), ...env } as NodeJS.ProcessEnv,
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    return { seen: read(capture).trim(), az: existsSync(azArgs) ? read(azArgs).trim() : undefined };
  }

  test("without our key uses CES proxy autodev-test", () => {
    const { seen, az } = runRunner();
    assert.equal(seen, "https://ces-dev1.azurewebsites.net/api/copilot|autodev-test|proxy-token|m");
    assert.ok(az?.includes("api://17b0ad65-ed36-4194-bb27-059c567bc41f/.default"));
  });

  test("with our key calls CAPI directly", () => {
    const { seen, az } = runRunner({ CAPI_HMAC_KEY: "test-key", GITHUB_COPILOT_INTEGRATION_ID: "test-id" });
    assert.equal(seen, "|test-id||m");
    assert.equal(az, undefined);
  });
});
