# Azure AI Speech SDK analyzer regressions

These deterministic tests exercise the bundled native Speech SDK log analyzer
(`plugins/azure-skills/skills/azure-ai/scripts/analyze-speech-sdk-log.mjs`) with
synthetic captures. No Azure sign-in, network, audio, customer log or credential
is used, and the analyzer never writes to its input.

They check evidence boundaries, not service behavior: unknown formats and
versions stay unknown, IDs are typed and never borrowed by thread or time
proximity, absent features are not reported as disabled, and transcript text,
keys and unknown properties are not emitted. They do not establish behavior on
real logs from other SDK versions, other bindings or the JavaScript SDK.

`speech-sdk.test.ts` is a Vitest suite that runs against the built plugin
output, so build first. From the repository root, after installing dependencies:

```bash
npm run build
npm --prefix tests test -- azure-skills/azure-ai/speech-sdk.test.ts
```

To test the source file without building, point `SPEECH_ANALYZER_PATH` at it:

```powershell
$env:SPEECH_ANALYZER_PATH = (Resolve-Path plugins\azure-skills\skills\azure-ai\scripts\analyze-speech-sdk-log.mjs).Path
npm --prefix tests test -- azure-skills/azure-ai/speech-sdk.test.ts
```

```bash
SPEECH_ANALYZER_PATH="$PWD/plugins/azure-skills/skills/azure-ai/scripts/analyze-speech-sdk-log.mjs" \
  npm --prefix tests test -- azure-skills/azure-ai/speech-sdk.test.ts
```

## Offline preflight suites

Additional deterministic Vitest suites exercise the bundled `azure-ai` offline
inspectors and validators under `plugins/azure-skills/skills/azure-ai/scripts/`
using synthetic inputs only (no Azure sign-in, network, customer data or
credentials):

- `speech-audio.test.ts` — `inspect-speech-audio.mjs` (`SPEECH_AUDIO_INSPECTOR_PATH`)
- `speech-batch.test.ts` — `inspect-speech-audio.mjs` batch request, lookup and result-file modes (`SPEECH_AUDIO_INSPECTOR_PATH`)
- `request-shape.test.ts` — `check-request-shape.mjs` for Speech and Translator text requests (`REQUEST_SHAPE_CHECKER_PATH`)
- `api-versions.test.ts` — `scan-ai-api-versions.mjs` (`API_VERSION_SCANNER_PATH`)
- `language-request.test.ts` — `validate-language-request.mjs` (`LANGUAGE_VALIDATOR_PATH`)
- `image-input.test.ts` — `inspect-image-input.mjs` (`IMAGE_INSPECTOR_PATH`)
- `document-intelligence.test.ts` — `inspect-document-input.mjs` (`DI_INSPECTOR_PATH`)
- `translator.test.ts` — `validate-document-translation.mjs` (`TRANSLATOR_VALIDATOR_PATH`)
- `search-schema.test.ts` — `validate-search-schema.mjs` (`SEARCH_VALIDATOR_PATH`)
- `content-safety.test.ts` — `validate-content-safety-request.mjs` (`CS_VALIDATOR_PATH`)
- `document-intelligence-training.test.ts` — `audit-di-training-set.mjs` (`DI_TRAINING_AUDIT_PATH`)
- `foundry-tools.test.ts` — `check-foundry-tools-access.mjs` (`FOUNDRY_ACCESS_CHECKER_PATH`),
  `check-foundry-tools-network.mjs` (`FOUNDRY_NETWORK_CHECKER_PATH`) and
  `sanitize-har.mjs` (`HAR_SANITIZER_PATH`)

The access and network checkers are tested on exported JSON only; the suites
never call Azure, resolve DNS or open connections (`--resolve` and `--connect`
are not exercised).

Build first so `output/azure-skills/skills/azure-ai/scripts/` is up to date, then
run all suites from the repository root:

```bash
npm run build
npm --prefix tests test -- azure-skills/azure-ai/
```
