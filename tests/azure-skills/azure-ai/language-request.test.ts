import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

type Finding = { code: string; severity: string; detail: string };
type Report = { mode: string; status: string; findings: Finding[]; request?: Record<string, unknown>; response?: Record<string, unknown>; verify?: string };

const script = process.env.LANGUAGE_VALIDATOR_PATH ?? fileURLToPath(new URL(
  "../../../output/azure-skills/skills/azure-ai/scripts/validate-language-request.mjs", import.meta.url,
));
const { validateRequest, summarizeResponse, textElements, DOCUMENT_LIMITS } = (await import(pathToFileURL(script).href)) as {
  validateRequest: (body: unknown) => Report;
  summarizeResponse: (body: unknown) => Report;
  textElements: (text: string) => number;
  DOCUMENT_LIMITS: Record<string, number>;
};
const SECRET_TEXT = "SYNTHETIC_DOCUMENT_TEXT_DO_NOT_REPEAT";
const SECRET_ID = "SYNTHETIC_TICKET_ID";
const isWindows = process.platform === "win32";
const docs = (n: number, text = SECRET_TEXT) => Array.from({ length: n }, (_, i) => ({ id: `${SECRET_ID}-${i}`, language: "en", text }));
const body = (kind: string, documents: unknown[]) => ({ kind, analysisInput: { documents } });
const codes = (r: Report) => r.findings.map((f) => f.code);

describe("validateRequest", () => {
  it("applies the per-feature document limits from Learn", () => {
    expect(DOCUMENT_LIMITS).toMatchObject({ LanguageDetection: 1000, SentimentAnalysis: 10, KeyPhraseExtraction: 10, EntityRecognition: 5, PiiEntityRecognition: 5, EntityLinking: 5 });
    expect(validateRequest(body("SentimentAnalysis", docs(10))).status).toBe("passed_local_checks");
    expect(codes(validateRequest(body("SentimentAnalysis", docs(11))))).toContain("TOO_MANY_DOCUMENTS");
    expect(validateRequest(body("PiiEntityRecognition", docs(5))).status).toBe("passed_local_checks");
    const pii = validateRequest(body("PiiEntityRecognition", docs(6)));
    expect(pii.findings.find((f) => f.code === "TOO_MANY_DOCUMENTS")?.severity).toBe("error");
  });

  it("counts text elements, not UTF-16 code units", () => {
    expect(textElements("👍🏽")).toBe(1);
    expect(textElements("e\u0301")).toBe(1);
    const emoji = "👍🏽".repeat(5120);
    expect(codes(validateRequest(body("SentimentAnalysis", [{ id: "1", language: "en", text: emoji }])))).not.toContain("DOCUMENT_TOO_LONG");
    expect(codes(validateRequest(body("SentimentAnalysis", [{ id: "1", language: "en", text: "a".repeat(5121) }])))).toContain("DOCUMENT_TOO_LONG");
  });

  it("flags empty, duplicate and oversized requests without echoing text or IDs", () => {
    const r = validateRequest(body("SentimentAnalysis", [{ id: SECRET_ID, language: "en", text: "" }, { id: SECRET_ID, language: "en", text: SECRET_TEXT }]));
    expect(codes(r)).toEqual(expect.arrayContaining(["DOCUMENT_EMPTY", "DUPLICATE_DOCUMENT_ID"]));
    const big = validateRequest(body("LanguageDetection", docs(220, "z".repeat(5000))));
    expect(codes(big)).toContain("REQUEST_TOO_LARGE");
    expect(codes(validateRequest(body("SentimentAnalysis", [])))).toContain("NO_DOCUMENTS");
    const text = JSON.stringify([r, big]);
    expect(text).not.toContain(SECRET_TEXT);
    expect(text).not.toContain(SECRET_ID);
  });
});

describe("summarizeResponse", () => {
  it("reports per-document failures inside a 200 response by code only", () => {
    const r = summarizeResponse({ kind: "SentimentAnalysisResults", results: {
      documents: [{ id: SECRET_ID, sentiment: "positive", warnings: [] }],
      errors: [
        { id: `${SECRET_ID}-2`, error: { code: "InvalidArgument", message: SECRET_TEXT, innererror: { code: "UnsupportedLanguageCode", message: SECRET_TEXT } } },
        { id: `${SECRET_ID}-3`, error: { code: "InvalidArgument", message: SECRET_TEXT, innererror: { code: "InvalidDocument" } } },
      ],
      modelVersion: "2025-01-01",
    } });
    expect(r.status).toBe("documents_failed");
    expect(r.response).toMatchObject({ succeededDocuments: 1, failedDocuments: 2, failedByCode: { UnsupportedLanguageCode: 1, InvalidDocument: 1 } });
    expect(codes(r)).toContain("DOCUMENTS_FAILED_INSIDE_200");
    const text = JSON.stringify(r);
    expect(text).not.toContain(SECRET_TEXT);
    expect(text).not.toContain(SECRET_ID);
    expect(summarizeResponse({ kind: "SentimentAnalysisResults", results: { documents: [{ id: "1" }], errors: [] } }).status).toBe("all_documents_succeeded");
    expect(r.verify).toContain("all_documents_succeeded");
  });

  it("does not interpret gateway or incomplete result bodies as successful analysis", () => {
    for (const body of [
      {},
      { message: "Gateway timeout" },
      { results: { documents: [{ id: SECRET_ID }] } },
      { results: { documents: [], errors: [] } },
      { results: { documents: [null], errors: [] } },
    ]) {
      const report = summarizeResponse(body);
      expect(report.status).toBe("unknown");
      expect(codes(report)).toContain("UNRECOGNIZED_RESPONSE_SHAPE");
      expect(report.response).toBeUndefined();
    }
  });

  it("maps whole-request rejections", () => {
    const r = summarizeResponse({ error: { code: "InvalidRequest", message: "Invalid Document in request.", innererror: { code: "InvalidDocumentBatch" } } });
    expect(r.status).toBe("request_rejected");
    expect(r.findings[0].detail).toContain("more documents than this feature accepts");
  });

  it("CLI validates arguments and JSON", async () => {
    const dir = await mkdtemp(join(tmpdir(), "language-validator-"));
    try {
      expect(spawnSync(process.execPath, [script], { encoding: "utf8" }).status).toBe(2);
      const bad = join(dir, "bad.json");
      await writeFile(bad, "{");
      const r = spawnSync(process.execPath, [script, "--request", bad], { encoding: "utf8" });
      expect(r.status).toBe(1);
      expect(JSON.parse(r.stderr).error).toBe("INVALID_JSON");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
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
  { name: "Bash", executable: isWindows ? undefined : resolveExecutable("bash"), file: "validate-language-request.sh", args: (file: string, ...rest: string[]) => [file, ...rest] },
  { name: "PowerShell", executable: resolveExecutable(isWindows ? "powershell" : "pwsh"), file: "validate-language-request.ps1", args: (file: string, ...rest: string[]) => ["-NoProfile", "-File", file, ...rest] },
];

for (const launcher of launchers) {
  it.skipIf(!launcher.executable)(`${launcher.name} launcher enforces Node.js 22+ preflight`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "language-launcher-"));
    try {
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== "path"));
      const noNodePath = isWindows ? [dir, join(process.env.SystemRoot ?? "C:\\Windows", "System32")].join(delimiter) : dir;
      const missing = spawnSync(launcher.executable as string, launcher.args(join(dirname(script), launcher.file), "--help"), { encoding: "utf8", env: { ...env, PATH: noNodePath } });
      expect(missing.status).toBe(3);
      expect(JSON.parse(missing.stderr).error).toBe("NODE_REQUIRED");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}
