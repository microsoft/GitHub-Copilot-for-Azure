import { alias, array, candidates, capacityStatus, choice, derive, envelope, flag, number, object, requireInput } from './input.mjs';

const limits = [
    ['p95_ms', 'max_p95_ms'],
    ['p99_ms', 'max_p99_ms'],
    ['first_request_after_idle_ms', 'max_first_request_after_idle_ms', Infinity, 'idle_to_peak'],
    ['error_fraction', 'max_error_fraction_inclusive', 1],
    ['recall_at_10', 'min_recall_at_10', 1],
    ['freshness_minutes', 'max_freshness_minutes', Infinity, 'mixed'],
    ['ingest_docs_per_second', 'min_ingest_docs_per_second', Infinity, 'mixed'],
    ['indexing_failure_fraction', 'max_indexing_failure_fraction', 1, 'mixed'],
];

// Ordered by what to measure first when nothing qualifies.
const remedies = [
    ['offered_qps', 'Benchmark the next larger topology (more replicas) at the target rate; the delivered rate fell short.'],
    ['successful_qps', 'Measure successful throughput on a larger topology; too many requests failed at the target rate.'],
    ['no_successful_requests', 'Rerun the repeat; it produced no successful requests and proves nothing.'],
    ['sample_size', 'Rerun the repeat longer or faster so each tail percentile has enough samples.'],
    ['write_pacing', 'Rerun the mixed phase; scheduled writes were not all sent.'],
    ['write_counts', 'Import item-level write outcomes (successful and failed documents) for the mixed phase.'],
    ['p99_ms', 'Measure tail latency on a larger topology and fix query-shape lint findings before retesting.'],
    ['p95_ms', 'Measure tail latency on a larger topology and fix query-shape lint findings before retesting.'],
    ['error_fraction', 'Measure 429/503 and partial failures by phase to separate throttling from generator or dependency errors.'],
    ['first_request_after_idle_ms', 'Measure idle-to-peak first-request latency on Dedicated options, or confirm the cold-start limit.'],
    ['freshness_minutes', 'Measure freshness under representative writes with more partitions or off-peak ingestion.'],
    ['ingest_docs_per_second', 'Measure deduplicated ingestion throughput with more partitions or larger batches.'],
    ['indexing_failure_fraction', 'Measure per-item indexing failures (207/503) and retry behaviour during the mixed phase.'],
    ['recall_at_10', 'Measure relevance on labelled queries before scaling; capacity does not fix recall.'],
    ['availability_ok', 'Confirm an option that meets the availability requirement.'],
    ['monthly_budget', 'Obtain negotiated or reserved pricing for the passing option, or revisit the budget.'],
];

function metricChecks(row, thresholds, missing, failed, phase) {
    const latency = [];
    for (const [metric, limit, max, only] of limits) {
        const observed = number(row[metric], metric, 0, max);
        if (metric === 'p95_ms' || metric === 'p99_ms') latency.push(observed);
        if (thresholds[limit] == null) continue;
        if (phase === 'idle_to_peak' && metric !== 'first_request_after_idle_ms') continue;
        if (phase && only && phase !== only) continue;
        if (observed === null) missing.push(metric);
        else if (limit.startsWith('min_') ? observed < thresholds[limit] : observed > thresholds[limit]) failed.push(metric);
    }
    requireInput(latency.includes(null) || latency[0] <= latency[1], 'latency', 'p95_ms cannot exceed p99_ms');
}

function summarized(row, thresholds, missing, invalid, failed) {
    const offered = number(row.offered_qps, 'offered_qps');
    const valid = flag(row.load_valid, 'load_valid');
    const absent = [];
    const violations = [];
    metricChecks(row, thresholds, absent, violations);
    if (valid === false) invalid.push('load_valid');
    if (valid === null) missing.push('load_valid');
    if (valid !== true) return null;
    missing.push(...absent);
    failed.push(...violations);
    return offered;
}

function imported(row, { thresholds, comparison, phases }, missing, invalid, failed) {
    const repeats = new Map();
    const passingRates = [];
    for (const raw of array(row.repeats ?? [], 'repeats')) {
        const run = object(raw, 'repeat');
        requireInput(run.comparison_id === comparison, 'repeat.comparison_id', 'does not match the candidate scenario');
        const phase = choice(run.phase, ['smoke', 'staircase', 'acceptance', 'mixed', 'idle_to_peak', 'spike', 'soak', 'growth'],
            'repeat.phase');
        const retry = number(run.repeat, 'repeat.repeat', 1, Infinity, true);
        requireInput(retry !== null, 'repeat.repeat', 'expected a positive repeat number');
        const key = `${phase}:${retry}`;
        requireInput(!repeats.has(key), 'repeat', 'duplicate phase and repeat number');
        repeats.set(key, run);
    }

    for (const [phase, count, target] of phases) {
        for (let repeat = 1; repeat <= count; repeat++) {
            const key = `${phase}:${repeat}`;
            const run = repeats.get(key);
            if (!run) {
                missing.push(key);
                continue;
            }
            const absent = [];
            const violations = [];
            const valid = flag(run.generator_ok, 'generator_ok');
            const countOf = (name) => number(run[name], name, 0, Infinity, true);
            const scheduled = countOf('scheduled_requests');
            const dispatched = countOf('dispatched_requests');
            const completed = countOf('completed_requests');
            const successful = countOf('successful_requests');
            const duration = number(run.duration_seconds, 'duration_seconds', Number.MIN_VALUE);
            const offered = derive([dispatched, duration], (sent, seconds) => sent / seconds);
            requireInput((dispatched === null || scheduled === null || dispatched <= scheduled) &&
                (completed === null || dispatched === null || completed <= dispatched) &&
                (successful === null || completed === null || successful <= completed), 'repeat counts',
            'expected successful <= completed <= dispatched <= scheduled');
            const errorFraction = dispatched === 0 ? null :
                derive([dispatched, successful], (sent, ok) => (sent - ok) / sent);
            // Freshness counts only when measured in this comparison, never carried from another run.
            const freshness = run.freshness_minutes != null && run.freshness_comparison_id === comparison ?
                run.freshness_minutes : null;
            const writes = phase === 'mixed' ? writeOutcome(run, key, duration, invalid, missing) : null;
            if (writes === undefined) continue;
            metricChecks({ ...run, error_fraction: errorFraction, freshness_minutes: freshness,
                ingest_docs_per_second: writes?.ingest_docs_per_second ?? null,
                indexing_failure_fraction: writes?.indexing_failure_fraction ?? null },
            thresholds, absent, violations, phase);
            if (valid === false || (scheduled !== null && dispatched !== null && dispatched !== scheduled) ||
                (completed !== null && dispatched !== null && completed !== dispatched) || dispatched === 0) {
                invalid.push(key);
                continue;
            }
            if ([valid, scheduled, dispatched, completed, successful, duration].includes(null)) {
                missing.push(`${key}:pacing_or_counts`);
                continue;
            }
            if (successful === 0) {
                invalid.push(`${key}:no_successful_requests`);
                continue;
            }
            // The acceptance-duration floor applies to sustained phases; spike and idle-to-peak are short by design.
            if ((phase === 'acceptance' || phase === 'mixed') && duration < thresholds.min_duration_seconds) {
                invalid.push(`${key}:duration`);
                continue;
            }
            // Nearest-rank P99 needs at least 100 samples (P95: 20) to differ from the maximum.
            const samples = thresholds.max_p99_ms != null ? 100 : 20;
            if (phase !== 'idle_to_peak' && successful < samples) {
                missing.push(`${key}:sample_size`);
                continue;
            }
            missing.push(...absent.map((metric) => `${key}:${metric}`));
            failed.push(...violations.map((metric) => `${key}:${metric}`));
            if (target !== null && offered < target) failed.push(`${key}:offered_qps`);
            const goodput = successful / duration;
            if (target !== null && goodput < target * (1 - thresholds.max_error_fraction_inclusive)) {
                failed.push(`${key}:successful_qps`);
            }
            if (phase === 'acceptance' || phase === 'mixed') {
                if (!absent.length && !violations.length) passingRates.push(offered);
            }
        }
    }
    const sustainedRepeats = phases.filter(([phase]) => phase === 'acceptance' || phase === 'mixed')
        .reduce((sum, [, count]) => sum + count, 0);
    return passingRates.length === sustainedRepeats ? Math.min(...passingRates) : null;
}

// Mixed-phase writes are judged on item-level outcomes, not request status codes.
// Returns derived metrics, null when counts are missing, or undefined when the repeat is invalid.
function writeOutcome(run, key, duration, invalid, missing) {
    requireInput(run.ingest_docs_per_second == null && run.indexing_failure_fraction == null, 'repeat',
        'supply write counts (scheduled_write_requests, dispatched_write_requests, scheduled_documents, successful_documents, failed_documents); ingestion metrics are derived');
    const countOf = (name) => number(run[name], name, 0, Infinity, true);
    const scheduled = countOf('scheduled_write_requests');
    const dispatched = countOf('dispatched_write_requests');
    const ok = countOf('successful_documents');
    const bad = countOf('failed_documents');
    const documents = countOf('scheduled_documents');
    if ([scheduled, dispatched, documents, ok, bad, duration].includes(null)) {
        missing.push(`${key}:write_counts`);
        return undefined;
    }
    requireInput(dispatched <= scheduled, 'write counts', 'dispatched_write_requests cannot exceed scheduled_write_requests');
    if (scheduled === 0 || dispatched !== scheduled) {
        invalid.push(`${key}:write_pacing`);
        return undefined;
    }
    // Every document carried by the dispatched writes needs an item outcome; lost outcomes invalidate the repeat.
    if (ok + bad !== documents) {
        invalid.push(`${key}:write_counts`);
        return undefined;
    }
    if (ok === 0) {
        invalid.push(`${key}:no_successful_writes`);
        return undefined;
    }
    return { ingest_docs_per_second: ok / duration, indexing_failure_fraction: bad / (ok + bad) };
}

function monthlyCost(row, costBasis, synthetic) {
    requireInput(row.monthly_total == null || row.monthly_cost == null, 'monthly cost', 'supply a total or a range, not both');
    const total = number(row.monthly_total, 'monthly_total');
    let range = total === null ? null : { low: total, high: total };
    if (row.monthly_cost != null) {
        const cost = object(row.monthly_cost, 'monthly_cost');
        const low = number(cost.low, 'monthly_cost.low');
        const high = number(cost.high, 'monthly_cost.high');
        requireInput(low === null || high === null || low <= high, 'monthly_cost', 'low must not exceed high');
        if (low !== null && high !== null) range = { low, high };
    }
    if (!synthetic && row.cost_basis_id != null) {
        requireInput(row.cost_basis_id === costBasis, 'candidate.cost_basis_id', 'does not match the pricing scenario');
    }
    return synthetic || row.cost_basis_id === costBasis ? range : null;
}

export function evaluate(input) {
    const base = envelope(input);
    const evidence = choice(input.evidence, ['synthetic_summary_only', 'imported_aggregate'], 'evidence');
    const synthetic = evidence === 'synthetic_summary_only';
    const thresholds = object(input.requirements, 'requirements');
    choice(thresholds.availability, ['read', 'read_write'], 'requirements.availability');
    const peak = number(thresholds.peak_offered_qps, 'peak_offered_qps', Number.MIN_VALUE);
    const headroom = number(thresholds.headroom_fraction, 'headroom_fraction');
    const target = derive([peak, headroom], (p, h) => p + p * h);
    requireInput(target !== null, 'requirements', 'supply peak_offered_qps and headroom_fraction');
    for (const [, name, max] of limits) number(thresholds[name], name, 0, max);
    const budget = number(thresholds.monthly_budget, 'monthly_budget');
    const currency = input.currency;
    requireInput(typeof currency === 'string' && /^[A-Z]{3}$/.test(currency), 'currency', 'expected a three-letter currency');
    const comparison = synthetic ? null : alias(input.comparison_id, 'comparison_id');
    const costBasis = synthetic ? null : alias(input.cost_basis_id, 'cost_basis_id');
    number(thresholds.min_duration_seconds, 'min_duration_seconds', Number.MIN_VALUE);
    // Imported evidence needs an agreed acceptance envelope before any pass can count.
    requireInput(synthetic || ((thresholds.max_p95_ms != null || thresholds.max_p99_ms != null) &&
        thresholds.max_error_fraction_inclusive != null && thresholds.min_duration_seconds != null &&
        (thresholds.required_repeats == null || thresholds.required_repeats >= 2)), 'requirements',
    'imported evidence requires max_p95_ms or max_p99_ms, max_error_fraction_inclusive, min_duration_seconds and required_repeats >= 2');
    const repeatCount = number(thresholds.required_repeats, 'required_repeats', 1, 100, true) ?? 3;
    const phases = [['acceptance', repeatCount, target]];
    const mixed = flag(thresholds.mixed_required, 'mixed_required');
    if (mixed || thresholds.max_freshness_minutes != null || thresholds.min_ingest_docs_per_second != null ||
        thresholds.max_indexing_failure_fraction != null) phases.push(['mixed', repeatCount, target]);
    if (thresholds.max_first_request_after_idle_ms != null) phases.push(['idle_to_peak', 1, null]);
    const spike = number(thresholds.spike_offered_qps, 'spike_offered_qps', Number.MIN_VALUE);
    if (spike !== null) phases.push(['spike', 1, spike]);
    requireInput(!synthetic || (spike === null && thresholds.required_repeats == null), 'synthetic_summary_only',
        'cannot verify spike or explicit repeat counts from a summary');

    const results = candidates(input.candidates, (row) => {
        const excluded = [];
        const missing = [];
        const invalid = [];
        const failed = [];
        for (const field of ['eligible', 'availability_ok']) {
            const value = flag(row[field], field);
            if (value === false) (field === 'eligible' ? excluded : failed).push(field);
            if (value === null) missing.push(field);
        }
        if (!synthetic) requireInput(row.comparison_id === comparison, 'candidate.comparison_id', 'snapshot mismatch');
        const rate = synthetic ? summarized(row, thresholds, missing, invalid, failed) :
            imported(row, { thresholds, comparison, phases }, missing, invalid, failed);
        const highest = synthetic && !missing.length && !failed.length && !excluded.length ? rate : !synthetic && !excluded.length ? rate : null;
        if (synthetic && rate !== null && rate < target) failed.push('offered_qps');
        if (synthetic && rate === null && !invalid.length) missing.push('offered_qps');
        const cost = monthlyCost(row, costBasis, synthetic);
        if (budget !== null) {
            if (cost && cost.low > budget) failed.push('monthly_budget');
            else if (!cost || cost.high > budget) missing.push('monthly_budget');
        }
        const capacity = capacityStatus(row);
        if (capacity === false) excluded.push('region_capacity');
        return {
            status: excluded.length ? 'excluded' : failed.length ? 'failed' : invalid.length ? 'invalid' :
                missing.length ? 'inconclusive' : 'passed',
            reasons: [...excluded, ...failed, ...invalid, ...missing],
            monthly_cost: cost,
            highest_passing_offered_qps: highest,
            deployability: capacity === true ? 'confirmed' : capacity === false ? 'blocked' : 'unconfirmed',
        };
    });
    const proven = results.filter((row) => row.status === 'passed' && row.monthly_cost)
        .sort((a, b) => a.monthly_cost.high - b.monthly_cost.high || a.monthly_cost.low - b.monthly_cost.low);
    const best = proven[0];
    const unresolved = results.filter(({ status, monthly_cost: cost }) =>
        (status === 'inconclusive' || status === 'invalid' || (status === 'passed' && !cost)) &&
        (!best || !cost || cost.low <= best.monthly_cost.high));
    const contenders = best ? proven.filter(({ monthly_cost: cost }) => cost.low <= best.monthly_cost.high) : [];
    const tied = contenders.length > 1 && contenders.every(({ monthly_cost: cost }) =>
        cost.low === best.monthly_cost.high && cost.high === cost.low);
    let decision = !best ? (unresolved.length ? 'inconclusive' : 'no_qualifying_candidate') :
        unresolved.length ? 'unresolved_alternative' : tied ? 'cost_tie' :
            contenders.length > 1 ? 'cost_overlap' : 'recommend';
    const gate = (reason) => reason.split(':').at(-1);
    const firstGate = (statuses, skip) => {
        const seen = results.filter(({ id, status }) => statuses.includes(status) && !skip.includes(id))
            .flatMap(({ reasons }) => reasons.map(gate));
        return remedies.find(([name]) => seen.includes(name)) ?? (seen[0] ? [seen[0], null] : null);
    };
    const next = {
        inconclusive: 'Collect the missing or invalid acceptance evidence and comparable monthly rates.',
        no_qualifying_candidate: 'Retest an eligible configuration that could satisfy the failed constraints.',
        unresolved_alternative: 'Resolve the cheaper or unpriced alternative before claiming a cost winner.',
        cost_tie: 'Use operational trade-offs to choose between equal monthly totals.',
        cost_overlap: 'Refine comparable cost estimates; overlapping ranges do not establish a cost winner.',
        recommend: 'Reassess with new measurements when traffic, corpus, topology, or rates change.',
    };
    // A benchmark winner is not a deployable recommendation until it is measured and capacity is confirmed.
    const winner = decision === 'recommend' ? best : null;
    if (winner && synthetic) decision = 'simulated_winner';
    else if (winner && winner.deployability !== 'confirmed') decision = 'benchmark_winner';
    next.simulated_winner = `Synthetic evidence only: benchmark ${winner?.id} with an approved runner and import the results before deciding.`;
    next.benchmark_winner = next.recommend;
    let nextExperiment = next[decision];
    const budgetOnly = decision === 'no_qualifying_candidate' ? results.filter(({ status, reasons }) =>
        status === 'failed' && reasons.every((reason) => reason === 'monthly_budget')).map(({ id }) => id) : [];
    const blocking = decision === 'no_qualifying_candidate' ?
        firstGate(['failed'], budgetOnly) :
        decision === 'inconclusive' ? firstGate(['inconclusive', 'invalid'], []) : null;
    if (blocking) {
        const ids = results.filter(({ id, reasons }) => !budgetOnly.includes(id) &&
            reasons.some((reason) => gate(reason) === blocking[0])).map(({ id }) => id);
        nextExperiment = `Measure ${blocking[0]} first (${ids.join(', ')}). ${blocking[1] ?? next[decision]}`;
    }
    if (budgetOnly.length) {
        const priced = `${budgetOnly.join(', ')} passed every performance gate but cost more than the budget: obtain negotiated or reserved pricing, or revisit the budget.`;
        nextExperiment = blocking ? `${priced} Otherwise: ${nextExperiment}` : priced;
    }
    const chosen = decision === 'recommend' ? best : null;
    if (decision === 'benchmark_winner') {
        nextExperiment = `Confirm region capacity and quota for ${winner.id} before provisioning. ${nextExperiment}`;
    }
    const confidence = winner && !synthetic ? 'measured' : 'assumed';
    return {
        ...base, evidence, currency, comparison_id: comparison, cost_basis_id: costBasis, target_offered_qps: target,
        decision, confidence, recommendation: chosen ? best.id : null, winner: winner ? winner.id : null,
        cheapest_proven_pass: contenders.length === 1 ? best.id : null,
        cost_contenders: contenders.map(({ id }) => id), unresolved: unresolved.map(({ id }) => id),
        candidates: results, break_even: null, next_experiment: nextExperiment,
        handoff: {
            advisor_ran: true, decision, confidence,
            evidence_note: synthetic ? 'Synthetic rows test decision logic only; they are not Azure measurements.' :
                'Imported aggregates from an approved external run.',
            tested_boundary: { operation: base.operation, target_offered_qps: target,
                phases: phases.map(([phase, count, rate]) => ({ phase, repeats: count, offered_qps: rate })) },
            winner: winner ? { id: winner.id, monthly_cost: winner.monthly_cost, deployability: winner.deployability } : null,
            recommendation: chosen ? { id: chosen.id, monthly_cost: chosen.monthly_cost, deployability: chosen.deployability,
                highest_passing_offered_qps: chosen.highest_passing_offered_qps } : null,
            rejected: results.filter(({ status }) => status !== 'passed').map(({ id, status, reasons }) => ({ id, status, reasons })),
            cost_range: proven.length ? { low: Math.min(...proven.map((row) => row.monthly_cost.low)),
                high: Math.max(...proven.map((row) => row.monthly_cost.high)), currency } : null,
            next_experiment: nextExperiment,
        },
    };
}
