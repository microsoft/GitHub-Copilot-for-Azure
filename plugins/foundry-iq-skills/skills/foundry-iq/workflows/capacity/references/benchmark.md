# Benchmark protocol and dry run

The workflow generates an offline plan and analyzes sanitized aggregates. It
does not launch a runner, provision Azure, grant access, or send live traffic.
Use [replay.mjs](../scripts/replay.mjs) to check schedule arithmetic before
an operator reviews it. `--mock` is only an in-process simulation with
scripted results, not a paced workload or performance measurement.

Run from the skill root:

```bash
node ./workflows/capacity/scripts/replay.mjs --dry-run "$HOME/private/replay.json"
```

```powershell
node .\workflows\capacity\scripts\replay.mjs --dry-run "$HOME\private\replay.json"
```

Example `replay.json` (a plan, not authorization):

```json
{
  "schema_version": 1,
  "operation": "index_query",
  "target_alias": "isolated-test",
  "currency": "USD",
  "caps": {
    "max_qps": 39, "max_duration_seconds": 5400, "max_in_flight": 40,
    "max_requests": 210600, "max_write_requests": 5400, "max_attempts": 216000, "max_spend": 0
  },
  "phases": [
    {"name": "acceptance", "offered_qps": 39, "duration_seconds": 900, "repeats": 3},
    {"name": "mixed", "offered_qps": 39, "duration_seconds": 900, "repeats": 3,
     "write_requests_per_second": 2, "docs_per_request": 500}
  ]
}
```

The output includes each phase, planned duration, scheduled queries, scheduled
write requests and documents, and zero outbound requests. All numeric caps are
required: duration includes `idle_before_seconds` (required for
`idle_to_peak`), `max_requests` bounds query arrivals, `max_write_requests`
bounds index requests, and `max_attempts` is a total cap covering both
(including retries, not a retry count). A `mixed` phase must schedule writes
(`write_requests_per_second` > 0 and `docs_per_request` ≤ 1,000); otherwise
resolve the ingestion rate first. `max_spend` is an operator-entered envelope,
not a computed Azure bill; zero means no approval to spend. Use `--mock`
instead of `--dry-run` only with one phase and repeat, at most 1,000 scheduled
arrivals. Add `mock.timeout_ms`, `mock.stop_after_consecutive_failures`,
optional `mock.cancel_after_ms`, and `mock.responses`: one list of one or
two attempts per scheduled arrival. Attempts have `outcome` (`ok`, `partial`,
`429`, `503`, `timeout` or `unauthorized`), `latency_ms`, and optional
`retry_after_ms`. The virtual simulation covers bounded counts, retry delay,
logical failure, drops and termination without endpoints or credentials.

## Benchmark design

Freeze corpus/index and schema, vector tuning, permissions, model deployment,
API version, region/client placement, cache state, top/k, query weights,
tenant skew, seed, retry policy and ingestion schedule. Check relevance on
labeled queries; faster but less relevant is not a pass. Run an index-only
control beside a KB benchmark to separate Search, models and remote sources.
Keep model and external source limits separate; do not scale Search just
because a dependency emits a 429.

| Phase | Starting schedule (adapt to evidence and caps) | Evidence |
|---|---|---|
| Smoke/warm-up | Verify identity and correctness at 1 QPS; warm 2 minutes. | Correct response and usable traces. Do not mix warm-up with acceptance samples. |
| Staircase | 25%, 50%, 75%, 100% of sustained peak, 5 minutes each. | Delivered load and tail by step; no extrapolated maximum. |
| Acceptance | Hold headroom target 15 minutes, three repeats per finalist. | Each repeat's offered/successful load, errors and latency. More samples may be needed for stable percentiles. |
| Spike/recovery | Approved burst, then return to normal. | Error, backlog and recovery time separately. |
| Idle to peak | Isolated index, no reads/writes beyond verified inactivity window. | First request, first minute and warm latency separately. |
| Mixed | Repeat acceptance while approved representative ingestion runs. | Query tail, index freshness and partial failures. |
| Optional growth/soak | Future traffic and corpus or a bounded longer hold. | Forecast evidence separate from extrapolation and current evidence. |

Use open-loop arrivals, monotonic clocks, bounded concurrency and queue depth.
Record scheduled, dispatched, completed, successful, dropped, retried and
timed-out requests and per-attempt 429/503 and Retry-After. A logically partial
KB 200 is a failure if it lacks required results. Honor Retry-After and keep
retry load and remote model calls separate from original offered traffic. If
the generator lags, saturates, drops arrivals or fails to drain cleanly,
invalidate that step. Compute P95/P99 from samples or mergeable histograms;
don't average percentiles or derive them from an average. Use client and
service timings separately. Where evidence is sparse, report counts and
uncertainty rather than declaring success.

## Approved external runner

The skill ships no runner. Lint query shapes and bring results in with the
[runner guide](runner.md). Prefer
[Azure Load Testing](https://learn.microsoft.com/azure/app-testing/load-testing/overview-what-is-azure-load-testing)
or an existing organizational harness that meets this protocol, and treat the
spend budget as an operator-owned preflight estimate unless the runner can
enforce a hard stop. Confirm it reproduces the selected index-query or
KB-retrieve request, identity, open-loop pace and diagnostics; a test plan is
not authorization or proof of KB support.

Before any external execution, show the allowlisted isolated test target,
environment/region, data classification and fixed operation, schedule and
request/attempt/concurrency/duration caps, max cost (including dependencies),
stop thresholds and cleanup owner. Obtain scoped consent and reconfirm any
expansion. Do not infer consent for production, ingestion, provisioning,
permission changes or cleanup. Use Entra through approved tooling, fixed
operations/hosts, no redirects carrying credentials, and no credentials in
arguments, prompts or output. Stay offline if hard spend cannot be bounded.

Abort on unauthorized targets, auth failures, exhausted caps, an unhealthy
generator, operator cancellation or sustained excess failures (for example
over 2% in two consecutive 30-second windows with enough samples). This
safety stop is separate from the acceptance limit. Account for billing and
monitoring lag with conservative request caps. Close clients, record aborted
phases as invalid, and clean up only approved run-owned assets.

In the local environment, convert per-engine results into the
[advisor format](decision.md#evaluate-imported-results) as the runner guide describes. Check matching
scenario and price-basis aliases, the original request boundary and phase
validity before evaluating. Keep raw samples, identifiers, queries,
responses, headers, rate agreements and customer documents private; do not
copy them into a skill fixture, issue or remote evaluation.
