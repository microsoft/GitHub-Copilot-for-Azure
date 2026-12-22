# Content Understanding setup: surfaces, API versions, endpoints and model defaults

For Azure Content Understanding (CU) in Foundry Tools. See
[custom analyzers](custom-analyzers.md), [diagnostics](diagnostics.md),
[access and roles](../foundry-tools/access-and-roles.md),
[private networking](../foundry-tools/private-network.md) and
[data handling](../foundry-tools/data-handling.md). Foundry IQ ingestion that
uses CU belongs to `foundry-iq`.

## Surfaces and versions

| Surface | Use for |
|---|---|
| [CU CLI (`azd ai cu`), REST API or SDK](choose-and-analyze.md) | Try an analyzer from the terminal (CLI preview) or integrate it into an app (GA API) |
| Content Understanding Studio (`https://contentunderstanding.ai.azure.com`) | GA and preview; custom analyzer authoring, labeling, testing |
| Microsoft Foundry (new) portal CU playground | Preview API only, partial analyzer catalog; no custom analyzer authoring or labeling |
| Foundry (classic) | No longer a CU experience (deprecated July 15, 2026) |

- GA REST API `2025-11-01` is the default for production. Use
  `2026-06-01-preview` only for preview features: agentic mode
  (`config.workflow`), synchronous read/layout, signature detection, document
  metadata, layout-based classification and segmentation, training that
  distills labeled samples, automatic diagnostics.
- Pin the same `api-version` on create, analyze and every poll.

## Resource, endpoint and calls

- CU needs a Microsoft Foundry resource in a [supported region](https://learn.microsoft.com/azure/ai-services/content-understanding/language-region-support).
  Learn samples use both `https://<name>.services.ai.azure.com/` and
  `https://<name>.cognitiveservices.azure.com/`; use the resource's custom
  subdomain endpoint, not a project endpoint.
- Prefer Microsoft Entra ID with scope `https://cognitiveservices.azure.com/.default`
  and a CU role on the resource. REST and SDKs also accept resource keys.
  Since `0.1.1-preview`, [CLI data-plane commands](https://github.com/Azure/azure-dev/blob/main/cli/azd/extensions/azure.ai.content-understanding/docs/usage.md#connect-to-microsoft-foundry-and-check-setup)
  accept `CU_API_KEY` only from the process environment. Never save it in `azd` configuration.
- A custom analyzer has no separate endpoint. Create it, then call
  `POST {endpoint}/contentunderstanding/analyzers/{analyzerId}:analyze?api-version=2025-11-01`
  (URL input; GA accepts one input) or `:analyzeBinary` (file bytes). Both
  return `202`. Poll the returned `Operation-Location`
  (`GET {endpoint}/contentunderstanding/analyzerResults/{resultId}` with the
  same auth and API version) until `Succeeded` or a terminal error. Results
  are kept up to 24 hours.

## Model deployments and defaults

- Generative steps run on **your** model deployments; their tokens are billed
  there and their deployment type affects where processing happens.
- Inspect `models` and `supportedModels` with `azd ai cu analyzer show <analyzer-id>`
  or `GET` on the analyzer. Map the model names or prebuilt aliases (such as
  `prebuilt-analyzer-completion`) to compatible **deployment names** in
  `modelDeployments`.
- Check defaults below before changing them. `:analyze` accepts per-request
  `modelDeployments`; `:analyzeBinary` uses resource defaults. Change shared
  defaults only after approval, in Studio or with `PATCH` on the defaults URL
  (`application/merge-patch+json`).
- `prebuilt-read`, `prebuilt-layout` and `prebuilt-digitalParse` need no language or embedding model.
  Learn conflict: the model deployment page says CU "requires a chat completion
  model and an embeddings model", while the read/layout pages need neither.
- A deployment on another resource is referenced as
  `{ConnectionName}/{DeploymentName}`; with managed identity the CU resource
  identity needs Cognitive Services User on that resource, and key auth needs
  public network access on it.

## Read-only checks

| Check | Azure MCP (if enabled) | Without MCP |
|---|---|---|
| Resource kind, region, endpoint | `foundryextensions_resource_get` | `az cognitiveservices account show -n <name> -g <rg> --query "{kind:kind, location:location, endpoint:properties.endpoint}"` |
| Model deployments | `foundryextensions_openai_models-list` | `az cognitiveservices account deployment list -n <name> -g <rg> --query "[].{name:name, model:properties.model.name, sku:sku.name}" -o table` |
| CU defaults | none | `azd ai cu defaults show` or `GET {endpoint}/contentunderstanding/defaults?api-version=2025-11-01` with an Entra token |

Sources (retrieved 2026-11-18): [CU overview](https://learn.microsoft.com/azure/ai-services/content-understanding/overview) ·
[Foundry vs CU Studio](https://learn.microsoft.com/azure/ai-services/content-understanding/foundry-vs-content-understanding-studio) ·
[Models and deployments](https://learn.microsoft.com/azure/ai-services/content-understanding/concepts/models-deployments) ·
[CU REST quickstart](https://learn.microsoft.com/azure/ai-services/content-understanding/quickstart/use-rest-api) ·
[Service limits](https://learn.microsoft.com/azure/ai-services/content-understanding/service-limits)
