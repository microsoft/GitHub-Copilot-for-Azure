import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { expect, it } from "vitest";
import { lint } from "../../../plugins/foundry-iq-skills/skills/foundry-iq/workflows/capacity/scripts/lint.mjs";
import { lookupPrices, offlinePrices } from "../../../plugins/foundry-iq-skills/skills/foundry-iq/workflows/capacity/scripts/prices.mjs";

const script = (name) => fileURLToPath(new URL(
  `../../../plugins/foundry-iq-skills/skills/foundry-iq/workflows/capacity/scripts/${name}.mjs`,
  import.meta.url,
));
const fixture = () => JSON.parse(readFileSync(new URL(
  "../../../evals/foundry-iq-skills/foundry-iq/fixture/capacity/synthetic-results.json",
  import.meta.url,
), "utf8"));
const invoke = (mode, input, name = "advise") => spawnSync(process.execPath, [script(name), mode, "-"], {
  input: JSON.stringify(input),
  encoding: "utf8",
});
const run = (mode, input, name) => {
  const result = invoke(mode, input, name);
  if (result.status !== 0) throw new Error(result.stderr || String(result.error));
  return JSON.parse(result.stdout);
};
const row = (result, id) => result.candidates.find((candidate) => candidate.id === id);

it("derives demand, growth and search fan-out at the retrieve boundary (A01, A04)", () => {
  const input = {
    schema_version: 1, operation: "kb_retrieve", workload: {
      users: 10000, active_fraction: 0.4, turns_per_active_user: 15,
      requests_per_turn: 2, active_hours: 10, peak_factor: 5, headroom_fraction: 0.3,
      growth_factor: 1.5, local_search_ops_per_retrieve: 3, remote_ops_per_retrieve: 2,
    },
  };
  const { demand } = run("plan", input);
  expect(demand.daily_requests).toBe(120000);
  expect(demand.current_target_qps).toBeCloseTo(21.6667, 4);
  expect(demand.projected_target_qps).toBeCloseTo(32.5);
  input.workload.peak_offered_qps = 20;
  input.workload.headroom_fraction = 0;
  expect(run("plan", input).demand).toMatchObject({
    current_target_qps: 20, current_local_search_ops_per_second: 60, current_remote_ops_per_second: 40,
  });
});

it("preserves traffic shape and unknown inputs without inferring capacity (A02, A03)", () => {
  const plan = (active_hours) => run("plan", {
    schema_version: 1, operation: "index_query",
    workload: { daily_requests: 864000, active_hours, peak_factor: 1, headroom_fraction: 0 },
  });
  expect(plan(24).demand.current_target_qps).toBe(10);
  expect(plan(6).demand.current_target_qps).toBe(40);
  expect(plan(6).demand.projected_target_qps).toBeNull();
  expect(plan(null).demand.current_target_qps).toBeNull();
});

it("sizes on the stricter partition constraint and excludes unavailable Serverless (A08, A16)", () => {
  const result = run("plan", {
    schema_version: 1, operation: "index_query", workload: {},
    corpus: { storage_gb: 120, vector_gb: 21 },
    candidates: [
      { id: "s1", model: "dedicated", region_ok: true, features_ok: true, object_limits_ok: true,
        storage_gb_per_partition: 100, vector_gb_per_partition: 10, minimum_replicas: 3,
        topologies: [{ partitions: 2, replicas: 3 }, { partitions: 3, replicas: 2 },
          { partitions: 3, replicas: 3 }] },
      { id: "serverless", model: "serverless", region_ok: false, features_ok: true, object_limits_ok: true,
        availability_ok: true },
    ],
  });
  // Custom per-partition limits without a verified tier stay inconclusive.
  expect(row(result, "s1")).toMatchObject({
    status: "inconclusive", reasons: ["tier_limits_verified"], storage_partitions: 2, vector_partitions: 3,
    topology: { partitions: 3, replicas: 3 },
  });
  expect(row(result, "serverless")).toMatchObject({ status: "excluded" });
  expect(row(result, "serverless").reasons).toContain("region_tier_supported");
});

it("changes the 39 QPS decision only when the evidence or requirement changes (A05–A07, A20)", () => {
  const input = fixture();
  const first = invoke("evaluate", input);
  expect(first.status).toBe(0);
  expect(invoke("evaluate", input).stdout).toBe(first.stdout);
  const baseline = JSON.parse(first.stdout);
  expect(baseline).toMatchObject({ target_offered_qps: 39, winner: "s1-p1-r4", recommendation: null });
  expect(row(baseline, "s1-p1-r3")).toMatchObject({ status: "failed", highest_passing_offered_qps: 35 });
  expect(row(baseline, "serverless").reasons).toContain("first_request_after_idle_ms");
  input.candidates[1].first_request_after_idle_ms = null;
  const missing = run("evaluate", input);
  expect(missing).toMatchObject({ recommendation: null, cheapest_proven_pass: "s1-p1-r4", unresolved: ["serverless"] });
  expect(row(missing, "serverless").status).toBe("inconclusive");
  delete input.requirements.max_first_request_after_idle_ms;
  expect(run("evaluate", input).winner).toBe("serverless");
  input.requirements.monthly_budget = 800;
  expect(run("evaluate", input)).toMatchObject({ recommendation: null, decision: "no_qualifying_candidate" });
});

it("does not rank invalid load, reduced recall, unknown prices, or overlapping costs (A13, A14, A18)", () => {
  const input = fixture();
  const [cheap, serverless, finalist] = input.candidates;
  cheap.load_valid = false;
  serverless.recall_at_10 = 0.94;
  const failed = run("evaluate", input);
  expect(row(failed, cheap.id).status).toBe("invalid");
  expect(row(failed, serverless.id).reasons).toContain("recall_at_10");
  cheap.load_valid = true;
  serverless.recall_at_10 = 0.95;
  serverless.first_request_after_idle_ms = 900;
  serverless.monthly_total = null;
  expect(run("evaluate", input)).toMatchObject({ recommendation: null, unresolved: ["serverless"] });
  delete serverless.monthly_total;
  serverless.monthly_cost = { low: 875, high: 1010 };
  const overlap = run("evaluate", input);
  expect(overlap).toMatchObject({
    recommendation: null, decision: "cost_overlap",
  });
  expect(new Set(overlap.cost_contenders)).toEqual(new Set([serverless.id, finalist.id]));
});

it("rejects invalid units and does not echo supplied input on errors", () => {
  const input = fixture();
  input.requirements.headroom_fraction = "30% example-private-value";
  const result = invoke("evaluate", input);
  expect(result.status).toBe(2);
  expect(result.stderr).toContain("headroom_fraction");
  expect(result.stderr).not.toContain("example-private-value");
  expect(result.stdout).toBe("");
});

const scoped = { region: "centralus", tier: "s1", reference: "ops-ticket-17", checked_on: "2026-12-20" };
const importedInput = ({ operation = "index_query", peak = 30, headroom = 0.3, requirements = {}, candidate = {} } = {}) => {
  const target = peak * (1 + headroom);
  const sent = Math.round(target * 10);
  const repeat = (phase, n) => ({
    comparison_id: "same-snapshot", phase, repeat: n, duration_seconds: 10, generator_ok: true,
    scheduled_requests: sent, dispatched_requests: sent, completed_requests: sent, successful_requests: sent,
    p95_ms: 250, p99_ms: 500,
    ...(phase === "mixed" ? { scheduled_write_requests: 20, dispatched_write_requests: 20, scheduled_documents: 10000, successful_documents: 10000,
      failed_documents: 0, freshness_minutes: 10, freshness_comparison_id: "same-snapshot" } : {}),
  });
  return {
    schema_version: 1, evidence: "imported_aggregate", operation, currency: "USD",
    comparison_id: "same-snapshot", cost_basis_id: "same-prices",
    requirements: { availability: "read_write", peak_offered_qps: peak, headroom_fraction: headroom, required_repeats: 2,
      max_p95_ms: 300, max_error_fraction_inclusive: 0.01, min_duration_seconds: 10, max_freshness_minutes: 15, ...requirements },
    candidates: [{ id: "existing", comparison_id: "same-snapshot", eligible: true, availability_ok: true, tier: "s1",
      monthly_total: 900, cost_basis_id: "same-prices", region: "centralus", capacity_confirmed: true, capacity_evidence: scoped,
      repeats: [repeat("acceptance", 1), repeat("acceptance", 2), repeat("mixed", 1), repeat("mixed", 2)], ...candidate }],
  };
};

it("requires comparable, paced imported repeats at the requested boundary (A09, A13, A17)", () => {
  const input = importedInput({ operation: "kb_retrieve" });
  expect(run("evaluate", input)).toMatchObject({ decision: "recommend", recommendation: "existing", winner: "existing",
    confidence: "measured", target_offered_qps: 39 });
  const mixed = input.candidates[0].repeats[2];
  mixed.p95_ms = null;
  expect(row(run("evaluate", input), "existing")).toMatchObject({ status: "inconclusive", reasons: ["mixed:1:p95_ms"] });
  mixed.p95_ms = 250;
  Object.assign(mixed, { dispatched_requests: 300, completed_requests: 300, successful_requests: 300 });
  expect(row(run("evaluate", input), "existing").status).toBe("invalid");
  mixed.comparison_id = "different-snapshot";
  expect(invoke("evaluate", input).status).toBe(2);
});

it("never recommends on zero successes, tiny samples, no envelope or unconfirmed capacity (review A10, A14)", () => {
  const thin = importedInput({ peak: 1, headroom: 0, requirements: { required_repeats: 1 } });
  expect(invoke("evaluate", thin).stderr).toMatch(/acceptance envelope|required_repeats >= 2/);
  const noSlo = importedInput();
  delete noSlo.requirements.max_p95_ms;
  expect(invoke("evaluate", noSlo).status).toBe(2);

  const zero = importedInput({ peak: 0.1, headroom: 0, requirements: { min_duration_seconds: 1 } });
  for (const r of zero.candidates[0].repeats) Object.assign(r, { duration_seconds: 1, scheduled_requests: 1,
    dispatched_requests: 1, completed_requests: 1, successful_requests: 0 });
  const none = run("evaluate", zero);
  expect(none).toMatchObject({ recommendation: null, winner: null, confidence: "assumed" });
  expect(row(none, "existing").reasons).toContain("acceptance:1:no_successful_requests");

  const small = importedInput({ peak: 1, headroom: 0 });
  expect(row(run("evaluate", small), "existing").reasons).toContain("acceptance:1:sample_size");

  const short = importedInput({ requirements: { min_duration_seconds: 900 } });
  expect(row(run("evaluate", short), "existing").reasons).toContain("acceptance:1:duration");

  // Re-review S-2: the duration floor covers acceptance and mixed only, not short idle-to-peak or spike repeats.
  const bursts = importedInput({ requirements: { min_duration_seconds: 60, max_first_request_after_idle_ms: 3000,
    spike_offered_qps: 30 } });
  for (const r of bursts.candidates[0].repeats) Object.assign(r, { duration_seconds: 60, scheduled_requests: 2340,
    dispatched_requests: 2340, completed_requests: 2340, successful_requests: 2340 });
  bursts.candidates[0].repeats.push(
    { comparison_id: "same-snapshot", phase: "idle_to_peak", repeat: 1, duration_seconds: 5, generator_ok: true,
      scheduled_requests: 5, dispatched_requests: 5, completed_requests: 5, successful_requests: 5,
      first_request_after_idle_ms: 900, p95_ms: null, p99_ms: null },
    { comparison_id: "same-snapshot", phase: "spike", repeat: 1, duration_seconds: 30, generator_ok: true,
      scheduled_requests: 900, dispatched_requests: 900, completed_requests: 900, successful_requests: 900,
      p95_ms: 250, p99_ms: 500 });
  const burstRow = row(run("evaluate", bursts), "existing");
  expect(burstRow.reasons.filter((reason) => reason.endsWith(":duration"))).toEqual([]);

  const unconfirmed = importedInput({ candidate: { capacity_evidence: "ops-check" } });
  expect(run("evaluate", unconfirmed)).toMatchObject({ decision: "benchmark_winner", recommendation: null,
    winner: "existing", confidence: "measured" });

  const synthetic = run("evaluate", fixture());
  expect(synthetic).toMatchObject({ decision: "simulated_winner", recommendation: null, winner: "s1-p1-r4",
    confidence: "assumed" });
});

it("gates mixed runs on write pacing and item outcomes, and scopes freshness (review A11, A12)", () => {
  const dropped = importedInput();
  dropped.candidates[0].repeats[2].dispatched_write_requests = 1;
  expect(row(run("evaluate", dropped), "existing")).toMatchObject({ status: "invalid", reasons: ["mixed:1:write_pacing"] });

  const failing = importedInput({ requirements: { max_indexing_failure_fraction: 0.01 } });
  Object.assign(failing.candidates[0].repeats[2], { successful_documents: 9000, failed_documents: 1000 });
  expect(row(run("evaluate", failing), "existing").reasons).toContain("mixed:1:indexing_failure_fraction");

  const noItems = importedInput();
  delete noItems.candidates[0].repeats[2].successful_documents;
  expect(row(run("evaluate", noItems), "existing").reasons).toContain("mixed:1:write_counts");

  const claimed = importedInput();
  claimed.candidates[0].repeats[2].ingest_docs_per_second = 1000;
  expect(invoke("evaluate", claimed).stderr).toMatch(/ingestion metrics are derived/);

  // Re-review S-1: all writes dispatched, but only 1 of 10,000 carried documents has an item outcome.
  const lost = importedInput({ requirements: { max_indexing_failure_fraction: 0.01 } });
  lost.candidates[0].repeats[2].successful_documents = 1;
  const lostResult = run("evaluate", lost);
  expect(row(lostResult, "existing")).toMatchObject({ status: "invalid", reasons: ["mixed:1:write_counts"] });
  expect(lostResult).toMatchObject({ recommendation: null, confidence: "assumed" });
  const unscheduled = importedInput();
  delete unscheduled.candidates[0].repeats[2].scheduled_documents;
  expect(row(run("evaluate", unscheduled), "existing").reasons).toContain("mixed:1:write_counts");

  const stale = importedInput();
  stale.candidates[0].repeats[2].freshness_comparison_id = "old";
  expect(row(run("evaluate", stale), "existing")).toMatchObject({ status: "inconclusive",
    reasons: ["mixed:1:freshness_minutes"] });

  const slow = importedInput({ requirements: { min_ingest_docs_per_second: 2000 } });
  const result = run("evaluate", slow);
  expect(row(result, "existing").reasons).toEqual(["mixed:1:ingest_docs_per_second", "mixed:2:ingest_docs_per_second"]);
  expect(result.next_experiment).toMatch(/^Measure ingest_docs_per_second first/);
});
it("dry-runs within the envelope, never targets a URL, and never echoes private fields (A11)", () => {
  const input = {
    schema_version: 1, operation: "index_query", currency: "USD", target_alias: "test-alias",
    caps: { max_qps: 2, max_duration_seconds: 4, max_in_flight: 2, max_requests: 8, max_attempts: 10, max_spend: 0 },
    phases: [{ name: "acceptance", offered_qps: 2, duration_seconds: 4, repeats: 1 }],
    token: "private-test-value",
  };
  const result = run("--dry-run", input, "replay");
  expect(result).toMatchObject({ scheduled_requests: 8, outbound_requests: 0 });
  expect(JSON.stringify(result)).not.toContain("private-test-value");
  input.caps.max_requests = 7;
  expect(invoke("--dry-run", input, "replay").status).toBe(2);
  input.target_alias = "https://private-test-value";
  const rejected = invoke("--dry-run", input, "replay");
  expect(rejected.status).toBe(2);
  expect(rejected.stderr).not.toContain("private-test-value");
});

it("simulates retry, overload, timeout, partial failure and cancellation without traffic (A12)", () => {
  const outcome = (value, latency_ms = 10) => ({ outcome: value, latency_ms, body: "private-test-value" });
  const input = {
    schema_version: 1, operation: "kb_retrieve", currency: "USD", target_alias: "mock",
    caps: { max_qps: 1, max_duration_seconds: 5, max_in_flight: 1, max_requests: 5, max_attempts: 7, max_spend: 0 },
    phases: [{ name: "acceptance", offered_qps: 1, duration_seconds: 5, repeats: 1 }],
    mock: {
      timeout_ms: 500, stop_after_consecutive_failures: 4,
      responses: [
        [{ ...outcome("429"), retry_after_ms: 300 }, outcome("ok")],
        [outcome("503"), outcome("503")],
        [outcome("ok", 600)], [outcome("partial")], [outcome("ok")],
      ],
    },
  };
  const result = run("--mock", input, "replay");
  expect(result).toMatchObject({
    scheduled_requests: 5, dispatched_requests: 5, completed_requests: 5, successful_requests: 2,
    throttled_attempts: 1, unavailable_attempts: 2, retries: 2, backoff_ms: 400,
    timed_out_requests: 1, partial_requests: 1, outbound_requests: 0, pending_requests_after_cleanup: 0,
  });
  expect(JSON.stringify(result)).not.toContain("private-test-value");
  input.mock.cancel_after_ms = 2200;
  expect(run("--mock", input, "replay")).toMatchObject({
    stop: "cancelled", dispatched_requests: 3, completed_requests: 2,
    load_valid: false, pending_requests_after_cleanup: 0,
  });
  delete input.mock.cancel_after_ms;
  input.mock.stop_after_consecutive_failures = 2;
  expect(run("--mock", input, "replay")).toMatchObject({
    stop: "failure_cap", completed_requests: 3, load_valid: false, outbound_requests: 0,
  });
  input.mock.stop_after_consecutive_failures = 4;
  input.mock.responses[0][0].retry_after_ms = 1100;
  expect(run("--mock", input, "replay")).toMatchObject({ dropped_requests: 1, load_valid: false });
});

const base = (extra = {}) => ({
  schema_version: 1, operation: "index_query",
  workload: { peak_offered_qps: 40, headroom_fraction: 0.5,
    provenance: { peak_offered_qps: "measured", headroom_fraction: "supplied" } },
  ingestion: { docs_per_second: 0, requests_per_second: 0,
    provenance: { docs_per_second: "supplied", requests_per_second: "supplied" } },
  corpus: { storage_gb: 18, vector_gb: 0, provenance: { storage_gb: "measured", vector_gb: "measured" } },
  requirements: { availability_sla: true },
  ...extra,
});
const dedicated = (id, tier, extra = {}) => ({ id, model: "dedicated", tier, region_tier_supported: true,
  features_ok: true, object_limits_ok: true, ...extra });
const serverless = (extra = {}) => ({ id: "serverless", model: "serverless", region_tier_supported: true,
  features_ok: true, object_limits_ok: true, ...extra });

it("brackets disagreeing demand sources and asks for the peak rate first", () => {
  const plan = run("plan", base({ workload: {
    peak_offered_qps: 150, headroom_fraction: 0,
    concurrency: { in_flight: 50, response_ms_low: 500, response_ms_high: 2000 },
    users: 5000, active_fraction: 0.2, turns_per_active_user: 10, requests_per_turn: 1, active_hours: 10, peak_factor: 3,
  } }));
  expect(plan.demand.sources.map((s) => s.source)).toEqual(["peak_rate", "users", "concurrency"]);
  expect(plan.demand.bracket_qps).toEqual({ low: 0.8333333333333334, high: 150 });
  expect(plan.demand.sources_disagree).toBe(true);
  expect(plan.confidence).toBe("assumed");
  expect(plan.handoff.evidence_gaps[0]).toBe("peak_offered_rate");
  expect(plan.next_experiment).toMatch(/sources disagree/);

  const open = run("plan", base({ workload: { headroom_fraction: 0, concurrency: { in_flight: 50, response_ms_high: 5000 } } }));
  expect(open.demand.bracket_qps).toEqual({ low: 10, high: null });
  expect(open.demand.target_bracket_qps).toEqual({ low: 10, high: null });
});

it("models ingestion, the SLA replica floor and batch limits", () => {
  const writes = run("plan", base({
    ingestion: { docs_per_second: 400, docs_per_request: 500, burst_seconds: 60, retries_deduplicated: true },
    candidates: [dedicated("s1", "s1")],
  }));
  expect(writes.ingestion).toMatchObject({ requests_per_second: 0.8, writes: true });
  expect(writes.ingestion.provenance.requests_per_second).toBe("derived");
  expect(writes.availability).toEqual({ sla: "read_write", minimum_replicas: 3 });
  expect(row(writes, "s1").topology).toEqual({ partitions: 1, replicas: 3 });
  expect(writes.replay_draft.phases.find((p) => p.name === "mixed")).toMatchObject({ write_requests_per_second: 0.8 });
  const reads = run("plan", base({ candidates: [dedicated("s1", "s1")] }));
  expect(reads.availability).toEqual({ sla: "read", minimum_replicas: 2 });
  expect(reads.replay_draft.phases.some((p) => p.name === "mixed")).toBe(false);
  const oversized = run("plan", base({ ingestion: { requests_per_second: 1, docs_per_request: 1500 },
    candidates: [dedicated("s1", "s1")] }));
  expect(row(oversized, "s1").reasons).toContain("docs_per_request");
  const unknown = run("plan", base({ ingestion: { docs_per_second: 300 }, candidates: [serverless()] }));
  expect(row(unknown, "serverless").reasons).toContain("serverless_index_requests_per_second");
  expect(unknown.handoff.evidence_gaps).toContain("ingestion_rate");
  // Scenario rerun: a customer with updates who only needs the read (query) SLA gets a 2-replica floor.
  const readOnly = run("plan", base({ requirements: { availability_sla: "read" },
    ingestion: { docs_per_second: 400, docs_per_request: 500, burst_seconds: 60, retries_deduplicated: true },
    candidates: [dedicated("s1", "s1")] }));
  expect(readOnly.availability).toEqual({ sla: "read", minimum_replicas: 2 });
  expect(row(readOnly, "s1").topology).toEqual({ partitions: 1, replicas: 2 });
  expect(readOnly.replay_draft.phases.some((p) => p.name === "mixed")).toBe(true);
  const explicit = run("plan", base({ requirements: { availability_sla: "read_write" }, candidates: [dedicated("s1", "s1")] }));
  expect(explicit.availability).toEqual({ sla: "read_write", minimum_replicas: 3 });
  expect(() => run("plan", base({ requirements: { availability_sla: "reads" } }))).toThrow(/availability_sla/);
  // Scenario rerun: a rate derived from assumed rates is assumed, not supplied; from supplied rates it stays supplied.
  const guessed = run("plan", base({ ingestion: { docs_per_second: 2, docs_per_request: 100,
    provenance: { docs_per_second: "assumed", docs_per_request: "assumed", requests_per_second: "assumed" } } }));
  expect(guessed.handoff.inputs.assumed).toContain("ingest_requests_per_second");
  expect(guessed.handoff.inputs.supplied).not.toContain("ingest_requests_per_second");
  const stated = run("plan", base({ ingestion: { docs_per_second: 2, docs_per_request: 100,
    provenance: { docs_per_second: "supplied", docs_per_request: "measured" } } }));
  expect(stated.handoff.inputs.supplied).toContain("ingest_requests_per_second");
});

it("applies Serverless limits per index across a multi-index split", () => {
  const split = (shares) => run("plan", base({
    workload: { peak_offered_qps: 80, headroom_fraction: 0, provenance: { peak_offered_qps: "measured", headroom_fraction: "supplied" } },
    corpus: {},
    indexes: [{ id: "north", storage_gb: 8, vector_gb: 1, ...shares[0] }, { id: "south", storage_gb: 9, vector_gb: 2, ...shares[1] }],
    candidates: [serverless()],
  }));
  expect(row(split([{ query_share: 0.5 }, { query_share: 0.5 }]), "serverless").status).toBe("eligible");
  expect(row(split([{ query_share: 0.7 }, { query_share: 0.3 }]), "serverless").reasons).toEqual(["serverless_query_qps:north"]);
  const unknown = split([{}, {}]);
  expect(row(unknown, "serverless")).toMatchObject({ status: "inconclusive" });
  expect(unknown.handoff.evidence_gaps).toContain("index_split");
  const combined = run("plan", base({ corpus: { storage_gb: 17, vector_gb: 0 }, candidates: [serverless()] }));
  expect(row(combined, "serverless").reasons).toContain("serverless_index_gb");
});

it("rejects explicit topologies outside verified tier limits (review A1)", () => {
  const plan = run("plan", base({ candidates: [
    dedicated("oversized", "s1", { topologies: [{ partitions: 5, replicas: 20 }] }),
    dedicated("mixed", "s1", { topologies: [{ partitions: 5, replicas: 3 }, { partitions: 1, replicas: 13 },
      { partitions: 12, replicas: 4 }, { partitions: 2, replicas: 3 }, { partitions: 1, replicas: 3 }] }),
    dedicated("basic", "basic", { topologies: [{ partitions: 1, replicas: 4 }] }),
  ] }));
  expect(row(plan, "oversized")).toMatchObject({ status: "excluded", topology: null, search_units: null });
  expect(row(plan, "oversized").reasons).toContain("topology_within_tier_limits");
  expect(row(plan, "mixed")).toMatchObject({ status: "eligible", topology: { partitions: 1, replicas: 3 }, search_units: 3 });
  expect(row(plan, "mixed").rejected_topologies).toEqual([{ partitions: 5, replicas: 3 }, { partitions: 1, replicas: 13 },
    { partitions: 12, replicas: 4 }]);
  expect(row(plan, "basic").status).toBe("excluded");
});

it("reconciles demand, splits, fan-out and object counts before qualifying (review A2, A3, A6, A8, A8b, A9)", () => {
  const contradictory = base({ ingestion: { docs_per_second: 500, requests_per_second: 1, docs_per_request: 10 } });
  expect(invoke("plan", contradictory).stderr).toMatch(/reconcile the counts/);

  const disagree = run("plan", base({ workload: { peak_offered_qps: 40, headroom_fraction: 0.25,
    concurrency: { in_flight: 100, response_ms_low: 1000, response_ms_high: 1000 } },
  candidates: [dedicated("s1", "s1")] }));
  expect(disagree.demand.sources_disagree).toBe(true);
  expect(row(disagree, "s1").high_case).toMatchObject({ target_qps: 125 });

  const zero = run("plan", base({ workload: { peak_offered_qps: 0, headroom_fraction: 0 }, candidates: [dedicated("s1", "s1")] }));
  expect(zero.replay_draft).toBeNull();
  expect(zero.next_experiment).toMatch(/Zero peak demand/);
  expect(zero.handoff.options_to_test).toEqual([]);

  const huge = run("plan", base({ corpus: { storage_gb: 18, vector_gb: 0, document_count: 30_000_000_000 },
    candidates: [dedicated("s1", "s1")] }));
  expect(row(huge, "s1")).toMatchObject({ status: "excluded" });
  expect(row(huge, "s1").reasons).toContain("max_documents_per_index");

  const twoIndexes = (shares, extra = {}) => base({ workload: { peak_offered_qps: 100, headroom_fraction: 0 },
    indexes: shares.map((share, i) => ({ id: `i${i}`, storage_gb: 5, vector_gb: 0, query_share: share, ingest_share: 0.5 })),
    candidates: [serverless()], ...extra });
  expect(invoke("plan", twoIndexes([0.05, 0.05])).stderr).toMatch(/shares must total 1/);
  expect(invoke("plan", twoIndexes([0.5, 0.5], { corpus: { storage_gb: 1, vector_gb: 0 } })).stderr)
    .toMatch(/does not match the per-index sum/);

  const kb = (fanout) => run("plan", base({ operation: "kb_retrieve",
    workload: { peak_offered_qps: 50, headroom_fraction: 0, local_search_ops_per_retrieve: fanout },
    corpus: { storage_gb: 5, vector_gb: 0 }, candidates: [serverless()] }));
  expect(row(kb(4), "serverless").reasons).toContain("serverless_query_qps");
  expect(row(kb(undefined), "serverless")).toMatchObject({ status: "inconclusive" });
  expect(kb(undefined).handoff.evidence_gaps).toContain("retrieve_fanout");
  expect(row(kb(1), "serverless").reasons).not.toContain("serverless_query_qps");
});

it("keeps capacity unconfirmed without evidence and excludes a constrained region", () => {
  const scoped = { region: "centralus", tier: "s1", reference: "ops-ticket-17", checked_on: "2026-12-20" };
  const plan = run("plan", base({ candidates: [
    dedicated("claimed", "s1", { capacity_confirmed: true }),
    dedicated("string", "s1", { capacity_confirmed: true, capacity_evidence: "ops-2026-12-20" }),
    dedicated("elsewhere", "s1", { region: "centralus", capacity_confirmed: true, capacity_evidence: { ...scoped, region: "eastus" } }),
    dedicated("confirmed", "s1", { region: "centralus", capacity_confirmed: true, capacity_evidence: scoped }),
    dedicated("constrained", "s1", { capacity_confirmed: false }),
  ] }));
  expect(row(plan, "claimed")).toMatchObject({ status: "eligible", deployability: "unconfirmed" });
  expect(row(plan, "string").deployability).toBe("unconfirmed");
  expect(row(plan, "elsewhere").deployability).toBe("unconfirmed");
  expect(row(plan, "confirmed").deployability).toBe("confirmed");
  expect(row(plan, "constrained")).toMatchObject({ status: "excluded", deployability: "blocked", reasons: ["region_capacity"] });
  expect(plan.handoff.rejected).toEqual([{ id: "constrained", reasons: ["region_capacity"] }]);
  expect(plan.handoff.evidence_gaps).toContain("region_capacity");
});

it("enumerates verified topologies, prices with provenance and labels confidence", () => {
  const pricing = { currency: "USD", source: "azure_retail_prices_api", retrieved_on: "2026-12-21", rates: { s1: 0.5, basic: 0.1 } };
  const plan = run("plan", base({ corpus: { storage_gb: 200, vector_gb: 40,
    provenance: { storage_gb: "measured", vector_gb: "measured" } }, pricing,
  candidates: [dedicated("s1", "s1"), dedicated("basic", "basic")] }));
  expect(row(plan, "s1")).toMatchObject({ storage_partitions: 2, vector_partitions: 2, topology: { partitions: 2, replicas: 2 },
    search_units: 4, valid_topologies: 37, monthly_cost: 1460 });
  expect(row(plan, "s1").topology_options.every(({ partitions, replicas }) => partitions * replicas <= 36)).toBe(true);
  expect(row(plan, "basic")).toMatchObject({ status: "excluded", reasons: ["supported_topology"] });
  expect(plan.handoff.cost_range).toMatchObject({ low: 1460, high: 1460, basis: expect.stringContaining("2026-12-21") });
  expect(plan.limits_source.verified_on).toBe("2026-12-21");
  expect(plan.confidence).toBe("modeled");
  expect(plan.handoff).toMatchObject({ advisor_ran: true, decision: "plan_only" });
  expect(plan).not.toHaveProperty("recommendation");
});

it("prices Serverless from published rates, gates the budget and ranks options by cost", () => {
  const pricing = { currency: "USD", source: "azure_retail_prices_api", retrieved_on: "2026-12-28",
    rates: { basic: 0.101, s1: 0.336, serverless_cu_hour: 0.2712, serverless_storage_gb_month: 0.246 } };
  const small = (extra = {}) => base({ workload: { peak_offered_qps: 10, headroom_fraction: 0, daily_requests: 200000,
    active_hours: 10, peak_factor: 1.5 }, corpus: { storage_gb: 0.5, vector_gb: 0.07 }, pricing,
  requirements: { availability_sla: false, monthly_budget: 200 }, ...extra });
  const candidates = [serverless(), serverless({ id: "sl-assumed", cu_hours_per_query: 0.00001,
    usage_provenance: { cu_hours_per_query: "assumed" } }), dedicated("basic", "basic"), dedicated("s1", "s1")];
  const plan = run("plan", small({ candidates }));
  // Without usage, Serverless gets an estimate from the documented per-request example, labeled assumed, plus break-even.
  expect(row(plan, "serverless")).toMatchObject({ status: "eligible", monthly_cost: 110.11, monthly_cost_basis: "assumed",
    serverless_cost: { cu_hour_rate: 0.2712, storage_monthly: 0.12, monthly_queries: 6083333, volume_basis: "daily_requests",
      cu_conversion: { cu_hours_per_query: 0.000066667, provenance: "assumed" }, estimated_cu_hours: 405.56,
      active_index_cu: "not_modeled",
      break_even: [{ against: "basic", monthly_cost: 73.73, cu_hours_per_month: 271.42, cu_hours_per_query: 0.0000446 }] } });
  expect(row(plan, "sl-assumed")).toMatchObject({ status: "eligible", monthly_cost: 16.62, monthly_cost_basis: "assumed",
    monthly_cost_scope: "compute_and_storage", serverless_cost: { cu_conversion: { source: "candidate.cu_hours_per_query" } } });
  expect(row(plan, "s1")).toMatchObject({ status: "excluded", reasons: ["monthly_budget"], monthly_cost: 245.28 });
  expect(plan.handoff.options_to_test.map(({ id }) => id)).toEqual(["sl-assumed", "basic", "serverless"]);
  expect(plan.handoff.evidence_gaps).toContain("serverless_cu_usage");
  // The assumed default over budget is inconclusive, never excluded.
  expect(row(run("plan", small({ requirements: { availability_sla: false, monthly_budget: 100 }, candidates })), "serverless"))
    .toMatchObject({ status: "inconclusive", reasons: ["monthly_budget"], monthly_cost: 110.11 });
  // An assumed estimate over budget stays inconclusive; a measured one is excluded.
  const tight = (cu, tag) => row(run("plan", small({ requirements: { availability_sla: false, monthly_budget: 10 },
    candidates: [serverless({ cu_hours_per_month: cu, usage_provenance: { cu_hours_per_month: tag } })] })), "serverless");
  expect(tight(100, "assumed")).toMatchObject({ status: "inconclusive", reasons: ["monthly_budget"], monthly_cost: 27.24 });
  expect(tight(100, "measured")).toMatchObject({ status: "excluded", reasons: ["monthly_budget"] });
  expect(() => run("plan", small({ candidates: [serverless({ cu_hours_per_month: 1, cu_hours_per_query: 0.001 })] })))
    .toThrow(/not both/);
});

it("names what to measure first when nothing qualifies", () => {
  const input = fixture();
  input.requirements.monthly_budget = 800;
  const none = run("evaluate", input);
  expect(none.next_experiment).toMatch(/^s1-p1-r4, s2-p1-r3 passed every performance gate.*Measure offered_qps first \(s1-p1-r3\)/);
  expect(none.handoff.rejected.map(({ id }) => id)).toContain("s1-p1-r4");
});

const replayPlan = (extra = {}) => ({
  schema_version: 1, operation: "index_query", target_alias: "isolated-test", currency: "USD",
  caps: { max_qps: 10, max_duration_seconds: 60, max_in_flight: 20, max_requests: 400,
    max_write_requests: 40, max_attempts: 440, max_spend: 25 },
  phases: [{ name: "acceptance", offered_qps: 10, duration_seconds: 20, repeats: 1 },
    { name: "mixed", offered_qps: 10, duration_seconds: 20, repeats: 1, write_requests_per_second: 2, docs_per_request: 500 }],
  ...extra,
});

it("schedules writes in mixed replay phases and rejects a write-free mixed phase", () => {
  expect(run("--dry-run", replayPlan(), "replay")).toMatchObject({
    scheduled_requests: 400, scheduled_write_requests: 40, scheduled_docs: 20000, outbound_requests: 0,
  });
  const noWrites = replayPlan();
  delete noWrites.phases[1].write_requests_per_second;
  expect(invoke("--dry-run", noWrites, "replay").stderr).toContain("write_requests_per_second");
  const uncapped = replayPlan();
  uncapped.caps.max_write_requests = 10;
  expect(invoke("--dry-run", uncapped, "replay").status).toBe(2);
  const rounded = replayPlan();
  rounded.phases[1].write_requests_per_second = 0.01;
  expect(invoke("--dry-run", rounded, "replay").stderr).toMatch(/rounds to zero scheduled writes/);
});

it("lints expensive query shapes without echoing query text", () => {
  const result = lint({
    schema_version: 1,
    queries: [
      { id: "contains", search: "/.*secret-term.*/", query_type: "full", count: true },
      { id: "infix", search: "ja*ket", query_type: "full" },
      { id: "prefix", search: "jack* *", query_type: "simple" },
      { id: "deep", search: "x", skip: 4000, count: true, filter: "dept eq 'a' and price gt 3", orderby: "price desc" },
      { id: "beyond", search: "x", skip: 100001 },
    ],
    index: { fields: [{ name: "id", key: true, filterable: true }, { name: "dept", filterable: true },
      { name: "price", filterable: true, sortable: true }, { name: "vendor", filterable: true, facetable: true }] },
  });
  expect(result.findings.map(({ rule, query }) => `${rule}:${query}`)).toEqual([
    "skip_limit:beyond", "regex:contains", "wildcard:infix", "deep_skip:deep", "unused_attributes:null", "count_every_page:deep",
  ]);
  expect(result.unused_attributes).toEqual([{ name: "vendor", attributes: ["filterable", "facetable"] }]);
  expect(result.benchmark_ready).toBe(false);
  expect(JSON.stringify(result)).not.toContain("secret-term");
});

it("looks up retail prices with provenance and falls back to offline rates", async () => {
  const urls = [];
  const fake = async (url) => {
    urls.push(url);
    return { ok: true, json: async () => ({ Items: [
      { meterName: "Standard S1 Unit", unitOfMeasure: "1 Hour", type: "Consumption", retailPrice: 0.3, effectiveStartDate: "2015-05-01" },
      { meterName: "Standard S1 CC Unit", unitOfMeasure: "1 Hour", type: "Consumption", retailPrice: 9 },
      { meterName: "Standard S2 Unit", unitOfMeasure: "1 Hour", type: "Consumption", retailPrice: 5, effectiveStartDate: "2027-02-01" },
      { meterName: "Serverless Compute Unit", unitOfMeasure: "1 Hour", type: "Consumption", retailPrice: 0.2 },
    ], NextPageLink: null }) };
  };
  const prices = await lookupPrices("eastus2", "USD", fake, "2026-12-21");
  expect(prices).toMatchObject({ source: "azure_retail_prices_api", retrieved_on: "2026-12-21",
    rates: { s1: 0.3, s2: null, serverless_cu_hour: 0.2 }, complete: true, scope: "search_units_and_serverless_only" });
  expect(urls[0]).toMatch(/^https:\/\/prices\.azure\.com\/api\/retail\/prices\?/);
  await expect(lookupPrices("eastus2", "USD", async () => { throw new Error("offline"); })).rejects.toThrow(/--offline/);
  expect(() => offlinePrices({ source: "negotiated", currency: "USD", rates: { s1: 0.2 } })).toThrow(/retrieved_on/);
});

it("writes artifacts to a user-chosen folder and accepts stdin", () => {
  const folder = mkdtempSync(join(tmpdir(), "capacity-"));
  try {
    const result = spawnSync(process.execPath, [script("advise"), "plan", "-", "--out", folder],
      { input: JSON.stringify(base()), encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(readdirSync(folder)).toEqual(["plan.json"]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
