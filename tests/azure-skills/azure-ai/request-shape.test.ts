import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

type Finding = { code: string; severity: string; basis: string; detail: string };
type Report = {
  tool: string;
  service: string;
  status: string;
  request: Record<string, unknown>;
  account: Record<string, unknown> | null;
  findings: Finding[];
};

const script = process.env.REQUEST_SHAPE_CHECKER_PATH ?? fileURLToPath(new URL(
  "../../../output/azure-skills/skills/azure-ai/scripts/check-request-shape.mjs", import.meta.url,
));
const { checkRequest } = (await import(pathToFileURL(script).href)) as {
  checkRequest: (opts: Record<string, unknown>) => Report;
};
const isWindows = process.platform === "win32";
const codes = (r: Report) => r.findings.map((f) => f.code);
const regionalTranslator = { kind: "TextTranslation", location: "eastus", properties: { customSubDomainName: "synthetic-tr", publicNetworkAccess: "Enabled", networkAcls: { defaultAction: "Allow" } } };
const speechAccount = { kind: "SpeechServices", location: "eastus", properties: { customSubDomainName: "synthetic-sp", publicNetworkAccess: "Enabled", networkAcls: { defaultAction: "Allow" } } };

describe("Speech request shape", () => {
  it("flags a missing /stt prefix and missing language on a custom-domain host", () => {
    const r = checkRequest({ service: "speech", url: "https://synthetic-sp.cognitiveservices.azure.com/speech/recognition/conversation/cognitiveservices/v1", headers: ["Ocp-Apim-Subscription-Key"] });
    expect(r.request.hostType).toBe("custom-domain");
    expect(r.request.operation).toBe("stt-short-audio");
    expect(codes(r)).toEqual(expect.arrayContaining(["SPEECH_STT_PATH_NEEDS_STT_PREFIX", "SPEECH_STT_LANGUAGE_MISSING"]));
    expect(r.findings.find((f) => f.code === "SPEECH_STT_LANGUAGE_MISSING")?.severity).toBe("error");
    expect(r.findings.find((f) => f.code === "SPEECH_STT_PATH_NEEDS_STT_PREFIX")?.severity).toBe("warning");
    expect(r.status).toBe("failed_preflight");
  });

  it("accepts the documented custom-domain paths", () => {
    for (const url of [
      "https://synthetic-sp.cognitiveservices.azure.com/stt/speech/recognition/conversation/cognitiveservices/v1?language=en-US",
      "https://synthetic-sp.cognitiveservices.azure.com/tts/cognitiveservices/v1",
      "https://synthetic-sp.cognitiveservices.azure.com/tts/cognitiveservices/voices/list",
      "https://synthetic-sp.cognitiveservices.azure.com/speechtotext/transcriptions:submit?api-version=2025-10-15",
    ]) {
      const r = checkRequest({ service: "speech", url, headers: ["Ocp-Apim-Subscription-Key", "Content-Type", "X-Microsoft-OutputFormat"], account: speechAccount });
      expect({ url, findings: r.findings.filter((f) => f.severity !== "info") }).toEqual({ url, findings: [] });
    }
  });

  it("checks required Speech REST authentication and payload headers by operation", () => {
    const short = checkRequest({ service: "speech", url: "https://eastus.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=" });
    expect(short.status).toBe("failed_preflight");
    expect(codes(short)).toEqual(expect.arrayContaining(["SPEECH_AUTH_MISSING", "SPEECH_CONTENT_TYPE_MISSING", "SPEECH_STT_LANGUAGE_MISSING"]));
    const voices = checkRequest({ service: "speech", url: "https://eastus.tts.speech.microsoft.com/cognitiveservices/voices/list", headers: ["Ocp-Apim-Subscription-Key"] });
    expect(voices.status).toBe("passed_local_checks");
  });

  it("flags a service prefix on management paths, singular transcription routes and retired versions", () => {
    const prefixed = checkRequest({ service: "speech", url: "https://synthetic-sp.cognitiveservices.azure.com/stt/speechtotext/models/base?api-version=2025-10-15", headers: [] });
    expect(codes(prefixed)).toContain("SPEECH_REST_PATH_HAS_SERVICE_PREFIX");
    const singular = checkRequest({ service: "speech", url: "https://synthetic-sp.cognitiveservices.azure.com/speechtotext/transcription/00000000-0000-0000-0000-000000000000?api-version=2025-10-15", headers: [] });
    expect(codes(singular)).toContain("SPEECH_TRANSCRIPTION_ROUTE_SINGULAR");
    const noVersion = checkRequest({ service: "speech", url: "https://synthetic-sp.cognitiveservices.azure.com/speechtotext/transcriptions", headers: [] });
    expect(codes(noVersion)).toContain("SPEECH_REST_API_VERSION_MISSING");
    const retired = checkRequest({ service: "speech", url: "https://eastus.api.cognitive.microsoft.com/speechtotext/v3.0/transcriptions", headers: [] });
    expect(codes(retired)).toContain("SPEECH_REST_VERSION_RETIRED");
    expect(retired.findings.find((f) => f.code === "SPEECH_REST_VERSION_RETIRED")?.severity).toBe("warning");
  });

  it("separates raw Entra tokens on regional and custom-domain hosts", () => {
    const regional = checkRequest({ service: "speech", url: "https://eastus.tts.speech.microsoft.com/cognitiveservices/v1", headers: ["Authorization"], bearer: "entra" });
    expect(codes(regional)).toContain("SPEECH_RAW_ENTRA_TOKEN_ON_REGIONAL_HOST");
    const custom = checkRequest({ service: "speech", url: "https://synthetic-sp.cognitiveservices.azure.com/tts/cognitiveservices/v1", headers: ["Authorization"], bearer: "entra", account: speechAccount });
    expect(codes(custom)).not.toContain("SPEECH_RAW_ENTRA_TOKEN_ON_REGIONAL_HOST");
    const noSubdomain = checkRequest({ service: "speech", url: "https://eastus.tts.speech.microsoft.com/cognitiveservices/v1", headers: ["Authorization"], bearer: "aad", account: { kind: "SpeechServices", location: "eastus", properties: {} } });
    expect(noSubdomain.findings.find((f) => f.code === "SPEECH_ENTRA_NEEDS_CUSTOM_SUBDOMAIN")?.severity).toBe("error");
  });

  it("covers SDK initialization, local auth and token-with-network rules", () => {
    const sdk = checkRequest({ service: "speech", url: "wss://eastus.stt.speech.microsoft.com/speech/universal/v2", headers: ["Authorization"], bearer: "entra", sdk: "from-authorization-token" });
    expect(codes(sdk)).toContain("SPEECH_SDK_RAW_ENTRA_TOKEN_WITH_REGION");
    const fromSub = checkRequest({ service: "speech", url: "wss://eastus.stt.speech.microsoft.com/speech/universal/v2", headers: [], sdk: "from-subscription", account: speechAccount });
    expect(fromSub.findings.find((f) => f.code === "SPEECH_SDK_FROM_SUBSCRIPTION_WITH_CUSTOM_DOMAIN")?.severity).toBe("warning");
    const restricted = { ...speechAccount, properties: { ...speechAccount.properties, networkAcls: { defaultAction: "Deny" } } };
    const fromSubRestricted = checkRequest({ service: "speech", url: "wss://eastus.stt.speech.microsoft.com/speech/universal/v2", headers: [], sdk: "from-subscription", account: restricted });
    expect(fromSubRestricted.findings.find((f) => f.code === "SPEECH_SDK_FROM_SUBSCRIPTION_WITH_CUSTOM_DOMAIN")?.severity).toBe("warning");
    expect(codes(fromSubRestricted)).toEqual(expect.arrayContaining(["SPEECH_SDK_1006_CAN_BE_NETWORK", "SPEECH_REGIONAL_HOST_401_CAN_BE_NETWORK"]));
    const privateOnly = { ...speechAccount, properties: { ...speechAccount.properties, publicNetworkAccess: "Disabled" } };
    const fromSubPrivate = checkRequest({ service: "speech", url: "wss://eastus.stt.speech.microsoft.com/speech/universal/v2", headers: [], sdk: "from-subscription", account: privateOnly });
    expect(fromSubPrivate.findings.find((f) => f.code === "SPEECH_SDK_FROM_SUBSCRIPTION_WITH_CUSTOM_DOMAIN")?.severity).toBe("error");
    const customRestricted = checkRequest({ service: "speech", url: "https://synthetic-sp.cognitiveservices.azure.com/tts/cognitiveservices/voices/list", headers: ["Ocp-Apim-Subscription-Key"], account: restricted });
    expect(codes(customRestricted)).not.toContain("SPEECH_REGIONAL_HOST_401_CAN_BE_NETWORK");
    const sts = checkRequest({ service: "speech", url: "https://synthetic-sp.cognitiveservices.azure.com/tts/cognitiveservices/v1", headers: ["Authorization"], bearer: "sts", account: restricted });
    expect(codes(sts)).toContain("SPEECH_STS_TOKEN_WITH_RESTRICTED_NETWORK");
    const local = checkRequest({ service: "speech", url: "https://synthetic-sp.cognitiveservices.azure.com/tts/cognitiveservices/v1", headers: ["Ocp-Apim-Subscription-Key"], account: { ...speechAccount, properties: { ...speechAccount.properties, disableLocalAuth: true } } });
    expect(local.findings.find((f) => f.code === "LOCAL_AUTH_DISABLED_KEY_SENT")?.severity).toBe("error");
  });
});

describe("Translator request shape", () => {
  it("checks translation credentials and a nonempty v3 target without requiring credentials to list languages", () => {
    const url = "https://api.cognitive.microsofttranslator.com/translate?api-version=3.0";
    const missing = checkRequest({ service: "translator", url: `${url}&to=`, headers: ["Content-Type"] });
    expect(missing.status).toBe("failed_preflight");
    expect(codes(missing)).toEqual(expect.arrayContaining(["TRANSLATOR_AUTH_MISSING", "TRANSLATOR_REQUIRED_QUERY_MISSING"]));
    const sanitized = checkRequest({ service: "translator", url: `${url}&to=fr&Subscription-Key=&Subscription-Region=eastus`, headers: ["Content-Type"], account: regionalTranslator });
    expect(sanitized.status).toBe("passed_local_checks");
    expect(sanitized.request.auth).toBe("key");
    for (const version of ["3.0", "2026-06-06"]) {
      const languages = checkRequest({ service: "translator", url: `https://api.cognitive.microsofttranslator.com/languages?api-version=${version}` });
      expect(languages.status).toBe("passed_local_checks");
    }
    const unknown = checkRequest({ service: "translator", url: "https://api.cognitive.microsofttranslator.com/unrecognized" });
    expect(unknown.status).toBe("not_checked");
  });

  it("requires the region header for a regional resource on the global endpoint", () => {
    const r = checkRequest({ service: "translator", url: "https://api.cognitive.microsofttranslator.com/translate?api-version=3.0&to=de", headers: ["Ocp-Apim-Subscription-Key", "Content-Type"], account: regionalTranslator, errorCode: "401001" });
    expect(r.findings.find((f) => f.code === "TRANSLATOR_REGION_HEADER_MISSING")?.severity).toBe("error");
    expect(codes(r)).toContain("TRANSLATOR_ERROR_CODE");
    const fixed = checkRequest({ service: "translator", url: "https://api.cognitive.microsofttranslator.com/translate?api-version=3.0&to=de", headers: ["Ocp-Apim-Subscription-Key", "Ocp-Apim-Subscription-Region", "Content-Type"], region: "eastus", account: regionalTranslator });
    expect(fixed.findings.filter((f) => f.severity !== "info")).toEqual([]);
  });

  it("flags display-name and mismatched region values", () => {
    const display = checkRequest({ service: "translator", url: "https://api.cognitive.microsofttranslator.com/translate?api-version=3.0&to=de", headers: ["Ocp-Apim-Subscription-Key", "Ocp-Apim-Subscription-Region", "Content-Type"], region: "East US", account: regionalTranslator });
    expect(codes(display)).toContain("TRANSLATOR_REGION_VALUE_FORMAT");
    const multi = { kind: "AIServices", location: "westus", properties: { customSubDomainName: "synthetic-ais" } };
    const mismatch = checkRequest({ service: "translator", url: "https://api.cognitive.microsofttranslator.com/translate?api-version=3.0&to=de", headers: ["Ocp-Apim-Subscription-Key", "Ocp-Apim-Subscription-Region", "Content-Type"], region: "eastus", account: multi });
    expect(mismatch.findings.find((f) => f.code === "TRANSLATOR_REGION_VALUE_MISMATCH")?.severity).toBe("error");
  });

  it("requires Ocp-Apim-ResourceId for Entra on the global endpoint but not on the custom endpoint", () => {
    const global = checkRequest({ service: "translator", url: "https://api.cognitive.microsofttranslator.com/translate?api-version=3.0&to=de", headers: ["Authorization", "Ocp-Apim-Subscription-Region", "Content-Type"], bearer: "entra", region: "eastus", account: regionalTranslator });
    expect(codes(global)).toContain("TRANSLATOR_ENTRA_RESOURCE_ID_MISSING");
    const custom = checkRequest({ service: "translator", url: "https://synthetic-tr.cognitiveservices.azure.com/translator/text/v3.0/translate?api-version=3.0&to=de", headers: ["Authorization", "Content-Type"], bearer: "entra", account: regionalTranslator });
    expect(custom.findings.filter((f) => f.severity !== "info")).toEqual([]);
    const geo = checkRequest({ service: "translator", url: "https://api-nam.cognitive.microsofttranslator.com/translate?api-version=3.0&to=de", headers: ["Authorization", "Content-Type"], bearer: "entra" });
    expect(codes(geo)).toContain("TRANSLATOR_ENTRA_ON_REGIONAL_ENDPOINT");
  });

  it("applies Selected networks rules and the STS token behavior", () => {
    const restricted = { ...regionalTranslator, properties: { ...regionalTranslator.properties, networkAcls: { defaultAction: "Deny" } } };
    const global = checkRequest({ service: "translator", url: "https://api.cognitive.microsofttranslator.com/translate?api-version=3.0&to=de", headers: ["Ocp-Apim-Subscription-Key", "Ocp-Apim-Subscription-Region", "Content-Type"], region: "eastus", account: restricted });
    expect(global.findings.find((f) => f.code === "TRANSLATOR_GLOBAL_ENDPOINT_WITH_SELECTED_NETWORKS")?.severity).toBe("error");
    const sts = checkRequest({ service: "translator", url: "https://synthetic-tr.cognitiveservices.azure.com/translator/text/v3.0/translate?api-version=3.0&to=de", headers: ["Authorization", "Content-Type"], bearer: "sts", account: restricted });
    expect(codes(sts)).toEqual(expect.arrayContaining(["TRANSLATOR_STS_TOKEN_ON_CUSTOM_HOST", "TRANSLATOR_ACCESS_TOKEN_WITH_SELECTED_NETWORKS"]));
  });

  it("flags missing api-version, missing Content-Type and the retired v2 host", () => {
    const r = checkRequest({ service: "translator", url: "https://api.cognitive.microsofttranslator.com/translate?to=de", headers: ["Ocp-Apim-Subscription-Key"] });
    expect(codes(r)).toEqual(expect.arrayContaining(["TRANSLATOR_API_VERSION_MISSING", "TRANSLATOR_CONTENT_TYPE_MISSING", "TRANSLATOR_REGION_HEADER_UNKNOWN"]));
    expect((r as { verify?: string }).verify).toContain("401001");
    const v2 = checkRequest({ service: "translator", url: "https://api.microsofttranslator.com/V2/Http.svc/Translate?text=hi&to=de", headers: [] });
    expect(codes(v2)).toContain("TRANSLATOR_V2_HOST");
  });

  it("accepts api-version 2026-06-06 on its own paths and flags mixed 3.0 / 2026-06-06 requests", () => {
    const headers = ["Ocp-Apim-Subscription-Key", "Ocp-Apim-Subscription-Region", "Content-Type"];
    const ok = (url: string) => checkRequest({ service: "translator", url, headers, region: "eastus", account: regionalTranslator }).findings.filter((f) => f.severity !== "info");
    expect(ok("https://api.cognitive.microsofttranslator.com/translate?api-version=2026-06-06")).toEqual([]);
    expect(ok("https://synthetic-tr.cognitiveservices.azure.com/translator/text/translate?api-version=2026-06-06")).toEqual([]);
    expect(ok("https://synthetic-tr.cognitiveservices.azure.com/translator/text/v3.0/translate?api-version=3.0&to=de")).toEqual([]);

    const mixed = checkRequest({ service: "translator", url: "https://synthetic-tr.cognitiveservices.azure.com/translator/text/v3.0/translate?api-version=2026-06-06", headers, region: "eastus", account: regionalTranslator });
    expect(codes(mixed)).toContain("TRANSLATOR_PATH_VERSION_MISMATCH");
    const toParam = checkRequest({ service: "translator", url: "https://api.cognitive.microsofttranslator.com/translate?api-version=2026-06-06&to=de", headers, region: "eastus", account: regionalTranslator });
    expect(codes(toParam)).toContain("TRANSLATOR_2026_USES_TARGETS");
    const detect = checkRequest({ service: "translator", url: "https://api.cognitive.microsofttranslator.com/detect?api-version=2026-06-06", headers, region: "eastus", account: regionalTranslator });
    expect(detect.findings.find((f) => f.code === "TRANSLATOR_METHOD_REMOVED_IN_2026")?.severity).toBe("error");
    const preview = checkRequest({ service: "translator", url: "https://api.cognitive.microsofttranslator.com/translate?api-version=2025-10-01-preview", headers, region: "eastus", account: regionalTranslator });
    expect(preview.findings.find((f) => f.code === "TRANSLATOR_PREVIEW_VERSION")?.severity).toBe("warning");
    const unknown = checkRequest({ service: "translator", url: "https://api.cognitive.microsofttranslator.com/translate?api-version=2.0&to=de", headers, region: "eastus", account: regionalTranslator });
    expect(unknown.findings.find((f) => f.code === "TRANSLATOR_API_VERSION_UNKNOWN")?.severity).toBe("warning");
    const restricted = { ...regionalTranslator, properties: { ...regionalTranslator.properties, publicNetworkAccess: "Disabled" } };
    const pe2026 = checkRequest({ service: "translator", url: "https://synthetic-tr.cognitiveservices.azure.com/translator/text/translate?api-version=2026-06-06", headers: ["Ocp-Apim-Subscription-Key", "Content-Type"], account: restricted });
    expect(codes(pe2026)).toContain("TRANSLATOR_2026_LLM_NO_PRIVATE_ENDPOINT");
  });
});

describe("secret handling", () => {
  it("discards header values and credential query parameters and never prints host names", () => {
    const placeholder = "SYNTHETIC_KEY_DO_NOT_REPEAT";
    const r = checkRequest({
      service: "translator",
      url: `https://synthetic-private-host.cognitiveservices.azure.com/translator/text/v3.0/translate?api-version=3.0&to=de&Subscription-Key=${placeholder}`,
      headers: [["Ocp-Apim-Subscription-Key", placeholder].join(": "), "Content-Type: application/json"],
    });
    const text = JSON.stringify(r);
    expect(text).not.toContain("SYNTHETIC_KEY_DO_NOT_REPEAT");
    expect(text).not.toContain("synthetic-private-host");
    expect(codes(r)).toEqual(expect.arrayContaining(["CREDENTIAL_IN_URL", "HEADER_VALUES_DISCARDED"]));
    expect(r.status).toBe("failed_preflight");

    const arbitrary = checkRequest({
      service: "translator",
      url: "https://api.cognitive.microsofttranslator.com/translate?api-version=not-a-version",
      headers: ["NOT-A-HEADER-NAME", "Content-Type"],
    });
    expect(arbitrary.request.apiVersion).toBe("unknown");
    expect(arbitrary.request.headers).toEqual(["content-type"]);
    expect(JSON.stringify(arbitrary)).not.toContain("not-a-version");
  });

  it("CLI exits 2 on usage errors and 1 on unreadable account files", async () => {
    const usage = spawnSync(process.execPath, [script, "--service", "speech"], { encoding: "utf8" });
    expect(usage.status).toBe(2);
    const badBearer = spawnSync(process.execPath, [script, "--service", "speech", "--url", "https://x.cognitiveservices.azure.com/tts/cognitiveservices/v1", "--bearer", "magic"], { encoding: "utf8" });
    expect(badBearer.status).toBe(2);
    const dir = await mkdtemp(join(tmpdir(), "request-shape-test-"));
    try {
      const bad = join(dir, "account.json");
      await writeFile(bad, "{not json");
      const r = spawnSync(process.execPath, [script, "--service", "speech", "--url", "https://x.cognitiveservices.azure.com/tts/cognitiveservices/v1", "--account", bad], { encoding: "utf8" });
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
  { name: "Bash", executable: isWindows ? undefined : resolveExecutable("bash"), file: "check-request-shape.sh", args: (file: string, ...rest: string[]) => [file, ...rest] },
  { name: "PowerShell", executable: resolveExecutable(isWindows ? "powershell" : "pwsh"), file: "check-request-shape.ps1", args: (file: string, ...rest: string[]) => ["-NoProfile", "-File", file, ...rest] },
];

for (const launcher of launchers) {
  it.skipIf(!launcher.executable)(`${launcher.name} launcher enforces Node.js 22+ preflight`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "request-shape-launcher-"));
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
