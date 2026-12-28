# Workload model for `advise.mjs plan`

Run from the skill root. All scripts need Node.js 22+, no dependencies, credentials or Azure calls. Pass a file or `-` for stdin and `--out <folder>` to save `plan.json` in a folder the user chose. Exit `0` means the analysis ran; exit `2` means invalid input and names the field without echoing values.

```bash
node ./workflows/capacity/scripts/advise.mjs plan "$HOME/private/capacity/plan-input.json" --out "$HOME/private/capacity"
cat plan-input.json | node ./workflows/capacity/scripts/advise.mjs plan -
```

```powershell
node .\workflows\capacity\scripts\advise.mjs plan "$HOME\private\capacity\plan-input.json" --out "$HOME\private\capacity"
Get-Content plan-input.json -Raw | node .\workflows\capacity\scripts\advise.mjs plan -
```

Inputs require `schema_version: 1` and `operation` (`index_query` or `kb_retrieve`). Numbers are plain numbers in the stated units; null or omitted means unknown. Use short invented lowercase aliases, never resource names.

## Provenance

Add a `provenance` object beside `workload`, `corpus` and `ingestion` fields, mapping a field name to `measured` (telemetry or a test), `supplied` (stated by the user, not measured) or `assumed` (a planning guess). Unlabeled values count as **assumed**. The plan's `confidence` is `modeled` only when every decision input is measured or supplied; otherwise `assumed`. A plan is never `measured`.

## Demand (`workload`)

The advisor keeps every source and reports `demand.sources`, `bracket_qps`, `target_bracket_qps` and `sources_disagree` (non-overlapping ranges):

| Source | Fields | Rate |
|---|---|---|
| Peak rate | `peak_offered_qps` | As stated at the operation boundary. |
| Users | `daily_requests`, or `users × active_fraction × turns_per_active_user × requests_per_turn`; with `active_hours`, `peak_factor` | daily ÷ (active_hours × 3600) × peak_factor |
| Concurrency | `concurrency.in_flight`, `response_ms_low`, `response_ms_high` | in_flight ÷ response seconds, as a range. With only `response_ms_high` (for example the latency target) it is a lower bound and the bracket stays open; never invent a response time |

The target uses the peak rate, else the users estimate, × (1 + `headroom_fraction`). `growth_factor` gives the projected target. `burst_qps`, `mean_response_ms` (in-flight estimate) and retrieve fan-out (`local_search_ops_per_retrieve`, `remote_ops_per_retrieve`) are reported separately; fan-out never raises the KB replay rate. When sources disagree or the peak is assumed, the first evidence gap is measuring the peak rate.

## Ingestion (`ingestion`)

`docs_per_second`, `requests_per_second`, `docs_per_request` (any two derive the third; the derived value takes the weaker provenance of the two), `burst_seconds`, `retries_deduplicated` (true only when failed attempts and retries are removed). "Writes" in source telemetry are ambiguous: resolve them to unique documents/s and index requests/s before use. Set both rates to `0` for a read-only corpus. A batch over 1,000 documents is rejected ([API request limits](https://learn.microsoft.com/azure/search/search-limits-quotas-capacity#api-request-limits)). Unknown or non-deduplicated writes add an `ingestion_rate` gap; known writes put write requests into the mixed replay phase.

## Corpus and indexes

`corpus.storage_gb` and `corpus.vector_gb` are measured index sizes (`storageSize`, `vectorIndexSize`), not source data. Use `0` vectors for text-only. Optional `corpus.vectors` (`count`, `dimensions` ≤ 4,096, `bytes_per_dimension`) gives a raw lower bound when no vector size was measured; it excludes graph overhead.

For several indexes, list `indexes[]` with `id`, `storage_gb`, `vector_gb`, `query_share` and `ingest_share` (fractions of totals). Serverless limits apply **per index** (10 GB, 3 GB vectors, 50 queries/s, 5 index requests/s); a split across indexes can make Serverless eligible when one combined index would not. Missing shares are unknown unless the whole load fits one index's cap. Dedicated checks total storage, tier index counts and the per-index maximum size for S2, S3 and S3 HD.

## Requirements and pricing

`requirements.availability_sla`: `"read"` (2 replicas, queries only) or `"read_write"` (3 replicas, queries and indexing) sets the Dedicated replica floor from the SLA the customer needs; `true` derives it (2 for reads; 3 when writes are present or unknown), `false` means 1, null leaves it unknown. Serverless has a built-in read/write SLA.

`pricing` (output of `prices.mjs`, or supplied): `currency`, `source` (`azure_retail_prices_api`, `price_sheet`, `negotiated`, `user_supplied`), `retrieved_on` (YYYY-MM-DD), `region`, `rates` keyed by tier (per SU-hour) plus `serverless_cu_hour` and `serverless_storage_gb_month`, and optional `hours_per_month` (730 is assumed and labelled). `requirements.monthly_budget` gates options in the plan. Serverless compute needs `cu_hours_per_month` or `cu_hours_per_query` on the candidate (see [decision.md](decision.md)); storage is priced from the index size. Costs are list estimates for the starting topology, not proof of fit.

```bash
node ./workflows/capacity/scripts/prices.mjs --lookup eastus2 USD --out "$HOME/private/capacity"
node ./workflows/capacity/scripts/prices.mjs --offline "$HOME/private/capacity/negotiated.json"
```

`--lookup` reads the public [Retail Prices API](https://learn.microsoft.com/rest/api/cost-management/retail-prices/azure-retail-prices) (no sign-in). If it fails, use `--offline` with a dated price sheet. Retail prices exclude negotiated, reserved and savings-plan rates.

## Example

```json
{
  "schema_version": 1, "operation": "index_query",
  "workload": { "peak_offered_qps": 40, "headroom_fraction": 0.5,
    "concurrency": { "in_flight": 60, "response_ms_low": 300, "response_ms_high": 2000 },
    "provenance": { "peak_offered_qps": "measured", "headroom_fraction": "supplied" } },
  "ingestion": { "docs_per_second": 400, "docs_per_request": 500, "burst_seconds": 120,
    "retries_deduplicated": true, "provenance": { "docs_per_second": "measured", "docs_per_request": "measured", "burst_seconds": "measured" } },
  "corpus": { "storage_gb": 18, "vector_gb": 0, "provenance": { "storage_gb": "measured", "vector_gb": "measured" } },
  "indexes": [ { "id": "east", "storage_gb": 9, "vector_gb": 0, "query_share": 0.5, "ingest_share": 0.5 },
               { "id": "west", "storage_gb": 9, "vector_gb": 0, "query_share": 0.5, "ingest_share": 0.5 } ],
  "requirements": { "availability_sla": true },
  "candidates": [ { "id": "s1", "model": "dedicated", "tier": "s1", "region_tier_supported": true,
    "features_ok": true, "object_limits_ok": true },
    { "id": "serverless", "model": "serverless", "region_tier_supported": true, "features_ok": true, "object_limits_ok": true } ]
}
```

The demand sources bracket 30–200 queries/s and overlap, so the measured peak (40, target 60) is used and the bracket is reported. Confidence is `modeled`. S1 starts at 1P×3R (SLA with writes). Serverless stays eligible because each index carries 30 queries/s and 0.4 index requests/s, within its per-index caps. Both remain options to test; the first gap is confirming region capacity.
