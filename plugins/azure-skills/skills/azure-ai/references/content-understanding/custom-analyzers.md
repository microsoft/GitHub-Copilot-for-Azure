# Custom analyzers in Azure Content Understanding

Use a custom analyzer to extract fields a [prebuilt analyzer](choose-and-analyze.md)
doesn't return or to classify and route documents by type. Describe the output
in plain language. Labeled samples are optional.

## Design the output

Match `baseAnalyzerId` to the input: `prebuilt-document`, `prebuilt-image`,
`prebuilt-audio` or `prebuilt-video`. For each field in `fieldSchema.fields`,
choose a `type` and write a `description` in the language of the input. Include
aliases, abbreviations and where to find the value.

For example, [`prebuilt-contract`](https://github.com/Azure/content-understanding-toolkit/blob/main/prebuilt-schema/2025-11-01/legal/contract.md)
extracts standard fields such as parties and renewal dates. Suppose your app
also needs the exact termination clause, a renewal category and a summary of
cancellation terms. Define `contract_review_v1` with `prebuilt-document` as
its base to capture these additional fields.

| Desired output | Field `method` | Contract review example |
|---|---|---|
| Exact wording (documents only) | `extract` | `TerminationClause`: copy the full clause verbatim. |
| One of a fixed set of values | `classify` with `enum` | `RenewalType`: `Automatic`, `Manual` or `Unspecified`. |
| Inference or summary | `generate` | `CancellationSummary`: explain the notice period and fees. |

If you omit `method`, Content Understanding chooses based on the field type
and description. For documents, set `config.estimateFieldSourceAndConfidence: true`
to request confidence scores and source locations across all three methods.
The field's `estimateSourceAndConfidence` overrides this setting and must be
`true` for `extract`. Use `config.returnDetails: true` for bounding boxes and spans.

## Classification

A `classify` field labels a **value** such as renewal type. To classify a
**document**, describe each type in `config.contentCategories`.
Set a category's `analyzerId` to an existing prebuilt or custom analyzer to
route matches for extraction. Omit it to classify only. Include an `other`
category for unmatched documents.

Once `contract_review_v1` exists, a separate classifier can route contracts
to it and invoices to `prebuilt-invoice`. Set `config.enableSegment: true`
to handle both in one PDF or `false` to classify the whole file once.
Video classification requires `enableSegment: true`.

## Create an analyzer

For the contract example, draft and validate the definition offline with the
[CU CLI (preview)](choose-and-analyze.md#cli-preview). No sign-in is required.

1. Run `azd ai cu analyzer schema create --name contract_review_v1 --from-template --output json`
   and save the output as UTF-8 `schema.json`.
2. Replace the sample fields with the three fields above and any standard
   fields your app still needs. They aren't inherited from `prebuilt-contract`.
   Check that `models` contains supported model names, not deployment names.
3. Run `azd ai cu analyzer validate --schema schema.json --spec` to check the
   definition against the API schema. This doesn't measure extraction accuracy.

The template defaults to document extraction. Use `--modality` for other
inputs or `--type classification` for document routing. Unlike `--from-template`,
`--from-sample` uploads a document and can incur charges. Get approval first.

Check [model defaults](overview-and-setup.md) and get approval before creating
the analyzer. Use GA `2025-11-01`. For REST and Python, omit the template's
top-level `analyzerId` and `apiVersion` from the request body.

| Interface | Create `contract_review_v1` |
|---|---|
| CLI | `azd ai cu analyzer create --name contract_review_v1 --schema schema.json` |
| [REST](https://learn.microsoft.com/rest/api/contentunderstanding/content-analyzers/create-or-replace?view=rest-contentunderstanding-2025-11-01) | `PUT {endpoint}/contentunderstanding/analyzers/contract_review_v1?api-version=2025-11-01` with the JSON definition. On `200`/`201`, poll `Operation-Location` until creation succeeds or fails. |
| [Python SDK](choose-and-analyze.md#python-sdk) | `client.begin_create_analyzer("contract_review_v1", definition).result()` with a `ContentAnalyzer` or JSON mapping. |

## Test and improve

Preview sample selection offline with
`azd ai cu analyzer test --name contract_review_v1 --file contract.pdf --dry-run`.
Without `--dry-run`, the CLI uploads the samples and may incur charges. Get
approval first. The report measures field coverage and confidence, not accuracy.

To measure accuracy, [analyze contracts](choose-and-analyze.md#analyze-one-contract-with-cu)
with `contract_review_v1` instead of `prebuilt-contract`. Compare results privately
against expected values on a fixed, representative validation set.

1. **Check missing fields before tuning.** Even on `Succeeded`, inspect the
   analysis response's `result.warnings[].code` and `target`. `HarmfulContentFiltered`
   indicates suppression; `HarmfulContentDetected` calls for human review.
   Annotate-only guardrails on the model deployment require approval.
2. **Change one thing at a time.** Refine a description or method, then compare
   per-field accuracy, coverage, confidence and grounding without sharing values.
   For [model call counts and latency](https://learn.microsoft.com/azure/ai-services/content-understanding/how-to/retrieve-diagnostics),
   send `x-ms-diagnostics: true` on each GA result GET and look for `LLMStats` in `result.infos`.
3. **Add examples if needed.** For document `extract` and `classify` fields,
   label samples in [CU Studio](../foundry-tools/storage-and-studio.md) and
   rebuild. Labels don't train `generate` fields.

The API represents labeled samples as `knowledgeSources` of kind `labeledData`
(`containerUrl`, `prefix`, `fileListPath`). GA uses them at analysis time.
With `2026-06-01-preview`, training distills patterns from the samples into
the analyzer. These trained analyzers incur the advanced contextualization rate.

## Manage analyzers

- **Version:** Use a new ID such as `contract_review_v2` and switch only after
  it matches or beats the prior version. Use ASCII letters, digits and underscores
  for CLI IDs. CLI create never replaces an analyzer; REST supports `allowReplace`.
- **Limits:** Check the [current service quotas and limits](https://learn.microsoft.com/azure/ai-services/content-understanding/service-limits).
  The category limit across all `classify` fields is separate from the limit
  on `config.contentCategories` for routing.
- **Copy across resources:** Call `:grantCopyAuthorization` on the **source**,
  then `:copy` on the **target** before `expiresAt` (the reverse of Document Intelligence).
- **Delete:** With approval, use `DELETE` on the analyzer path. CU Owner can
  delete analyzers; CU Contributor cannot.

Sources (retrieved 2026-12-21): [CU Studio quickstart](https://learn.microsoft.com/azure/ai-services/content-understanding/quickstart/content-understanding-studio) ·
[CLI usage](https://github.com/Azure/azure-dev/blob/main/cli/azd/extensions/azure.ai.content-understanding/docs/usage.md#create-a-custom-analyzer) ·
[Analyzer improvement](https://learn.microsoft.com/azure/ai-services/content-understanding/document/analyzer-improvement) ·
[Best practices](https://learn.microsoft.com/azure/ai-services/content-understanding/concepts/best-practices) ·
[Analyzer reference](https://learn.microsoft.com/azure/ai-services/content-understanding/concepts/analyzer-reference) ·
[Guardrails](https://learn.microsoft.com/azure/ai-services/content-understanding/concepts/guardrails) ·
[Migrate preview to GA](https://learn.microsoft.com/azure/ai-services/content-understanding/how-to/migration-preview-to-ga)
