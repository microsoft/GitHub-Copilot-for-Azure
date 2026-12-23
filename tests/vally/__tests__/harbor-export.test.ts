import { execFileSync } from "node:child_process";
import { copyFileSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import * as path from "node:path";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { buildEarlyTerminateHookFiles, harborExport, harborExportAll } from "../harbor-export.ts";

const { readDirectory } = vi.hoisted(() => ({ readDirectory: vi.fn() }));

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));
vi.mock("node:fs", () => ({
  copyFileSync: vi.fn(),
  mkdirSync: vi.fn(),
  existsSync: vi.fn(() => false),
  lstatSync: vi.fn(),
  rmSync: vi.fn(),
  readdirSync: readDirectory,
  readFileSync: vi.fn(),
  statSync: vi.fn(),
  writeFileSync: vi.fn(),
}));

const root = fileURLToPath(new URL("../../../", import.meta.url));
const evalPath = path.join(root, "evals/azure-skills/azure-kusto/eval.yaml");
const taskDir = path.join(root, "harbor/azure-kusto/query-logs");
const require = createRequire(import.meta.url);
const vallyEntry = path.join(
  path.dirname(require.resolve("@microsoft/vally-cli/package.json")),
  "dist",
  "index.js",
);
const exporterEntry = require.resolve("@microsoft/vally-exporter-harbor");
const dockerfilePath = path.join(taskDir, "environment", "Dockerfile");
const untaggedSuite = "stimuli:\n  - name: Query Logs\n";
const dockerfile = 'FROM ubuntu:24.04\nUSER root\nWORKDIR /app\nCOPY ["fixture/", "/app/fixture/"]\n';

describe("harborExport", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(statSync).mockReturnValue({
      isFile: () => true,
      isDirectory: () => true,
    } as ReturnType<typeof statSync>);
    readDirectory.mockReturnValue([
      { name: "query-logs", isDirectory: () => true },
    ]);
    vi.mocked(readFileSync).mockImplementation(file => file === evalPath ? untaggedSuite : dockerfile);
  });

  test("exports tasks and patches the Dockerfile without building an image", () => {
    harborExport(evalPath);

    expect(execFileSync).toHaveBeenCalledExactlyOnceWith(process.execPath, [
      vallyEntry, "export",
      "--eval-spec", evalPath,
      "--exporter", exporterEntry,
      "--grader-plugin", path.join(root, "tests", "vally", "vally-graders.ts"),
      "--output-dir", path.join(root, "harbor/azure-kusto"),
      "--", "baseImage=ubuntu:24.04",
    ], expect.objectContaining({ cwd: path.join(root, "tests") }));
    expect(writeFileSync).toHaveBeenCalledExactlyOnceWith(dockerfilePath, [
      "FROM ubuntu:24.04",
      "USER root",
      "ENV npm_config_registry=https://packagefeedproxy.microsoft.io/npm/",
      "ENV USE_COPILOT_CLI_VERSION=1.0.112",
      "RUN command apt-get update && apt-get install -y --no-install-recommends build-essential python3 libicu74",
      "WORKDIR /app",
      'COPY ["fixture/", "/app/fixture/"]',
      "",
    ].join("\n"));
    expect(copyFileSync).not.toHaveBeenCalled();
  });

  test("adds early-terminate hooks for hook-enforceable conditions and copies them into the image", () => {
    const conditions = [
      { type: "skill-call", skill: "azure-kusto" },
      { type: "tool-call-count", count: 3 },
      { type: "assistant-message-match", contentPattern: "done" },
    ];
    vi.mocked(readFileSync).mockImplementation(file => file === evalPath ? [
      "stimuli:",
      "  - name: Query Logs",
      "    tags:",
      `      earlyTerminate: '${JSON.stringify(conditions)}'`,
      "",
    ].join("\n") : "FROM ubuntu:24.04\nUSER root\nWORKDIR /app\nENTRYPOINT []\n");

    harborExport(evalPath);

    const hooksDir = path.join(taskDir, "environment", "vally-hooks");
    const written = new Map(vi.mocked(writeFileSync).mock.calls.map(([file, content]) => [file, String(content)]));
    expect(written.get(dockerfilePath)?.endsWith('ENTRYPOINT []\nCOPY ["vally-hooks/", "/opt/vally/hooks/"]\n')).toBe(true);
    expect(copyFileSync).toHaveBeenCalledExactlyOnceWith(
      path.join(root, "tests", "vally", "harbor-hooks", "early-terminate.mjs"),
      path.join(hooksDir, "scripts", "early-terminate.mjs"),
    );
    expect(JSON.parse(written.get(path.join(hooksDir, "early-terminate", "conditions.json"))!)).toEqual({
      stimulus: "Query Logs",
      conditions: conditions.slice(0, 2),
      unsupported: conditions.slice(2),
    });
    const script = "node /opt/vally/hooks/scripts/early-terminate.mjs";
    expect(JSON.parse(written.get(path.join(hooksDir, "copilot-hooks.json"))!).hooks.PreToolUse[0].bash)
      .toBe(`${script} --harness copilot --event pre`);
    const claudeHooks = JSON.parse(written.get(path.join(hooksDir, "claude-hooks.json"))!).hooks;
    expect(Object.keys(claudeHooks)).toEqual(["PreToolUse", "PostToolUse"]);
    expect(claudeHooks.PostToolUse[0].hooks[0].command).toBe(`${script} --harness claude --event post`);
  });

  test("registers PreToolUse for post-only conditions so later tool calls are denied after a match", () => {
    const files = buildEarlyTerminateHookFiles("Query Logs", [{ type: "skill-call", skill: "azure-kusto" }])!;

    expect(Object.keys(JSON.parse(files["copilot-hooks.json"]).hooks)).toEqual(["PreToolUse", "PostToolUse"]);
    expect(Object.keys(JSON.parse(files["claude-hooks.json"]).hooks)).toEqual(["PreToolUse", "PostToolUse"]);
  });

  test("does not add hooks when only non-hook conditions are configured", () => {
    vi.mocked(readFileSync).mockImplementation(file => file === evalPath ? [
      "stimuli:",
      "  - name: Query Logs",
      "    tags:",
      `      earlyTerminate: '${JSON.stringify([{ type: "assistant-message-match", contentPattern: "done" }])}'`,
      "",
    ].join("\n") : dockerfile);

    harborExport(evalPath);

    expect(writeFileSync).toHaveBeenCalledExactlyOnceWith(dockerfilePath, expect.not.stringContaining("vally-hooks"));
    expect(copyFileSync).not.toHaveBeenCalled();
  });

  test("rejects an earlyTerminate tag that is not a JSON array before export", () => {
    vi.mocked(readFileSync).mockImplementation(file => file === evalPath
      ? "stimuli:\n  - name: Query Logs\n    tags:\n      earlyTerminate: '{}'\n" : dockerfile);

    expect(() => harborExport(evalPath)).toThrow(`${evalPath}: stimulus "Query Logs": tags.earlyTerminate must be a JSON-encoded array`);
    expect(execFileSync).not.toHaveBeenCalled();
  });

  test("installs suite dependencies only for stimuli that inherit or request them", () => {
    readDirectory.mockReturnValue(["query-logs", "no-tools", "explicit-azd"]
      .map(name => ({ name, isDirectory: () => true })));
    vi.mocked(readFileSync).mockImplementation(file => file === evalPath ? `
tags:
  harborDependencies: '["azd"]'
stimuli:
  - name: Query Logs
  - name: No Tools
    tags:
      harborDependencies: '[]'
  - name: Explicit azd
    tags:
      harborDependencies: '["azd", "azd"]'
` : dockerfile);

    harborExport(evalPath);

    const outputs = new Map(vi.mocked(writeFileSync).mock.calls.map(([file, contents]) => [
      path.basename(path.dirname(path.dirname(String(file)))),
      String(contents),
    ]));
    for (const name of ["query-logs", "explicit-azd"]) {
      expect(outputs.get(name)).toMatch(/USER root[\s\S]+# Harbor dependency: azd[\s\S]+azd version[\s\S]+WORKDIR \/app/);
      expect(outputs.get(name)?.match(/# Harbor dependency: azd/g)).toHaveLength(1);
    }
    expect(outputs.get("no-tools")).not.toContain("# Harbor dependency: azd");
  });

  test.each([
    ["'[\"missing\"]'", 'unknown Harbor dependency "missing"'],
    ["'[\"azd\"'", "tags.harborDependencies must be a JSON-encoded array"],
    ["[azd]", "tags.harborDependencies must be a JSON-encoded array"],
  ])("rejects invalid stimulus dependency tag %s before export", (value, message) => {
    vi.mocked(readFileSync).mockImplementation(file => file === evalPath ? `
stimuli:
  - name: Query Logs
    tags:
      harborDependencies: ${value}
` : dockerfile);

    expect(() => harborExport(evalPath)).toThrow(`${evalPath}: stimulus "Query Logs": ${message}`);
    expect(execFileSync).not.toHaveBeenCalled();
    expect(writeFileSync).not.toHaveBeenCalled();
  });

  test("does not rewrite a Dockerfile that has no USER root instruction", () => {
    vi.mocked(readFileSync).mockImplementation(file => file === evalPath
      ? untaggedSuite : "FROM ubuntu:24.04\nUSER app\n");

    expect(() => harborExport(evalPath)).toThrow(`Missing USER root in ${dockerfilePath}`);
    expect(writeFileSync).not.toHaveBeenCalled();
  });

  test("does not patch task files when Vally export fails", () => {
    vi.mocked(execFileSync).mockImplementationOnce(() => { throw new Error("Vally export failed"); });

    expect(() => harborExport(evalPath)).toThrow("Vally export failed");
    expect(writeFileSync).not.toHaveBeenCalled();
  });

  test("rejects relative eval paths before executing commands", () => {
    expect(() => harborExport("../evals/eval.yaml")).toThrow("absolute path");
    expect(execFileSync).not.toHaveBeenCalled();
  });
});

describe("harborExportAll", () => {
  const evalsDir = path.join(root, "evals");
  const skillDir = path.dirname(evalPath);
  const pluginDir = path.dirname(skillDir);
  const batchDir = path.join(root, "harbor", "_batch");

  beforeEach(() => {
    vi.resetAllMocks();
    const directory = (name: string) => ({ name, isDirectory: () => true, isFile: () => false });
    const file = (name: string) => ({ name, isDirectory: () => false, isFile: () => true });
    const directories = new Map([
      [evalsDir, [directory("azure-skills"), directory("fixture"), file("standalone.yaml")]],
      [pluginDir, [directory("azure-kusto")]],
      [skillDir, [
        file("fallback.eval.yaml"), directory("fixture"), file("eval.yaml"),
        file("ignored.yml"), directory("fixture-extra"),
      ]],
      [path.join(skillDir, "fixture-extra"), [file("nested.yaml")]],
    ]);
    readDirectory.mockImplementation((dir: string) => {
      if (dir.startsWith(batchDir + path.sep)) {
        return [directory("query-logs")];
      }
      const entries = directories.get(dir);
      if (!entries) {
        throw new Error(`Unexpected directory read: ${dir}`);
      }
      return entries;
    });
    vi.mocked(readFileSync).mockImplementation(file => String(file).endsWith(".yaml")
      ? untaggedSuite : "FROM ubuntu:24.04\nUSER root\n");
  });

  test("recursively exports only non-fixture YAML files to distinct batch directories", () => {
    harborExportAll();

    const expectedEvals = [
      evalPath,
      path.join(skillDir, "fallback.eval.yaml"),
      path.join(skillDir, "fixture-extra", "nested.yaml"),
      path.join(evalsDir, "standalone.yaml"),
    ];
    expect(vi.mocked(execFileSync).mock.calls.map(([, args]) => args)).toEqual(
      expectedEvals.map(input => [
        vallyEntry, "export",
        "--eval-spec", input,
        "--exporter", exporterEntry,
        "--grader-plugin", path.join(root, "tests", "vally", "vally-graders.ts"),
        "--output-dir", path.join(batchDir, path.relative(evalsDir, input)),
        "--", "baseImage=ubuntu:24.04",
      ]),
    );
    expect(writeFileSync).toHaveBeenCalledTimes(expectedEvals.length);
    expect(rmSync).toHaveBeenCalledExactlyOnceWith(batchDir, { recursive: true, force: true });
    expect(vi.mocked(rmSync).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(execFileSync).mock.invocationCallOrder[0]);
  });

  test("attempts remaining evals when one export fails and reports the failed path", () => {
    vi.mocked(execFileSync).mockImplementationOnce(() => { throw new Error("Export failed"); });

    expect(() => harborExportAll()).toThrow(`${path.relative(evalsDir, evalPath)}: Export failed`);
    expect(execFileSync).toHaveBeenCalledTimes(4);
    expect(rmSync).toHaveBeenCalledExactlyOnceWith(batchDir, { recursive: true, force: true });
  });
});
