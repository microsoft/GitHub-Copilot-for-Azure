import { pathToFileURL } from 'node:url';
import { alias, array, choice, envelope, number, object, requireInput, runCli } from './input.mjs';
import { MAX_DOCS_PER_INDEX_REQUEST } from './limits.mjs';

function requiredNumber(value, field, min, max = Infinity, integer = false) {
    const parsed = number(value, field, min, max, integer);
    requireInput(parsed !== null, field, 'required');
    return parsed;
}

export function dryRun(input) {
    const base = envelope(input);
    const target = alias(input.target_alias, 'target_alias');
    const currency = input.currency;
    requireInput(typeof currency === 'string' && /^[A-Z]{3}$/.test(currency), 'currency', 'expected a three-letter currency');
    const caps = object(input.caps, 'caps');
    const cap = (key, min, integer) => requiredNumber(caps[key], `caps.${key}`, min, Infinity, integer);
    const maxQps = cap('max_qps', Number.MIN_VALUE);
    const maxDuration = cap('max_duration_seconds', Number.MIN_VALUE);
    const maxRequests = cap('max_requests', 1, true);
    const maxAttempts = cap('max_attempts', 1, true);
    const maxInFlight = cap('max_in_flight', 1, true);
    const maxSpend = cap('max_spend', 0);
    requireInput(maxAttempts >= maxRequests, 'caps', 'max_attempts must cover max_requests');
    const phases = array(input.phases, 'phases').map((raw) => {
        const phase = object(raw, 'phase');
        const name = choice(phase.name, ['smoke', 'staircase', 'acceptance', 'mixed', 'idle_to_peak', 'spike', 'soak', 'growth'],
            'phase.name');
        const offered = requiredNumber(phase.offered_qps, 'offered_qps', Number.MIN_VALUE, maxQps);
        const duration = requiredNumber(phase.duration_seconds, 'duration_seconds', Number.MIN_VALUE, maxDuration);
        const repeats = requiredNumber(phase.repeats, 'repeats', 1, Infinity, true);
        const idle = number(phase.idle_before_seconds, 'idle_before_seconds') ?? 0;
        requireInput(name !== 'idle_to_peak' || idle > 0, 'idle_before_seconds', 'required for an idle_to_peak phase');
        const requests = Math.floor(offered * duration);
        requireInput(Number.isSafeInteger(requests) && requests > 0, 'phase', 'schedule must contain a safe positive request count');
        const writeRate = number(phase.write_requests_per_second, 'write_requests_per_second');
        requireInput(name !== 'mixed' || writeRate > 0, 'write_requests_per_second',
            'a mixed phase must schedule writes; resolve the ingestion rate first');
        const batch = writeRate ? requiredNumber(phase.docs_per_request, 'docs_per_request', 1, MAX_DOCS_PER_INDEX_REQUEST, true) : null;
        const writes = writeRate ? Math.floor(writeRate * duration) : 0;
        requireInput(!writeRate || writes > 0, 'write_requests_per_second', 'rounds to zero scheduled writes for this duration');
        return { name, offered_qps: offered, duration_seconds: duration, idle_before_seconds: idle, repeats,
            scheduled_requests_per_repeat: requests, write_requests_per_second: writeRate ?? 0, docs_per_request: batch,
            scheduled_write_requests_per_repeat: writes, scheduled_docs_per_repeat: writes * (batch ?? 0) };
    });
    const scheduled = phases.reduce((sum, p) => sum + p.scheduled_requests_per_repeat * p.repeats, 0);
    const writes = phases.reduce((sum, p) => sum + p.scheduled_write_requests_per_repeat * p.repeats, 0);
    const duration = phases.reduce((sum, p) => sum + (p.duration_seconds + p.idle_before_seconds) * p.repeats, 0);
    requireInput(phases.length && scheduled <= maxRequests && duration <= maxDuration, 'phases', 'empty or exceeds schedule caps');
    const maxWrites = number(caps.max_write_requests, 'caps.max_write_requests', 0, Infinity, true);
    requireInput(!writes || (maxWrites !== null && writes <= maxWrites), 'caps.max_write_requests',
        'required and must cover scheduled writes');
    requireInput(maxAttempts >= maxRequests + writes, 'caps', 'max_attempts must cover queries and writes');
    return {
        ...base, evidence: 'dry_run_only', target_alias: target, currency,
        caps: { max_qps: maxQps, max_duration_seconds: maxDuration, max_requests: maxRequests,
            max_write_requests: maxWrites ?? 0, max_attempts: maxAttempts, max_in_flight: maxInFlight, max_spend: maxSpend },
        phases, planned_seconds: duration, scheduled_requests: scheduled, scheduled_write_requests: writes,
        scheduled_docs: phases.reduce((sum, p) => sum + p.scheduled_docs_per_repeat * p.repeats, 0),
        outbound_requests: 0,
    };
}

function mock(input) {
    const plan = dryRun(input);
    requireInput(plan.phases.length === 1 && plan.phases[0].repeats === 1 && plan.scheduled_requests <= 1000,
        'mock', 'use one repeat of one phase with at most 1,000 scheduled requests');
    const settings = object(input.mock, 'mock');
    const timeout = requiredNumber(settings.timeout_ms, 'mock.timeout_ms', Number.MIN_VALUE);
    const cancelAt = number(settings.cancel_after_ms, 'mock.cancel_after_ms');
    const stopAfter = requiredNumber(settings.stop_after_consecutive_failures, 'mock.stop_after_consecutive_failures', 1, Infinity, true);
    const scripted = array(settings.responses, 'mock.responses').map((sequence) => {
        const responses = array(sequence, 'mock response sequence');
        requireInput(responses.length === 1 || responses.length === 2, 'mock sequence', 'supply 1 or 2 attempts');
        return responses.map((value) => {
            const attempt = object(value, 'mock attempt');
            return {
                outcome: choice(attempt.outcome, ['ok', 'partial', '429', '503', 'timeout', 'unauthorized'], 'mock.outcome'),
                latency: requiredNumber(attempt.latency_ms, 'mock.latency_ms', 0),
                retryAfter: number(attempt.retry_after_ms, 'mock.retry_after_ms'),
            };
        });
    });
    requireInput(scripted.length === plan.scheduled_requests, 'mock.responses', 'supply one sequence per scheduled request');
    const phase = plan.phases[0];
    const deadline = Math.min(phase.duration_seconds * 1000, cancelAt ?? Infinity);
    const counters = { scheduled_requests: plan.scheduled_requests, dispatched_requests: 0, completed_requests: 0,
        successful_requests: 0, attempts: 0, retries: 0, dropped_requests: 0, timed_out_requests: 0,
        partial_requests: 0, throttled_attempts: 0, unavailable_attempts: 0, backoff_ms: 0 };
    // Virtual slots demonstrate bounded accounting, not timings or an actual traffic generator.
    const inFlight = [];
    let consecutiveFailures = 0;
    let stop = null;
    for (const [index, sequence] of scripted.entries()) {
        let time = index * 1000 / phase.offered_qps;
        if (time >= deadline) {
            stop = 'cancelled';
            break;
        }
        if (counters.attempts === plan.caps.max_attempts) {
            stop = 'attempt_cap';
            break;
        }
        const nextSlot = inFlight.findIndex((finish) => finish <= time);
        if (nextSlot === -1 && inFlight.length >= plan.caps.max_in_flight) {
            counters.dropped_requests++;
            continue;
        }
        counters.dispatched_requests++;
        let outcome;
        for (const [index, attempt] of sequence.entries()) {
            counters.attempts++;
            if (index) counters.retries++;
            time += Math.min(attempt.latency, timeout);
            if (time > deadline) {
                stop = cancelAt !== null && deadline === cancelAt ? 'cancelled' : 'duration_cap';
                outcome = null;
                break;
            }
            outcome = attempt.latency > timeout ? 'timeout' : attempt.outcome;
            if (outcome === '429') counters.throttled_attempts++;
            if (outcome === '503') counters.unavailable_attempts++;
            if (index || sequence.length === 1 || !['429', '503'].includes(outcome) ||
                counters.attempts === plan.caps.max_attempts) break;
            const backoff = attempt.retryAfter ?? 100;
            if (time + backoff >= deadline) break;
            counters.backoff_ms += backoff;
            time += backoff;
        }
        if (outcome === null) break;
        if (nextSlot === -1) inFlight.push(time);
        else inFlight[nextSlot] = time;
        counters.completed_requests++;
        if (outcome === 'ok') counters.successful_requests++;
        if (outcome === 'timeout') counters.timed_out_requests++;
        if (outcome === 'partial') counters.partial_requests++;
        consecutiveFailures = outcome === 'ok' ? 0 : consecutiveFailures + 1;
        if (outcome === 'unauthorized') stop = 'unauthorized';
        else if (consecutiveFailures === stopAfter) stop = 'failure_cap';
        if (stop) break;
    }
    counters.dropped_requests = plan.scheduled_requests - counters.dispatched_requests;
    return {
        schema_version: 1, operation: plan.operation, evidence: 'local_mock_only', outbound_requests: 0,
        ...counters, load_valid: stop === null && counters.dropped_requests === 0,
        stop, pending_requests_after_cleanup: 0,
    };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    runCli({ '--dry-run': dryRun, '--mock': mock }, 'node replay.mjs <--dry-run|--mock> <input.json|-> [--out <folder>]');
}
