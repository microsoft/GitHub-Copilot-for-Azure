import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

type Finding = { code: string; severity: string; basis?: string; detail: string };
type Report = { mode: string; status: string; findings: Finding[]; [key: string]: unknown };

const script = process.env.SPEECH_AUDIO_INSPECTOR_PATH ?? fileURLToPath(new URL(
  "../../../output/azure-skills/skills/azure-ai/scripts/inspect-speech-audio.mjs", import.meta.url,
));
const mod = (await import(pathToFileURL(script).href)) as {
  inspectSpeechAudio: (opts: Record<string, unknown>) => Promise<Report>;
  inspectBatchRequest: (raw: unknown, now?: number) => Report;
  inspectBatchLookup: (raw: unknown) => Report;
};
const SIG = "SYNTHETIC_SIG_DO_NOT_REPEAT";
const NOW = Date.parse("2026-11-29T00:00:00Z");
const sas = (path: string, sp: string, se: string) => `https://synthstorage.blob.core.windows.net/${path}?sv=2025-01-01&sp=${sp}&se=${se}&sig=${SIG}`;
const codes = (r: Report) => r.findings.map((f) => f.code);

async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "speech-batch-test-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("batch-transcription-request", () => {
  it("flags a root-level destinationContainerUrl without echoing SAS values, and distinguishes when properties also sets it", () => {
    const r = mod.inspectBatchRequest({
      locale: "en-US",
      contentUrls: [sas("audio/a.wav", "r", "2026-12-05T00:00:00Z")],
      destinationContainerUrl: sas("results", "racwl", "2026-12-05T00:00:00Z"),
      properties: { timeToLiveHours: 48 },
    }, NOW);
    expect(codes(r)).toContain("DESTINATION_AT_ROOT_IGNORED");
    expect(r.findings.find((f) => f.code === "DESTINATION_AT_ROOT_IGNORED")?.detail).toContain("Microsoft-managed storage");
    expect((r.batchTranscriptionRequest as { destination: string }).destination).toBe("root");
    const text = JSON.stringify(r);
    expect(text).not.toContain(SIG);
    expect(text).not.toContain("synthstorage");

    const both = mod.inspectBatchRequest({
      locale: "en-US",
      displayName: "nightly",
      contentUrls: [sas("audio/a.wav", "r", "2026-12-05T00:00:00Z")],
      destinationContainerUrl: sas("old", "racwl", "2026-12-05T00:00:00Z"),
      properties: { timeToLiveHours: 48, destinationContainerUrl: sas("results", "racwl", "2026-12-05T00:00:00Z") },
    }, NOW);
    expect((both.batchTranscriptionRequest as { destination: string }).destination).toBe("both");
    const dupFinding = both.findings.find((f) => f.code === "DESTINATION_AT_ROOT_IGNORED");
    expect(dupFinding?.detail).toContain("properties.destinationContainerUrl");
    expect(dupFinding?.detail).not.toContain("Microsoft-managed storage");
  });

  it("enforces timeToLiveHours bounds and required fields", () => {
    for (const [props, code] of [[{}, "TTL_MISSING"], [{ timeToLiveHours: 5 }, "TTL_OUT_OF_RANGE"], [{ timeToLiveHours: 745 }, "TTL_OUT_OF_RANGE"], [{ timeToLiveHours: 6.5 }, "TTL_OUT_OF_RANGE"]] as const) {
      const r = mod.inspectBatchRequest({ locale: "en-US", displayName: "nightly", contentUrls: [sas("a/a.wav", "r", "2026-12-05T00:00:00Z")], properties: props }, NOW);
      expect(r.findings.find((f) => f.code === code)?.severity).toBe("error");
    }
    const ok = mod.inspectBatchRequest({ locale: "en-US", displayName: "nightly", model: null, contentUrls: [sas("a/a.wav", "r", "2026-12-05T00:00:00Z")], properties: { timeToLiveHours: 744 } }, NOW);
    expect(ok.findings.filter((f) => f.severity === "error")).toEqual([]);
    expect(codes(ok)).not.toContain("MODEL_EXPIRY_CHECK");
    const none = mod.inspectBatchRequest({ properties: { timeToLiveHours: 48 } }, NOW);
    expect(codes(none)).toEqual(expect.arrayContaining(["LOCALE_MISSING", "DISPLAY_NAME_MISSING", "CONTENT_SOURCE_MISSING"]));
    const lidCustom = mod.inspectBatchRequest({
      locale: "en-US",
      displayName: "nightly",
      contentUrls: [sas("a/a.wav", "r", "2026-12-05T00:00:00Z")],
      model: { self: "https://x.cognitiveservices.azure.com/speechtotext/models/custom/1" },
      properties: { timeToLiveHours: 48, languageIdentification: { candidateLocales: ["en-US", "de-DE"] } },
    }, NOW);
    expect(codes(lidCustom)).toContain("LANGUAGE_ID_WITH_CUSTOM_MODEL");
  });

  it("checks SAS expiry, permissions, stored policies and no-SAS sources", () => {
    const r = mod.inspectBatchRequest({
      locale: "en-US",
      contentUrls: [sas("a/1.wav", "r", "2026-11-28T00:00:00Z"), sas("a/2.wav", "r", "2026-11-29T02:00:00Z"), sas("a/3.wav", "w", "2026-12-05T00:00:00Z"), "https://synthstorage.blob.core.windows.net/a/4.wav"],
      properties: { timeToLiveHours: 48, destinationContainerUrl: "https://synthstorage.blob.core.windows.net/results?sv=2025-01-01&si=policy1&sp=r&sig=" + SIG },
      model: { self: "https://x.cognitiveservices.azure.com/speechtotext/models/base/00000000-0000-0000-0000-000000000000" },
    }, NOW);
    expect(codes(r)).toEqual(expect.arrayContaining([
      "SOURCE_SAS_EXPIRED", "SOURCE_SAS_SHORT_LIFETIME", "SOURCE_SAS_NO_READ", "SOURCE_WITHOUT_SAS",
      "DESTINATION_STORED_POLICY_SAS", "DESTINATION_SAS_NO_WRITE", "MODEL_EXPIRY_CHECK",
    ]));
    expect(r.findings.find((f) => f.code === "DESTINATION_SAS_NO_WRITE")?.severity).toBe("error");
    const container = mod.inspectBatchRequest({ locale: "en-US", contentContainerUrl: sas("audio", "r", "2026-12-05T00:00:00Z"), properties: { timeToLiveHours: 48 } }, NOW);
    expect(codes(container)).toContain("CONTAINER_SAS_NO_LIST");
    expect(JSON.stringify(r)).not.toContain(SIG);

    const policySource = mod.inspectBatchRequest({
      locale: "en-US",
      displayName: "nightly",
      contentContainerUrl: `https://synthstorage.blob.core.windows.net/audio?sv=2025-01-01&si=read-policy&sig=${SIG}`,
      properties: { timeToLiveHours: 48 },
    }, NOW);
    expect(codes(policySource)).toContain("SOURCE_SAS_STORED_POLICY_UNVERIFIED");
    expect(codes(policySource)).not.toContain("SOURCE_SAS_NO_READ");
    expect(codes(policySource)).not.toContain("CONTAINER_SAS_NO_LIST");

    const policyWithExplicitSp = mod.inspectBatchRequest({
      locale: "en-US",
      displayName: "nightly",
      contentContainerUrl: `https://synthstorage.blob.core.windows.net/audio?sv=2025-01-01&si=read-policy&sp=r&sig=${SIG}`,
      properties: { timeToLiveHours: 48 },
    }, NOW);
    expect(codes(policyWithExplicitSp)).toContain("CONTAINER_SAS_NO_LIST");
    expect(codes(policyWithExplicitSp)).not.toContain("SOURCE_SAS_STORED_POLICY_UNVERIFIED");
  });

  it("flags property-level fields placed at the root", () => {
    const r = mod.inspectBatchRequest({ locale: "en-US", contentUrls: [sas("a/a.wav", "r", "2026-12-05T00:00:00Z")], diarizationEnabled: true, timeToLiveHours: 48, properties: { timeToLiveHours: 48 } }, NOW);
    expect(r.findings.find((f) => f.code === "PROPERTY_AT_ROOT")?.detail).toContain("diarizationEnabled");
  });
});

describe("batch-transcription-lookup", () => {
  it("classifies a gateway route miss", () => {
    const r = mod.inspectBatchLookup({ status: 404, path: "/speechtotext/transcription/0f0e?api-version=2025-10-15", body: { error: { code: "404", message: "Resource not found" } } });
    expect((r.batchTranscriptionLookup as { classification: string }).classification).toBe("route-miss");
    expect(codes(r)).toContain("SINGULAR_ROUTE");
    const noVersion = mod.inspectBatchLookup({ status: 404, path: "/speechtotext/transcriptions/0f0e", body: { error: { code: "404", message: "Resource not found" } } });
    expect(codes(noVersion)).toContain("API_VERSION_MISSING");
  });

  it("only establishes time to live after the other causes are contradicted", () => {
    const body = { error: { code: "NotFound", message: "The specified entity cannot be found." } };
    const unknown = mod.inspectBatchLookup({ status: 404, path: "/speechtotext/transcriptions/a?api-version=2025-10-15", body, facts: { timeToLiveElapsed: true } });
    const steps = (r: Report) => Object.fromEntries((r.batchTranscriptionLookup as { steps: Array<{ step: string; state: string }> }).steps.map((s) => [s.step, s.state]));
    expect(steps(unknown)["time-to-live-elapsed"]).toBe("unknown");
    const ruledOut = mod.inspectBatchLookup({ status: 404, path: "/x", body, facts: { createdOnThisResource: true, deletedByCaller: false, reachedTerminalState: true, timeToLiveElapsed: true } });
    expect(steps(ruledOut)["time-to-live-elapsed"]).toBe("established");
    const deleted = mod.inspectBatchLookup({ status: 404, path: "/x", body, facts: { deletedByCaller: true, timeToLiveElapsed: true } });
    expect(steps(deleted)["deleted-by-caller"]).toBe("established");
    expect(steps(deleted)["time-to-live-elapsed"]).toBe("unknown");
    const neverDone = mod.inspectBatchLookup({ status: 404, path: "/x", body, facts: { reachedTerminalState: false, timeToLiveElapsed: true } });
    expect(steps(neverDone)["time-to-live-elapsed"]).toBe("contradicted");
    expect(steps(neverDone)["never-reached-terminal-state"]).toBeUndefined();
    expect(neverDone.findings.find((f) => f.code === "ENTITY_NOT_FOUND")?.detail).not.toContain("Most likely cause");
  });

  it("classifies auth/endpoint errors and api-version mismatches", () => {
    const key = mod.inspectBatchLookup({ status: 401, path: "/x", body: { error: { code: "401", message: "Access denied due to invalid subscription key or wrong API endpoint." } } });
    expect(codes(key)).toContain("AUTH_OR_ENDPOINT_ERROR");
    expect((key.batchTranscriptionLookup as { classification: string }).classification).toBe("auth-or-endpoint-error");
    const authDetail = key.findings.find((f) => f.code === "AUTH_OR_ENDPOINT_ERROR")?.detail ?? "";
    expect(authDetail).toContain("disableLocalAuth");
    expect(authDetail).toContain("Entra");
    const ver = mod.inspectBatchLookup({ status: 400, path: "/speechtotext/v3.2/transcriptions/a", body: { error: { code: "InvalidRequest", message: "The transcription result is 2025-10-15 format. Please use API version 2025-10-15 to retrieve files." } } });
    expect(codes(ver)).toContain("API_VERSION_MISMATCH");
  });
});

describe("files and report modes", () => {
  it("compares transcription URLs with the expected destination and counts report errorKind values", async () => {
    await withTempDir(async (dir) => {
      const files = join(dir, "files.json");
      await writeFile(files, JSON.stringify({ values: [
        { kind: "Transcription", links: { contentUrl: `https://servicestore.blob.core.windows.net/artifacts/contenturl_0.json?sig=${SIG}` } },
        { kind: "TranscriptionReport", links: { contentUrl: `https://servicestore.blob.core.windows.net/artifacts/report.json?sig=${SIG}` } },
      ] }));
      const r = await mod.inspectSpeechAudio({ file: files, mode: "batch-transcription-files", storageAccount: "synthstorage", storageContainer: "results" });
      expect(r.batchTranscriptionFiles).toMatchObject({ resultDestination: { status: "mismatch", matched: 0, mismatched: 1 } });
      expect(codes(r)).toContain("RESULTS_NOT_IN_YOUR_STORAGE");
      expect(JSON.stringify(r)).not.toContain(SIG);
      expect(JSON.stringify(r)).not.toContain("servicestore");

      const report = join(dir, "report.json");
      await writeFile(report, JSON.stringify({ successfulTranscriptionsCount: 0, failedTranscriptionsCount: 2, details: [
        { source: sas("a/1.wav", "r", "2026-11-28T00:00:00Z"), status: "Failed", errorKind: "DownloadRecordingsUrisAuthenticationError" },
        { source: sas("a/2.wav", "r", "2026-12-05T00:00:00Z"), status: "Failed", errorKind: "RecordingsUriNotFound" },
      ] }));
      const rr = await mod.inspectSpeechAudio({ file: report, mode: "batch-transcription-files" });
      expect((rr.batchTranscriptionReport as { failedErrorKinds: Record<string, number> }).failedErrorKinds).toEqual({ DownloadRecordingsUrisAuthenticationError: 1, RecordingsUriNotFound: 1 });
      expect(codes(rr)).toEqual(expect.arrayContaining(["FILE_ERROR_DownloadRecordingsUrisAuthenticationError", "FILE_ERROR_RecordingsUriNotFound"]));
      expect(JSON.stringify(rr)).not.toContain(SIG);
    });
  });

  it("verifies the container only with a complete list of matching transcription URLs", async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, "files.json");
      const entry = (account: string, container: string, kind = "Transcription") => ({
        kind, links: { contentUrl: `https://${account}.blob.core.windows.net/${container}/file.json` },
      });
      const expected = entry("synthstorage", "results");
      const report = entry("synthstorage", "results", "TranscriptionReport");
      const cases = [
        { values: [expected, entry("otherstore", "results", "TranscriptionReport")], status: "verified" },
        { values: [expected, entry("otherstore", "results")], status: "mismatch" },
        { values: [entry("synthstorage", "wrong")], status: "mismatch" },
        { values: [report], status: "unknown" },
        { values: [], status: "unknown" },
        { values: [expected, { kind: "Transcription" }], status: "unknown" },
        { values: [expected], nextLink: "https://example.com/next", status: "unknown" },
      ];
      for (const { values, nextLink, status } of cases) {
        await writeFile(file, JSON.stringify({ values, "@nextLink": nextLink }));
        const result = await mod.inspectSpeechAudio({ file, mode: "batch-transcription-files", storageAccount: "synthstorage", storageContainer: "results" });
        expect(result.batchTranscriptionFiles).toMatchObject({ resultDestination: { status } });
        expect(codes(result).includes("RESULT_DESTINATION_UNVERIFIED")).toBe(status === "unknown");
      }

      const incomplete = spawnSync(process.execPath, [script, "--mode", "batch-transcription-files", "--file", file, "--storage-account", "synthstorage"], { encoding: "utf8" });
      expect(incomplete.status).toBe(2);
      await writeFile(file, JSON.stringify({ values: [expected] }));
      const checked = spawnSync(process.execPath, [script, "-Mode", "batch-transcription-files", "-File", file, "-StorageAccount", "synthstorage", "-StorageContainer", "results"], { encoding: "utf8" });
      expect(checked.status).toBe(0);
      expect(JSON.parse(checked.stdout).batchTranscriptionFiles.resultDestination.status).toBe("verified");
    });
  });

  it("reads UTF-16 JSON exported by Windows PowerShell and rejects bad storage names", async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, "submit.json");
      const json = JSON.stringify({ locale: "en-US", displayName: "nightly", contentUrls: [sas("a/a.wav", "r", "2099-01-01T00:00:00Z")], properties: { timeToLiveHours: 48 } });
      await writeFile(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(json, "utf16le")]));
      const r = spawnSync(process.execPath, [script, "--mode", "batch-transcription-request", "--file", file], { encoding: "utf8" });
      expect(r.status).toBe(0);
      expect(JSON.parse(r.stdout).status).toBe("passed_local_checks");
      const bad = spawnSync(process.execPath, [script, "--mode", "batch-transcription-files", "--file", file, "--storage-account", "Bad_Name"], { encoding: "utf8" });
      expect(bad.status).toBe(2);
      const psStyle = spawnSync(process.execPath, [script, "-Mode", "batch-transcription-request", "-File", file], { encoding: "utf8" });
      expect(psStyle.status).toBe(0);
      expect(JSON.parse(psStyle.stdout).verify).toContain("201 Created");
    });
  });
});
