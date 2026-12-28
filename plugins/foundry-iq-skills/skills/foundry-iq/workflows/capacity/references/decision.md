# Candidates, deployability and evaluation

Plan inputs other than candidates are in the [workload model](workload.md). Command examples run from the skill root; add `--out <folder>` to save results.

```bash
node ./workflows/capacity/scripts/advise.mjs evaluate "$HOME/private/capacity/evaluate-input.json" --out "$HOME/private/capacity"
```

```powershell
node .\workflows\capacity\scripts\advise.mjs evaluate "$HOME\private\capacity\evaluate-input.json" --out "$HOME\private\capacity"
```

## Candidates (`plan`)

| Field | Meaning |
|---|---|
| `id`, `model` | Unique alias; `dedicated` or `serverless`. |
| `tier` (Dedicated) | `basic`, `s1`, `s2`, `s3`, `s3hd`, `l1` or `l2`. Loads the verified limits table and enumerates every valid partition × replica pair within the tier's search-unit cap. |
| `storage_gb_per_partition`, `vector_gb_per_partition` | Overrides for services created before May 17, 2024 or regions without higher limits (Israel Central, Qatar Central, Spain Central, South India). |
| `minimum_replicas`, `topologies` | Optional explicit floor and `{partitions, replicas}` list. With a `tier`, pairs outside its partition counts, replica maximum or search-unit cap are listed in `rejected_topologies` and never used; without a tier the limits are unverified and the option stays inconclusive (`tier_limits_verified`). The derived SLA floor still applies. |
| `region_tier_supported` | Tier offered in the region per [region support](https://learn.microsoft.com/azure/search/search-region-support). `region_ok` is a deprecated alias. |
| `region`, `capacity_confirmed`, `capacity_evidence` | `true` counts only with `capacity_evidence` `{region, tier, reference, checked_on, search_units?}` matching the candidate's `region` and `tier` (and covering the topology when `search_units` is given); otherwise it stays unconfirmed. Quota alone is not capacity. Use `false` for a high-demand region footnote or a failed create; the option is then excluded in that region. |
| `features_ok`, `object_limits_ok` | Operator attestations for security, network, feature fit and object limits the advisor doesn't check. It checks index count, per-index size and, when `document_count` is given, the per-index document limit (24 billion Basic–S3, 2 billion S3 HD, 288/576 billion L1/L2). |
| `availability_ok` (Serverless) | Optional; false excludes. |
| `cu_hours_per_month` or `cu_hours_per_query` (Serverless) | Monthly CU-hours, or CU-hours per search request (the `x-ms-azs-compute-units-consumed` header) multiplied by monthly volume. Label each in `usage_provenance` (`measured`, `supplied`, `assumed`); the estimate takes the weaker of that label and the volume basis. Learn publishes no workload conversion. Without either field, the plan applies Learn's example header value (0.000066667 CU-hours per request) labeled `assumed`, reported in `serverless_cost.cu_conversion` with its source. |

The verified limits table (`scripts/limits.mjs`) records its Learn sources and check date (2026-12-21) in `limits_source`. Partition counts follow the published combinations (1, 2, 3, 4, 6, 12; Basic and S3 HD up to 3), replicas up to 12 (Basic 3), and search units up to 36 (Basic 9). Re-verify [service limits](https://learn.microsoft.com/azure/search/search-limits-quotas-capacity) when the date is stale.

Each row reports `status` (`eligible`, `inconclusive`, `excluded`), `reasons`, `deployability` (`confirmed`, `unconfirmed`, `blocked`), the starting `topology` (fewest search units, then fewest partitions; the cheapest at one SU rate), `valid_topologies`, up to eight `topology_options` and `monthly_cost` with `monthly_cost_basis` (`list_price` for Dedicated SUs; the usage label for Serverless compute and storage; null when the price region differs from the candidate `region`). Serverless rows add `serverless_cost`: published CU-hour and GB-month rates, storage cost, monthly search requests (`daily_requests` volume, or the target sustained all month as an upper bound), the CU conversion used, estimated CU-hours, `active_index_cu` (`not_modeled` unless monthly CU-hours are supplied: Learn bills an index's size-based compute while it stays active, 10 minutes after its last request, but publishes no rate) and `break_even`, the CU-hours per month and per request at which Serverless matches each priced Dedicated option. With `requirements.monthly_budget`, a Dedicated option over budget is excluded; a Serverless estimate over budget is excluded only when its usage is measured and otherwise stays inconclusive. Unmeasured Serverless usage always adds the `serverless_cu_usage` gap. When demand sources disagree, `high_case` re-qualifies each option at the high end of the bracket. A starting topology is a test candidate, not an estimated throughput. Changing between Serverless and Dedicated, or to or from S3 HD, L1 or L2, needs a new service and reindexing; account for dual running, cutover and rollback.

## Plan output

`confidence`, `demand`, `ingestion`, `corpus`, `availability`, `limits_source`, `pricing`, `candidates`, `replay_draft` (smoke, staircase, acceptance and, unless writes are zero, a mixed phase carrying write requests; set caps before use), `next_experiment` and `handoff` (`advisor_ran`, `decision: plan_only`, `inputs` grouped measured/supplied/assumed/unknown, `options_to_test` (cheapest first), `not_yet_qualified`, `rejected`, `cost_range`, ordered `evidence_gaps`). Present `options_to_test` as options, never a recommendation.

## Evaluate imported results

Use `evidence: "imported_aggregate"`, a three-letter `currency`, a `comparison_id` for the frozen benchmark configuration and a `cost_basis_id` for comparable prices. Copy `comparison_id` onto every candidate and repeat, and `cost_basis_id` onto each priced candidate. `synthetic_summary_only` is reserved for invented rows and is never service evidence.

- `requirements`: `peak_offered_qps`, `headroom_fraction`, `availability` (`read` or `read_write`); the agreed acceptance envelope `max_p95_ms` or `max_p99_ms`, `max_error_fraction_inclusive` (0–1) and `min_duration_seconds` (required for imported evidence); optional limits `max_first_request_after_idle_ms`, `min_recall_at_10` (0–1), `max_freshness_minutes`, `min_ingest_docs_per_second`, `max_indexing_failure_fraction` (0–1), `monthly_budget`. `required_repeats` defaults to 3 and must be at least 2 for imported evidence. `mixed_required`, freshness or either ingestion limit adds mixed repeats; `spike_offered_qps` adds a spike repeat; the cold limit adds one `idle_to_peak` repeat.
- Candidates: `id`, `eligible`, `availability_ok`, optional `capacity_confirmed` with `capacity_evidence`, price, and `repeats` built as the [runner guide](runner.md#bring-in-results-from-an-approved-runner) describes. Each repeat has `phase`, `repeat`, `generator_ok`, `duration_seconds`, counts `scheduled_requests`, `dispatched_requests`, `completed_requests`, `successful_requests` (original requests, not retries), `p95_ms`, `p99_ms`, `recall_at_10`, plus `first_request_after_idle_ms` (cold); mixed repeats add `scheduled_write_requests`, `dispatched_write_requests`, `scheduled_documents` (documents carried by the dispatched writes), `successful_documents`, `failed_documents`, `freshness_minutes` and `freshness_comparison_id`. A mixed repeat is invalid unless successful plus failed documents equals `scheduled_documents`. `min_duration_seconds` applies to acceptance and mixed repeats only. Compute quantiles from samples, never by averaging percentiles.
- Cost is `monthly_total`, or `monthly_cost` `{low, high}`; omit if unknown. A range must sit wholly inside a budget to prove affordability.

Lost arrivals, unpaced writes, zero successes or a repeat shorter than `min_duration_seconds` are invalid; fewer than 100 successful samples (20 when only P95 is gated) is inconclusive; successful throughput below target × (1 − allowed error fraction) fails. A clear cost winner is `simulated_winner` for synthetic rows, `benchmark_winner` (`winner` set, `recommendation` null) for imported evidence without confirmed capacity, and `recommend` only for imported evidence with confirmed capacity; unresolved cheaper or unpriced options, equal prices (`cost_tie`) and overlapping ranges (`cost_overlap`) are reported instead. `break_even` stays null. `confidence` is `measured` only for an imported winner; synthetic evidence is `assumed`. When nothing qualifies, `next_experiment` names the failed gate to measure first and the affected candidates, and lists options that failed only on budget. A benchmark winner's next step starts with a capacity check.

## Price and report

- **Dedicated:** replicas × partitions × hourly SU rate × hours for each topology interval, including scale lead time; keep the SLA floor.
- **Serverless:** CU-hours × CU rate plus average GB-months × storage rate. Serverless always has a published price: without usage, quote both rates, the storage cost, the assumed estimate with its conversion source, and the break-even against Dedicated, never "no price". Replace an assumed per-request figure with measured CU-hours weighted to the real weekday, weekend, idle and ingestion schedule. See [Serverless cost optimization](https://learn.microsoft.com/azure/search/serverless-cost-optimization).
- Price on the same horizon, region, currency and rate date. Add semantic ranker, retrieval, model, enrichment, monitoring and network charges once. Separate one-time build or migration cost. Divide by successful requests only at the matching boundary. The plan's Serverless `break_even` is a price threshold, not a performance result; in evaluate, report a traffic break-even only where passing cost ranges measured at several traffic levels cross.

Report with the [capacity handoff](../capacity.md#capacity-handoff). Attribute the bottleneck (Search, model quota, remote connector or generator) only from evidence, not from a single status or average.
