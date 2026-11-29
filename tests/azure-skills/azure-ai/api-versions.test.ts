import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

type Finding = { file: string; line: number; rule: string; status: string; matched: string; date?: string };
type Report = { status: string; counts: Record<string, number>; scan: Record<string, unknown>; findings: Finding[]; verify?: string };

const script = process.env.API_VERSION_SCANNER_PATH ?? fileURLToPath(new URL(
  "../../../output/azure-skills/skills/azure-ai/scripts/scan-ai-api-versions.mjs", import.meta.url,
));
const { scanPath, scanText } = (await import(pathToFileURL(script).href)) as {
  scanPath: (path: string, opts?: Record<string, unknown>) => Report;
  scanText: (text: string) => Array<{ line: number; rule: { id: string }; version: string }>;
};
const SECRET = "SYNTHETIC_KEY_DO_NOT_REPEAT";
const isWindows = process.platform === "win32";

async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "api-version-scan-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("rules", () => {
  const cases: Array<[string, string | undefined]> = [
    ["https://x.cognitiveservices.azure.com/documentintelligence/documentModels/prebuilt-read:analyze?api-version=2024-02-29-preview", "di-preview-2024"],
    ["https://x.cognitiveservices.azure.com/documentintelligence/documentModels/prebuilt-read:analyze?api-version=2024-11-30", undefined],
    ["https://x.cognitiveservices.azure.com/formrecognizer/v2.1/layout/analyze", "di-v2.1"],
    ["https://x.services.ai.azure.com/contentunderstanding/analyzers?api-version=2025-05-01-preview", "cu-preview"],
    ["https://x.services.ai.azure.com/contentunderstanding/analyzers?api-version=2025-11-01", undefined],
    ["https://x.cognitiveservices.azure.com/speechtotext/v3.0/transcriptions", "stt-retired"],
    ["https://x.cognitiveservices.azure.com/speechtotext/v3.1/transcriptions", "stt-versioned-path"],
    ["https://x.cognitiveservices.azure.com/speechtotext/transcriptions:submit?api-version=2025-10-15", undefined],
    ["https://x.cognitiveservices.azure.com/vision/v3.1/analyze?visualFeatures=Tags", "cv-legacy"],
    ["const base = \"https://x.cognitiveservices.azure.com/vision/v3.1\";", "cv-legacy"],
    ["https://x.cognitiveservices.azure.com/speechtotext/v3.0", "stt-retired"],
    ["https://x.cognitiveservices.azure.com/speechtotext/v3.1-preview/x", undefined],
    ["https://x.cognitiveservices.azure.com/vision/v2.1/ocr", "cv-v2.1"],
    ["https://x.cognitiveservices.azure.com/vision/v3.2/analyze?visualFeatures=Tags", "cv-v3.2-analyze"],
    ["https://x.cognitiveservices.azure.com/computervision/imageanalysis:analyze?api-version=2023-04-01-preview&features=tags", "cv-ia4-preview"],
    ["https://x.cognitiveservices.azure.com/computervision/imageanalysis:analyze?api-version=v4.0-preview.1&features=tags", "cv-ia4-preview"],
    ["https://x.cognitiveservices.azure.com/computervision/v4.0-preview.1/imageanalysis:analyze?features=tags", "cv-ia4-preview"],
    ["https://x.cognitiveservices.azure.com/computervision/imageanalysis:analyze?api-version=2024-02-01&features=tags", "cv-ia4-ga"],
    ["https://x.cognitiveservices.azure.com/language/:analyze-text?api-version=2022-10-01-preview", "language-analyze-text-preview"],
    ["https://x.cognitiveservices.azure.com/language/:analyze-conversations?api-version=2022-10-01-preview", undefined],
    ["https://x.cognitiveservices.azure.com/text/analytics/v2.1/sentiment", "text-analytics-v2"],
    ["https://westus.api.cognitive.microsoft.com/luis/prediction/v3.0/apps/a/slots/production/predict", "luis"],
    ["https://x.azurewebsites.net/qnamaker/knowledgebases/k/generateAnswer", "qnamaker"],
    ["https://api.microsofttranslator.com/V2/Http.svc/Translate?text=hi", "translator-v2"],
    ["https://api.cognitive.microsofttranslator.com/translate?api-version=2025-10-01-preview", "translator-2025-10-01-preview"],
    ["https://x.cognitiveservices.azure.com/translator/text/translate?api-version=2026-06-06", undefined],
    ["https://api.cognitive.microsofttranslator.com/translate?api-version=3.0&to=de", undefined],
    ["https://x.cognitiveservices.azure.com/face/v1.2/detect?returnFaceAttributes=glasses,emotion", "face-retired-attributes"],
    ["https://x.cognitiveservices.azure.com/face/v1.2/detect?returnFaceAttributes=glasses,mask", undefined],
  ];
  for (const [line, rule] of cases) {
    it(`${rule ?? "no rule"}: ${line.slice(0, 90)}`, () => {
      const hits = scanText(line).map((h) => h.rule.id);
      if (rule) expect(hits).toContain(rule);
      else expect(hits).toEqual([]);
    });
  }
});

describe("scanPath", () => {
  it("reports paths and line numbers only, skips dependency folders and counts statuses", async () => {
    await withTempDir(async (dir) => {
      await mkdir(join(dir, "src"), { recursive: true });
      await mkdir(join(dir, "node_modules", "pkg"), { recursive: true });
      await writeFile(join(dir, "src", "app.py"), [
        `DI_URL = "https://x.cognitiveservices.azure.com/documentintelligence/documentModels/prebuilt-read:analyze?api-version=2024-02-29-preview"  # key=${SECRET}`,
        "STT = \"https://x.cognitiveservices.azure.com/speechtotext/v3.0/transcriptions\"",
        "OK = \"https://x.cognitiveservices.azure.com/documentintelligence/documentModels/prebuilt-read:analyze?api-version=2024-11-30\"",
      ].join("\n"));
      await writeFile(join(dir, "node_modules", "pkg", "a.js"), "const u = \"/vision/v3.1/analyze\";");
      await writeFile(join(dir, "image.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const r = scanPath(dir);
      expect(r.status).toBe("retired_versions_found");
      expect(r.findings.map((f) => `${f.file}:${f.line}:${f.rule}`)).toEqual([
        "src/app.py:1:di-preview-2024",
        "src/app.py:2:stt-retired",
      ]);
      expect(r.counts).toEqual({ retired: 2 });
      const stt = r.findings.find((f) => f.rule === "stt-retired") as Finding & { summary: string };
      expect(stt.summary).toContain("per Learn");
      expect(stt.summary).toContain("before blaming retirement");
      expect(JSON.stringify(r)).not.toContain(SECRET);
      expect(r.scan.skippedDirs).toBeGreaterThanOrEqual(1);
    });
  });

  it("returns no findings for current versions and exits 1 for a missing path", async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, "ok.ts"), "const u = \"https://x.cognitiveservices.azure.com/documentintelligence/documentModels/prebuilt-read:analyze?api-version=2024-11-30\";");
      expect(scanPath(dir).status).toBe("no_known_retired_versions");
      expect(scanPath(dir).verify).toContain("original rule and version");
      const psStyle = spawnSync(process.execPath, [script, "-Path", dir], { encoding: "utf8" });
      expect(psStyle.status).toBe(0);
      expect(JSON.parse(psStyle.stdout).status).toBe("no_known_retired_versions");
      const missing = spawnSync(process.execPath, [script, "--path", join(dir, "nope")], { encoding: "utf8" });
      expect(missing.status).toBe(1);
      expect(JSON.parse(missing.stderr).error).toBe("PATH_NOT_FOUND");
      const usage = spawnSync(process.execPath, [script], { encoding: "utf8" });
      expect(usage.status).toBe(2);
      const missingFlagVal = spawnSync(process.execPath, [script, "-Path", "-MaxFiles", "10"], { encoding: "utf8" });
      expect(missingFlagVal.status).toBe(2);
      const dashDir = join(dir, "-dashFolder");
      await mkdir(dashDir, { recursive: true });
      await writeFile(join(dashDir, "ok.ts"), "const x = 1;");
      const dashRun = spawnSync(process.execPath, [script, "-Path", dashDir], { encoding: "utf8" });
      expect(dashRun.status).toBe(0);
    });
  });

  it("scans source-like folders and reports what it skipped", async () => {
    await withTempDir(async (dir) => {
      const old = 'const api = "https://x.cognitiveservices.azure.com/vision/v3.1/analyze";';
      for (const sub of ["packages/vision/src", "bin/tools", "env/config", "output/gen"]) {
        await mkdir(join(dir, sub), { recursive: true });
        await writeFile(join(dir, sub, "a.js"), old);
      }
      await mkdir(join(dir, "dist"), { recursive: true });
      await mkdir(join(dir, "src"), { recursive: true });
      await writeFile(join(dir, "dist", "bundle.js"), old);
      await writeFile(join(dir, "src", "Page.vue"), old);
      await writeFile(join(dir, "blob.bin"), "x");
      const r = scanPath(dir);
      expect(r.findings.map((f) => f.file).sort()).toEqual([
        "bin/tools/a.js", "env/config/a.js", "output/gen/a.js", "packages/vision/src/a.js", "src/Page.vue",
      ]);
      expect(r.scan).toMatchObject({ skippedDirectories: ["dist"], skippedExtensions: { ".bin": 1 } });
      expect(r.verify).toContain("skippedDirectories");
    });
  });

  it("keeps a partial scan distinct from a clean one, and retains confirmed findings", async () => {
    await withTempDir(async (dir) => {
      const old = 'const api = "/vision/v3.1/analyze";';
      await writeFile(join(dir, "a.js"), "const current = 1;");
      await writeFile(join(dir, "z.js"), `${" ".repeat(20001)}${old}\n${old}`);
      const capped = scanPath(dir, { maxFiles: 1 });
      expect(capped).toMatchObject({ status: "incomplete_scan", scan: { incompleteReasons: ["file_limit"] }, findings: [] });
      const partial = scanPath(dir);
      expect(partial).toMatchObject({ status: "incomplete_scan", scan: { skippedLongLines: 1, incompleteReasons: ["line_length_limit"] } });
      expect(partial.findings).toMatchObject([{ file: "z.js", line: 2, rule: "cv-legacy" }]);
    });
  });

  it("scans a single file directly and flags files over the 2 MiB size limit", async () => {
    await withTempDir(async (dir) => {
      const single = join(dir, "single.py");
      await writeFile(single, 'URL = "https://x.cognitiveservices.azure.com/vision/v3.1/analyze"\n');
      const one = scanPath(single);
      expect(one.status).toBe("retired_versions_found");
      expect(one.findings.map((f) => `${f.file}:${f.line}:${f.rule}`)).toEqual(["single.py:1:cv-legacy"]);

      const huge = join(dir, "huge.ts");
      await writeFile(huge, "a".repeat(2 * 1024 * 1024 + 10));
      const big = scanPath(huge);
      expect(big).toMatchObject({ status: "incomplete_scan", scan: { tooLarge: 1, incompleteReasons: ["no_text_files_scanned", "file_size_limit"] } });
    });
  });
});

function resolveExecutable(command: string): string | undefined {
  try {
    return execFileSync(isWindows ? "where.exe" : "which", [command], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().split(/\r?\n/)[0] || undefined;
  } catch {
    return undefined;
  }
}

const launchers = [
  { name: "Bash", executable: isWindows ? undefined : resolveExecutable("bash"), file: "scan-ai-api-versions.sh", args: (file: string, ...rest: string[]) => [file, ...rest] },
  { name: "PowerShell", executable: resolveExecutable(isWindows ? "powershell" : "pwsh"), file: "scan-ai-api-versions.ps1", args: (file: string, ...rest: string[]) => ["-NoProfile", "-File", file, ...rest] },
];

for (const launcher of launchers) {
  it.skipIf(!launcher.executable)(`${launcher.name} launcher enforces Node.js 22+ preflight`, async () => {
    await withTempDir(async (dir) => {
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== "path"));
      const noNodePath = isWindows ? [dir, join(process.env.SystemRoot ?? "C:\\Windows", "System32")].join(delimiter) : dir;
      const missing = spawnSync(launcher.executable as string, launcher.args(join(dirname(script), launcher.file), "--help"), { encoding: "utf8", env: { ...env, PATH: noNodePath } });
      expect(missing.status).toBe(3);
      expect(JSON.parse(missing.stderr).error).toBe("NODE_REQUIRED");
    });
  });

  it.skipIf(!launcher.executable)(`${launcher.name} launcher passes PowerShell-style -Path to the scanner`, async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, "app.py"), "STT = \"https://x.cognitiveservices.azure.com/speechtotext/v3.0/transcriptions\"");
      const r = spawnSync(launcher.executable as string, launcher.args(join(dirname(script), launcher.file), "-Path", dir), { encoding: "utf8" });
      expect(r.status).toBe(0);
      expect(JSON.parse(r.stdout).findings.map((f: Finding) => f.rule)).toEqual(["stt-retired"]);
    });
  });
}
