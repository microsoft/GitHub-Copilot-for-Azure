# Query-shape lint and approved-runner results

These helpers prepare and analyze a test that the user approves and runs with their own approved runner. The skill ships no load generator or runner definition, and nothing here sends Search traffic, provisions resources or changes permissions. Run from the skill root and write outputs to the user's private folder with `--out`.

## Query-shape lint

Lint sanitized shapes before benchmarking; the benchmark must use the shapes you will ship. Supply only aliases and structure, not customer query text if it is sensitive.

```json
{
  "schema_version": 1,
  "queries": [
    { "id": "contains-color", "search": "/.*red.*/", "query_type": "full", "top": 20, "skip": 0, "count": true },
    { "id": "page-200", "search": "jacket", "skip": 4000, "count": true, "filter": "department eq 'x'", "orderby": "price desc" }
  ],
  "index": { "fields": [ { "name": "id", "key": true }, { "name": "department", "filterable": true },
    { "name": "price", "filterable": true, "sortable": true }, { "name": "vendor", "filterable": true, "facetable": true } ] }
}
```

```bash
node ./workflows/capacity/scripts/lint.mjs "$HOME/private/capacity/query-shapes.json" --out "$HOME/private/capacity"
```

```powershell
node .\workflows\capacity\scripts\lint.mjs "$HOME\private\capacity\query-shapes.json" --out "$HOME\private\capacity"
```

| Rule | Severity | Basis |
|---|---|---|
| `regex`, `wildcard` (leading or infix, full syntax) | high | Partial-term searches scan the index; wildcard and regex expansions cap at 1,000 ([performance tips](https://learn.microsoft.com/azure/search/search-performance-tips), [limits](https://learn.microsoft.com/azure/search/search-limits-quotas-capacity#api-request-limits)). Prefer trailing prefixes, n-gram analyzer fields on short "contains" fields, or exact filters. |
| `pattern_length` | error | Prefix and regex terms are limited to 1,000 characters. |
| `skip_limit` (> 100,000), `deep_skip` (≥ 1,000) | error, medium | `$skip` max is 100,000; high values add latency. Page with a sort plus a range filter on a unique key ([paging](https://learn.microsoft.com/azure/search/search-pagination-page-layout#paging-through-a-large-number-of-results)). |
| `count_every_page` | low | The total doesn't change between pages; request it on page one. |
| `unused_attributes` | medium | Filterable, sortable or facetable fields not used by sampled filters, sorts or facets; these attributes can quadruple storage. Removing them needs a rebuild, so confirm with the full query set first. Only top-level names are matched. |

`benchmark_ready` is false while error or high findings remain. Output lists aliases and rules, never query text.

## Bring in results from an approved runner

The operator runs the replay schedule (from `replay.mjs --dry-run`) on an approved runner such as [Azure Load Testing](https://learn.microsoft.com/azure/app-testing/load-testing/overview-what-is-azure-load-testing), against an allowlisted isolated test index, and owns the spend budget and cleanup. Azure Load Testing [exports per-engine CSVs](https://learn.microsoft.com/azure/app-testing/load-testing/how-to-export-test-results); compute the counts and percentiles below from those raw samples in the private folder, then write one evaluate repeat per phase and repeat number. See the [evaluate contract](decision.md#evaluate-imported-results).

| Repeat field | How to derive it |
|---|---|
| `comparison_id`, `phase`, `repeat` | The frozen run configuration alias, phase name and repeat number from the replay plan. Never reuse a repeat from another comparison. |
| `scheduled_requests` | Planned queries for that repeat from the dry run, not what was sent. |
| `dispatched_requests`, `completed_requests`, `successful_requests` | Original query requests sent, finished and successful (retries excluded). Dropped arrivals make `dispatched < scheduled`, which invalidates the repeat. |
| `duration_seconds`, `generator_ok` | Measured phase duration; `false` if the generator saturated, lagged, dropped arrivals or stopped early. |
| `p95_ms`, `p99_ms`, `first_request_after_idle_ms` | Nearest-rank percentiles from successful samples only; blank or failed samples are not zero. |
| `recall_at_10` | From labelled queries in the same comparison. |
| Mixed: `scheduled_write_requests`, `dispatched_write_requests` | Planned and sent index requests; any shortfall invalidates the repeat. |
| Mixed: `scheduled_documents`, `successful_documents`, `failed_documents` | Documents carried by the dispatched writes, and per-item outcomes from index responses (a 200 or 207 response can contain failed items). Successful plus failed must equal `scheduled_documents`, otherwise the repeat is invalid. Never infer outcomes from request status or batch size. |
| Mixed: `freshness_minutes`, `freshness_comparison_id` | Write-to-searchable delay measured in this run; freshness from another comparison is ignored. |

The evaluator derives ingestion throughput and the indexing failure fraction from item counts and rejects pre-computed values. Keep raw CSVs, identifiers, queries, responses and headers in the private folder; never copy them into fixtures, issues or remote evaluations.