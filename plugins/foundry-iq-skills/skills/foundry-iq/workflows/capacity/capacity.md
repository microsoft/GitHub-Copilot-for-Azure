# Capacity planning

Use for Azure AI Search and Foundry IQ workload sizing, Serverless versus Dedicated, or a knowledge-base performance benchmark. Resolve active failures first; a relevance-only benchmark is not a capacity test.

## Evidence gate (applies to every turn)

- **Never name a recommended tier or topology before [advise.mjs](scripts/advise.mjs) `plan` has run** on the user's inputs. Before that, give option brackets (for example "S1 or S2, 1–2 partitions, ≥3 replicas for an SLA with writes"), the assumptions and the missing evidence.
- At the start, ask once for approval to run the bundled offline Node.js scripts (no Azure calls). If running a script outside the working directory is blocked, pipe the JSON through stdin (`... advise.mjs plan -`) or copy the skill's `workflows/capacity/scripts` folder into the artifact folder and run it there. If scripts stay blocked, state **"advisor not run"** and keep brackets; never size by hand.
- Label every recommendation **measured** (passed imported runner evidence), **modeled** (advisor on measured or supplied inputs) or **assumed** (any assumed or synthetic input). Copy the advisor's `confidence`; don't upgrade it.
- Ask where to write artifacts (a private folder the user chooses) and pass `--out <folder>`; never default to an internal session folder.

## Procedure

1. **Discover.** Ask only for unknowns that could change the decision, in one message: response boundary (index query, KB retrieve or whole agent turn), peak offered rate and how it was measured, concurrency with response time, users and peak days, ingestion (documents/s, index requests/s, documents per request, burst duration, whether retries are deduplicated), index count and how documents and traffic split across indexes, corpus and vector plans, latency/error/relevance/freshness objectives, availability SLA, region and alternates, budget and artifact folder. Concurrency is not a rate (QPS ≈ in-flight ÷ response seconds); never invent a response time. Without a measured one, pass the latency target as `response_ms_high` for a lower bound. Keep every demand source so the advisor can bracket them. A file count is not an index size. For an existing service, reuse approved metadata, statistics, quota and representative telemetry. Use [context resolution](../../references/context-resolution.md), [limits](../../references/limits-and-capacity.md), [HTTP guidance](../../references/http-contract.md) and [API versions](../../references/api-version-policy.md) before any approved metadata reads.
2. **Model offline.** Build the input from the [workload model](references/workload.md) and [candidate contract](references/decision.md); record provenance for each value and use null for unknowns. Check [region support](https://learn.microsoft.com/azure/search/search-region-support): a high-demand footnote blocks new Dedicated services there, so set `capacity_confirmed: false` and add an alternative region. Otherwise leave capacity unconfirmed until the user confirms quota and capacity. Optionally fetch list prices with `prices.mjs --lookup <region>` (public price catalog) or use a supplied price file. Run `advise.mjs plan`. Present `handoff.options_to_test`, never a winner.
3. **Plan evidence collection.** Run the [query-shape lint](references/runner.md#query-shape-lint) on sanitized query shapes and fix high findings first. Edit `replay_draft` from the plan, preview it with [replay.mjs](scripts/replay.mjs) `--dry-run` and hand the schedule to the user's approved runner per the [benchmark protocol](references/benchmark.md) and [runner guide](references/runner.md). The skill ships no runner or generator. Keep an explicit replay rate at its stated API boundary: 20 KB retrieves/s with three Search operations per retrieve still replays 20 retrieves/s, not 60. Add no headroom unless the user requests it. Nothing here sends traffic; the user approves and runs the test with an approved external runner under the [shared safety rules](../../references/safety-and-idempotency.md).
4. **Decide.** Convert the runner's results into evaluate repeats per the [runner guide](references/runner.md#bring-in-results-from-an-approved-runner), with the agreed acceptance envelope, and run `advise.mjs evaluate`. Only `recommend` (imported, confirmed capacity) is deployable; `benchmark_winner` and `simulated_winner` are not. Report the least expensive demonstrated pass, an explicit tie or why a winner is unproven. Separate invalid load, exclusions, failed gates and missing measurements. Simulated or synthetic data never proves Azure performance or pricing.
5. **Hand off.** Use the capacity handoff below, then the [Operate / Next](../../references/output-contract.md) items for cleanup and owners. For predictable peaks measure Dedicated scaling lead time and schedule ahead; for spiky traffic validate elasticity or keep a reserve. Move ingestion out of peaks only if freshness permits. Reassess after workload, corpus, configuration or price changes.

## Capacity handoff

Fill these headings from the advisor's `handoff` object, in this order:

1. **Decision and confidence:** `plan_only`, `recommend` (deployable), `benchmark_winner` (capacity unconfirmed), `simulated_winner` (synthetic), tie or unproven, plus measured, modeled or assumed. Say "advisor not run" if applicable.
2. **Tested boundary:** operation, target rate and bracket, phases and repeats, or "nothing measured".
3. **Measured versus assumed:** the `inputs` lists.
4. **Options and rejections:** options to test with topology, deployability and cost; rejected and unqualified options with their reasons (per index for Serverless).
5. **Cost range:** low–high, currency, price source and date; list price unless negotiated.
6. **Next experiment:** the advisor's `next_experiment`, then the remaining evidence gaps as customer action items.

Keep raw query text, endpoints, credentials, production traces and customer content out of prompts and eval fixtures. Use sanitized aliases and aggregates in the user's private folder; share no customer data with a runner unless separately approved.
