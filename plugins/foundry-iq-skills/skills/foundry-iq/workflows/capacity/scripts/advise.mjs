import { alias, array, candidates, capacityStatus, choice, derive, envelope, flag, number, object, provenanceOf, requireInput, runCli }
    from './input.mjs';
import { evaluate } from './evaluate.mjs';
import { DEDICATED, LIMITS_SOURCE, MAX_DOCS_PER_INDEX_REQUEST, SERVERLESS, SLA_MIN_REPLICAS } from './limits.mjs';

const product = (...values) => derive(values, (...known) => known.reduce((a, b) => a * b, 1));
const round = (value, digits = 2) => value === null ? null : Math.round(value * 10 ** digits) / 10 ** digits;
const weakest = (labels) => labels.includes('assumed') ? 'assumed' : labels.includes('supplied') ? 'supplied' : 'measured';

function demandSources(workload, n, label) {
    const sources = [];
    const rate = n('peak_offered_qps');
    if (rate !== null) sources.push({ source: 'peak_rate', low: rate, high: rate, provenance: label('peak_offered_qps') });
    const userFields = ['users', 'active_fraction', 'turns_per_active_user', 'requests_per_turn', 'active_hours', 'peak_factor'];
    const daily = n('daily_requests') ?? product(n('users', 0, Infinity, true), n('active_fraction', 0, 1),
        n('turns_per_active_user'), n('requests_per_turn'));
    const hours = n('active_hours', Number.MIN_VALUE, 24);
    const mean = derive([daily, hours], (requests, activeHours) => requests / (activeHours * 3600));
    const fromUsers = product(mean, n('peak_factor', 1));
    if (fromUsers !== null) {
        const fields = n('daily_requests') !== null ? ['daily_requests', 'active_hours', 'peak_factor'] : userFields;
        sources.push({ source: 'users', low: fromUsers, high: fromUsers, provenance: weakest(fields.map(label)) });
    }
    if (workload.concurrency != null) {
        const c = object(workload.concurrency, 'concurrency');
        const inFlight = number(c.in_flight, 'concurrency.in_flight', Number.MIN_VALUE);
        const low = number(c.response_ms_low, 'concurrency.response_ms_low', Number.MIN_VALUE);
        const high = number(c.response_ms_high, 'concurrency.response_ms_high', Number.MIN_VALUE) ?? low;
        requireInput(low === null || high >= low, 'concurrency', 'response_ms_low must not exceed response_ms_high');
        // With only an upper response time (for example the latency target), the rate is a lower bound.
        if (inFlight !== null && high !== null) {
            sources.push({ source: 'concurrency', low: inFlight / (high / 1000),
                high: low === null ? null : inFlight / (low / 1000),
                provenance: weakest([label('concurrency.in_flight'), label('concurrency.response_ms')]) });
        }
    }
    return { sources, daily, mean, rate, fromUsers };
}

function ingestionModel(raw) {
    if (raw == null) return { known: false, writes: null, docs_per_second: null, requests_per_second: null };
    const ing = object(raw, 'ingestion');
    const tag = (field) => provenanceOf(ing.provenance, field, 'ingestion.provenance');
    let docs = number(ing.docs_per_second, 'ingestion.docs_per_second');
    let requests = number(ing.requests_per_second, 'ingestion.requests_per_second');
    let batch = number(ing.docs_per_request, 'ingestion.docs_per_request', 1);
    const derived = [];
    if (docs === null && requests !== null && batch !== null) { docs = requests * batch; derived.push('docs_per_second'); }
    if (requests === null && docs !== null && batch !== null) { requests = docs / batch; derived.push('requests_per_second'); }
    if (batch === null && docs !== null && requests) { batch = docs / requests; derived.push('docs_per_request'); }
    if (!derived.length && docs !== null && requests !== null && batch !== null) {
        requireInput(Math.abs(docs - requests * batch) <= 0.01 * Math.max(docs, requests * batch), 'ingestion',
            'docs_per_second must equal requests_per_second × docs_per_request; reconcile the counts first');
    }
    const dedup = flag(ing.retries_deduplicated, 'ingestion.retries_deduplicated');
    const burst = number(ing.burst_seconds, 'ingestion.burst_seconds');
    const fields = ['docs_per_second', 'requests_per_second', 'docs_per_request', 'burst_seconds'];
    const labels = Object.fromEntries(fields.map((field) => [field, derived.includes(field) ? 'derived' : tag(field)]));
    // A derived rate is only as strong as the two rates it came from.
    const rates = ['docs_per_second', 'requests_per_second', 'docs_per_request'];
    const basis = Object.fromEntries(fields.map((field) => [field, derived.includes(field)
        ? weakest(rates.filter((other) => other !== field).map(tag)) : tag(field)]));
    return {
        known: true, docs_per_second: docs, requests_per_second: requests, docs_per_request: batch,
        burst_seconds: burst, retries_deduplicated: dedup, provenance: labels, basis,
        writes: docs === null && requests === null ? null : (docs ?? 0) > 0 || (requests ?? 0) > 0,
        docs_per_request_ok: batch === null ? null : batch <= MAX_DOCS_PER_INDEX_REQUEST,
    };
}

function indexModel(input, corpus) {
    const list = input.indexes == null ? [{ id: 'all', storage_gb: corpus.storage_gb, vector_gb: corpus.vector_gb,
        document_count: corpus.document_count, query_share: 1, ingest_share: 1 }] : array(input.indexes, 'indexes');
    const indexes = list.map((raw) => {
        const row = object(raw, 'index');
        return {
            id: row.id == null ? 'index' : alias(row.id, 'index.id'), storage_gb: number(row.storage_gb, 'index.storage_gb'),
            vector_gb: number(row.vector_gb, 'index.vector_gb'),
            document_count: number(row.document_count, 'index.document_count', 0, Infinity, true),
            query_share: number(row.query_share, 'index.query_share', 0, 1),
            ingest_share: number(row.ingest_share, 'index.ingest_share', 0, 1),
        };
    });
    requireInput(indexes.length > 0, 'indexes', 'expected at least one index');
    const sum = (key) => indexes.every((row) => row[key] !== null) ? indexes.reduce((a, row) => a + row[key], 0) : null;
    // Complete shares must account for the whole load; partial shares leave residual load unassigned.
    for (const key of ['query_share', 'ingest_share']) {
        const total = sum(key);
        requireInput(total === null || Math.abs(total - 1) <= 0.001, `indexes.${key}`, 'shares must total 1 across all indexes');
    }
    // A stated corpus total must agree with the per-index sum.
    for (const key of ['storage_gb', 'vector_gb', 'document_count']) {
        const total = sum(key);
        requireInput(input.indexes == null || corpus[key] === null || total === null ||
            Math.abs(total - corpus[key]) <= 0.01 * Math.max(total, corpus[key]), `corpus.${key}`,
        'does not match the per-index sum; reconcile the totals');
    }
    return { indexes, storage: sum('storage_gb') ?? corpus.storage_gb, vectors: sum('vector_gb') ?? corpus.vector_gb };
}

function vectorEstimate(corpus) {
    if (corpus.vectors == null) return null;
    const v = object(corpus.vectors, 'corpus.vectors');
    const dims = number(v.dimensions, 'vectors.dimensions', 1, 4096, true);
    const bytes = number(v.bytes_per_dimension, 'vectors.bytes_per_dimension', Number.MIN_VALUE);
    return derive([number(v.count, 'vectors.count', 0, Infinity, true), dims, bytes], (count, d, b) => count * d * b / 1e9);
}

// A share-less split is safe only when the whole load fits one index's cap.
function perIndexLoad(total, share, cap) {
    if (total === null) return null;
    if (share !== null) return total * share;
    return total <= cap ? total : null;
}

function qualify(candidate, ctx) {
    const model = choice(candidate.model, ['dedicated', 'serverless'], 'candidate.model');
    const failed = [];
    const missing = [];
    const check = (name, value) => {
        if (value === false) failed.push(name);
        if (value === null) missing.push(name);
    };
    const regionTier = flag(candidate.region_tier_supported ?? candidate.region_ok, 'region_tier_supported');
    check('region_tier_supported', regionTier);
    const capacity = capacityStatus(candidate);
    if (capacity === false) failed.push('region_capacity');
    for (const key of ['features_ok', 'object_limits_ok']) check(key, flag(candidate[key], key));
    const deployability = regionTier === false || capacity === false ? 'blocked' :
        regionTier === true && capacity === true ? 'confirmed' : 'unconfirmed';
    const { searchLoad, ingest, indexes } = ctx;
    let sizing = {};
    if (model === 'serverless') {
        requireInput(candidate.topologies == null && candidate.minimum_replicas == null && candidate.tier == null &&
            candidate.storage_gb_per_partition == null && candidate.vector_gb_per_partition == null,
        'serverless', 'do not specify a Dedicated tier or topology');
        if (candidate.availability_ok !== undefined) check('availability_ok', flag(candidate.availability_ok, 'availability_ok'));
        const limit = (name, value, cap) => check(name, value === null ? null : value <= cap);
        limit('serverless_index_count', indexes.length, SERVERLESS.max_indexes);
        for (const index of indexes) {
            const suffix = indexes.length > 1 ? `:${index.id}` : '';
            limit(`serverless_index_gb${suffix}`, index.storage_gb, SERVERLESS.max_index_gb);
            limit(`serverless_vector_gb${suffix}`, index.vector_gb, SERVERLESS.max_vector_gb_per_index);
            limit(`serverless_query_qps${suffix}`, perIndexLoad(searchLoad, index.query_share,
                SERVERLESS.max_query_qps_per_index), SERVERLESS.max_query_qps_per_index);
            if (ingest.writes !== false) {
                limit(`serverless_index_requests_per_second${suffix}`, perIndexLoad(ingest.requests_per_second,
                    index.ingest_share, SERVERLESS.max_index_requests_per_second_per_index),
                SERVERLESS.max_index_requests_per_second_per_index);
            }
        }
        sizing = { availability: 'built_in_read_write_sla' };
    } else {
        sizing = dedicatedSizing(candidate, ctx, check);
    }
    if (ingest.docs_per_request_ok === false) failed.push('docs_per_request');
    const unique = (list) => [...new Set(list)];
    const priceRegion = ctx.pricing?.region ?? null;
    const regionMismatch = priceRegion !== null && candidate.region != null && candidate.region !== priceRegion;
    if (regionMismatch) missing.push('pricing_region');
    const cost = regionMismatch ? { monthly_cost: null, basis: null } : priceOf(model, candidate, sizing, ctx);
    // List prices make a Dedicated budget miss certain; a Serverless estimate is only as strong as its usage basis.
    if (ctx.budget !== null) {
        const floor = cost.cost_model?.storage_monthly ?? null;
        if (cost.monthly_cost === null) {
            if (floor !== null && floor > ctx.budget) failed.push('monthly_budget');
            else missing.push(model === 'serverless' ? 'serverless_cu_usage' : 'monthly_budget');
        } else if (cost.monthly_cost > ctx.budget) {
            (model === 'dedicated' || cost.basis === 'measured' ? failed : missing).push('monthly_budget');
        }
    }
    return {
        model, ...sizing, deployability,
        status: failed.length ? 'excluded' : missing.length ? 'inconclusive' : 'eligible',
        reasons: unique([...failed, ...missing]),
        monthly_cost: cost.monthly_cost,
        monthly_cost_basis: cost.basis,
        monthly_cost_scope: model === 'serverless' ? 'compute_and_storage' : 'search_units_only',
        ...(cost.cost_model ? { serverless_cost: cost.cost_model } : {}),
    };
}

function dedicatedSizing(candidate, ctx, check) {
    const { storage, vectors, floor, indexes } = ctx;
    const tier = candidate.tier == null ? null : choice(candidate.tier, Object.keys(DEDICATED), 'candidate.tier');
    const table = tier ? DEDICATED[tier] : {};
    const capacity = (key) => number(candidate[key], key, Number.MIN_VALUE) ?? table[key] ?? null;
    const perPartition = capacity('storage_gb_per_partition');
    const vectorPerPartition = capacity('vector_gb_per_partition');
    const partitionsFor = (size, quota) => size === 0 ? 1 :
        derive([size, quota], (used, limit) => Math.max(1, Math.ceil(used / limit)));
    const storagePartitions = partitionsFor(storage, perPartition);
    const vectorPartitions = partitionsFor(vectors, vectorPerPartition);
    const explicitFloor = number(candidate.minimum_replicas, 'minimum_replicas', 1, Infinity, true);
    const minimumReplicas = floor === null && explicitFloor === null ? null : Math.max(floor ?? 1, explicitFloor ?? 1);
    // Explicit and generated topologies pass the same verified tier limits; without a tier the limits are unverified.
    const withinTier = ({ partitions, replicas }) => table.partitions.includes(partitions) &&
        replicas <= table.max_replicas && partitions * replicas <= table.max_search_units;
    let options;
    let rejectedTopologies = [];
    if (candidate.topologies != null) {
        const supplied = array(candidate.topologies, 'topologies').map((item) => {
            const pair = object(item, 'topology');
            const partitions = number(pair.partitions, 'partitions', 1, Infinity, true);
            const replicas = number(pair.replicas, 'replicas', 1, Infinity, true);
            requireInput(partitions !== null && replicas !== null, 'topology', 'requires partitions and replicas');
            return { partitions, replicas };
        });
        if (tier) {
            options = supplied.filter(withinTier);
            rejectedTopologies = supplied.filter((pair) => !withinTier(pair));
            if (!options.length) check('topology_within_tier_limits', false);
        } else {
            options = supplied;
            check('tier_limits_verified', null);
        }
    } else if (tier) {
        options = [];
        for (const partitions of table.partitions) {
            for (let replicas = 1; replicas <= table.max_replicas; replicas++) {
                if (partitions * replicas <= table.max_search_units) options.push({ partitions, replicas });
            }
        }
    } else {
        options = null;
    }
    check('storage_partitions', storagePartitions === null ? null : true);
    check('vector_partitions', vectorPartitions === null ? null : true);
    check('minimum_replicas', minimumReplicas === null ? null : true);
    check('topologies', options === null ? null : true);
    if (tier) {
        const maxIndexes = table.max_indexes_per_partition ? null : table.max_indexes;
        if (maxIndexes !== null) check('index_count', indexes.length <= maxIndexes);
        for (const index of indexes) {
            if (index.document_count !== null) {
                check(`max_documents_per_index${indexes.length > 1 ? `:${index.id}` : ''}`,
                    index.document_count <= table.max_documents_per_index);
            }
        }
        if (table.max_index_gb) {
            for (const index of indexes) {
                check(`max_index_gb${indexes.length > 1 ? `:${index.id}` : ''}`,
                    index.storage_gb === null ? null : index.storage_gb <= table.max_index_gb);
            }
        }
    }
    let compatible = [];
    let topology = null;
    if ([storagePartitions, vectorPartitions, minimumReplicas, options].every((field) => field !== null)) {
        const needed = Math.max(storagePartitions, vectorPartitions);
        compatible = options.filter(({ partitions, replicas }) => partitions >= needed && replicas >= minimumReplicas &&
            (!table.max_indexes_per_partition ||
                indexes.length <= Math.min(table.max_indexes, table.max_indexes_per_partition * partitions)))
            .sort((a, b) => a.partitions * a.replicas - b.partitions * b.replicas || a.partitions - b.partitions);
        topology = compatible[0] ?? null;
        check('supported_topology', topology !== null);
    }
    return {
        tier, rejected_topologies: rejectedTopologies, storage_partitions: storagePartitions, vector_partitions: vectorPartitions,
        minimum_replicas: minimumReplicas, topology,
        search_units: topology ? topology.partitions * topology.replicas : null,
        valid_topologies: compatible.length,
        topology_options: compatible.slice(0, 8),
    };
}

function pricingBasis(raw) {
    if (raw == null) return null;
    const p = object(raw, 'pricing');
    const currency = p.currency;
    requireInput(typeof currency === 'string' && /^[A-Z]{3}$/.test(currency), 'pricing.currency', 'expected a three-letter currency');
    const source = choice(p.source, ['azure_retail_prices_api', 'price_sheet', 'negotiated', 'user_supplied'], 'pricing.source');
    requireInput(typeof p.retrieved_on === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(p.retrieved_on), 'pricing.retrieved_on',
        'expected YYYY-MM-DD');
    const rates = object(p.rates, 'pricing.rates');
    for (const [key, value] of Object.entries(rates)) number(value, `pricing.rates.${key}`);
    const hours = number(p.hours_per_month, 'pricing.hours_per_month', 1, 744);
    return { currency, source, retrieved_on: p.retrieved_on, region: p.region ?? null, rates,
        hours_per_month: hours ?? 730, hours_basis: hours === null ? 'assumed_730' : 'supplied' };
}

// Serverless bills CU-hours plus GB-months. Compute is a monthly total or monthly volume × CU-hours per request
// (x-ms-azs-compute-units-consumed). Learn publishes no workload conversion, so without usage the plan applies the
// documented header example as an assumed rate until a sample is measured.
const ASSUMED_CU_HOURS_PER_REQUEST = { value: 0.000066667,
    source: 'Example x-ms-azs-compute-units-consumed value in Learn (serverless-cost-optimization); not a benchmark of this workload' };

function priceOf(model, candidate, sizing, { pricing, storage, volume }) {
    const none = { monthly_cost: null, basis: null };
    if (model === 'dedicated') {
        if (!pricing) return none;
        const rate = number(pricing.rates[sizing.tier], 'rate');
        if (rate == null || !sizing.search_units) return none;
        return { monthly_cost: round(sizing.search_units * rate * pricing.hours_per_month), basis: 'list_price' };
    }
    const tag = (field) => provenanceOf(candidate.usage_provenance, field, 'usage_provenance');
    const monthlyCu = number(candidate.cu_hours_per_month, 'cu_hours_per_month');
    const perQuery = number(candidate.cu_hours_per_query, 'cu_hours_per_query', Number.MIN_VALUE, 1);
    requireInput(monthlyCu === null || perQuery === null, 'serverless usage', 'supply cu_hours_per_month or cu_hours_per_query, not both');
    let cuHours = null;
    let basis = null;
    let conversion = null;
    if (monthlyCu !== null) {
        cuHours = monthlyCu;
        basis = tag('cu_hours_per_month');
        conversion = { cu_hours_per_month: monthlyCu, provenance: basis };
    } else if (volume.queries !== null) {
        const rate = perQuery ?? ASSUMED_CU_HOURS_PER_REQUEST.value;
        const rateLabel = perQuery !== null ? tag('cu_hours_per_query') : 'assumed';
        cuHours = volume.queries * rate;
        basis = weakest([rateLabel, volume.basis === 'daily_requests' ? 'supplied' : 'assumed']);
        conversion = { cu_hours_per_query: rate, provenance: rateLabel,
            source: perQuery !== null ? 'candidate.cu_hours_per_query' : ASSUMED_CU_HOURS_PER_REQUEST.source };
    }
    const cu = pricing?.rates.serverless_cu_hour ?? null;
    const gb = pricing?.rates.serverless_storage_gb_month ?? null;
    const storageMonthly = gb === null || storage === null ? null : round(storage * gb);
    const costModel = {
        cu_hour_rate: cu, storage_gb_month_rate: gb, storage_monthly: storageMonthly,
        monthly_queries: volume.queries, volume_basis: volume.basis,
        cu_conversion: conversion, estimated_cu_hours: cuHours === null ? null : round(cuHours), usage_basis: basis,
        indexing_cu: monthlyCu !== null ? 'included' : 'excluded',
        // Learn: an index stays active 10 minutes after its last request and consumes compute by size while active.
        active_index_cu: monthlyCu !== null ? 'included' : 'not_modeled',
        break_even: [],
    };
    if (cuHours === null || cu === null || storageMonthly === null) return { ...none, cost_model: costModel };
    return { monthly_cost: round(cuHours * cu + storageMonthly), basis, cost_model: costModel };
}

// The CU-hours (and CU-hours per query) at which Serverless costs the same as each priced Dedicated option.
function breakEven(rows) {
    const dedicated = rows.filter((row) => row.model === 'dedicated' && row.status !== 'excluded' && row.monthly_cost !== null);
    for (const row of rows.filter((r) => r.serverless_cost)) {
        const { cu_hour_rate: cu, storage_monthly: storage, monthly_queries: queries } = row.serverless_cost;
        if (cu === null || storage === null) continue;
        row.serverless_cost.break_even = dedicated.map((other) => {
            const hours = Math.max(0, (other.monthly_cost - storage) / cu);
            return { against: other.id, monthly_cost: other.monthly_cost, cu_hours_per_month: round(hours),
                cu_hours_per_query: queries ? Number((hours / queries).toPrecision(3)) : null };
        });
    }
}

function replayDraft(operation, target, ingest) {
    if (target === null || target <= 0) return null;
    const writes = ingest.writes && ingest.requests_per_second ? ingest.requests_per_second : null;
    const phases = [
        { name: 'smoke', offered_qps: 1, duration_seconds: 120, repeats: 1 },
        ...[0.25, 0.5, 0.75, 1].map((step) => ({ name: 'staircase', offered_qps: round(target * step), duration_seconds: 300,
            repeats: 1 })),
        { name: 'acceptance', offered_qps: round(target), duration_seconds: 900, repeats: 3 },
    ];
    if (ingest.writes !== false) {
        phases.push({ name: 'mixed', offered_qps: round(target), duration_seconds: 900, repeats: 3,
            write_requests_per_second: writes, docs_per_request: ingest.docs_per_request });
    }
    return { schema_version: 1, operation, target_alias: 'isolated-test', currency: 'USD', phases,
        note: 'Draft only. Set caps, write rates and target alias with the operator; zero spend means not approved.' };
}

function plan(input) {
    const base = envelope(input);
    const workload = object(input.workload, 'workload');
    const n = (key, min, max, integer) => number(workload[key], key, min, max, integer);
    const label = (field) => provenanceOf(workload.provenance, field, 'workload.provenance');
    const { sources, daily, mean, rate, fromUsers } = demandSources(workload, n, label);
    const peak = rate ?? fromUsers ?? (sources.length === 1 && sources[0].low === sources[0].high ? sources[0].low : null);
    const headroom = n('headroom_fraction');
    const current = derive([peak, headroom], (p, h) => p + p * h);
    const highOf = (s) => s.high ?? Infinity;
    const bracket = sources.length ? { low: Math.min(...sources.map((s) => s.low)),
        high: sources.some((s) => s.high === null) ? null : Math.max(...sources.map(highOf)) } : null;
    const disagree = sources.length > 1 && Math.max(...sources.map((s) => s.low)) > Math.min(...sources.map(highOf));
    const latency = n('mean_response_ms');
    const localFanout = n('local_search_ops_per_retrieve');
    const remoteFanout = n('remote_ops_per_retrieve');
    requireInput(base.operation === 'kb_retrieve' || (localFanout === null && remoteFanout === null), 'operation',
        'retrieve fan-out applies to kb_retrieve only');
    const corpusRaw = input.corpus == null ? {} : object(input.corpus, 'corpus');
    const rawVectors = vectorEstimate(corpusRaw);
    const corpus = { storage_gb: number(corpusRaw.storage_gb, 'storage_gb'),
        vector_gb: number(corpusRaw.vector_gb, 'vector_gb') ?? rawVectors,
        document_count: number(corpusRaw.document_count, 'document_count', 0, Infinity, true) };
    const corpusLabel = (field) => provenanceOf(corpusRaw.provenance, field, 'corpus.provenance');
    const ingest = ingestionModel(input.ingestion);
    const { indexes, storage, vectors } = indexModel(input, corpus);
    const requirements = input.requirements == null ? {} : object(input.requirements, 'requirements');
    // The SLA scope is the customer's choice: "read" (queries) or "read_write" (queries and indexing).
    // true derives it from the write stream; writes don't force the read/write SLA when only "read" is required.
    const rawSla = requirements.availability_sla;
    const sla = rawSla == null ? null : typeof rawSla === 'string'
        ? choice(rawSla, ['read', 'read_write'], 'availability_sla') : flag(rawSla, 'availability_sla');
    const slaKind = sla === null ? null : typeof sla === 'string' ? sla : !sla ? 'none'
        : ingest.writes === false ? 'read' : 'read_write';
    const floor = slaKind === null ? null : slaKind === 'none' ? 1 : SLA_MIN_REPLICAS[slaKind];
    const pricing = pricingBasis(input.pricing);
    // Serverless caps index search requests; a KB retrieve issues local_search_ops_per_retrieve of them.
    const searchLoad = (qps) => base.operation === 'kb_retrieve' ? product(qps, localFanout) : qps;
    const budget = number(requirements.monthly_budget, 'monthly_budget');
    // Monthly search requests for Serverless compute: daily volume when known, else the target sustained all month.
    const monthHours = pricing?.hours_per_month ?? 730;
    const requestsPerMonth = daily !== null ? daily * monthHours / 24 : current === null ? null : current * 3600 * monthHours;
    const volume = { queries: requestsPerMonth === null ? null : Math.round(searchLoad(requestsPerMonth)),
        basis: daily !== null ? 'daily_requests' : requestsPerMonth === null ? null : 'sustained_peak_upper_bound' };
    const ctx = { target: current, searchLoad: searchLoad(current), ingest, indexes, storage, vectors, floor, pricing, budget, volume };
    const rows = candidates(input.candidates ?? [], (candidate) => qualify(candidate, ctx));
    const highTarget = disagree && bracket.high !== null && headroom !== null ? bracket.high * (1 + headroom) : null;
    if (highTarget !== null) {
        const highCtx = { ...ctx, target: highTarget, searchLoad: searchLoad(highTarget) };
        const again = candidates(input.candidates ?? [], (candidate) => qualify(candidate, highCtx));
        for (const [index, row] of rows.entries()) {
            const { status, reasons, topology } = again[index];
            row.high_case = { target_qps: highTarget, status, reasons, topology: topology ?? null };
        }
    }
    breakEven(rows);

    const peakLabel = rate !== null ? label('peak_offered_qps') :
        sources.find((source) => source.low === peak)?.provenance ?? 'assumed';
    const inputs = { measured: [], supplied: [], assumed: [], unknown: [] };
    const note = (field, value, tag) => inputs[value === null ? 'unknown' : tag === 'derived' ? 'supplied' : tag].push(field);
    note('peak_offered_qps', peak, peakLabel);
    note('headroom_fraction', headroom, label('headroom_fraction'));
    note('index_storage_gb', storage, corpus.storage_gb !== null ? corpusLabel('storage_gb') : 'assumed');
    note('vector_gb', vectors, corpusRaw.vector_gb != null ? corpusLabel('vector_gb') : 'assumed');
    if (ingest.known) {
        const fields = ingest.writes === false ? ['docs_per_second', 'requests_per_second'] :
            ['docs_per_second', 'requests_per_second', 'docs_per_request', 'burst_seconds'];
        for (const field of fields) {
            note(`ingest_${field}`, ingest[field], ingest.basis[field]);
        }
    }
    const confidence = inputs.assumed.length || inputs.unknown.length ? 'assumed' : 'modeled';

    const gaps = [];
    if (current === 0) {
        gaps.push({ id: 'peak_offered_rate', measure: `Zero peak demand: confirm the ${base.operation} rate; there is nothing to benchmark.` });
    } else if (current === null || disagree || peakLabel === 'assumed') {
        gaps.push({ id: 'peak_offered_rate', measure: disagree ?
            `Measure the peak offered ${base.operation} rate; sources disagree (${round(bracket.low)}–${bracket.high === null ? 'open' : round(bracket.high)}/s).` :
            `Measure the peak offered ${base.operation} rate and confirm headroom; concurrency is not a rate.` });
    }
    if (storage === null || vectors === null || inputs.assumed.includes('index_storage_gb')) {
        gaps.push({ id: 'index_size', measure: 'Build a representative index slice with the final schema; read storageSize and vectorIndexSize.' });
    }
    if (!ingest.known || ingest.writes === null ||
        (ingest.writes && (ingest.retries_deduplicated !== true || ingest.burst_seconds === null))) {
        gaps.push({ id: 'ingestion_rate', measure: 'Measure unique documents/s and index requests/s at P95/P99 over 1 s, 1 min and 1 h, burst duration, docs per request, retries excluded.' });
    }
    if (indexes.length > 1 && indexes.some((row) => row.query_share === null || row.storage_gb === null)) {
        gaps.push({ id: 'index_split', measure: 'Measure per-index size and query/write share; Serverless limits apply per index.' });
    }
    if (sla === null) gaps.push({ id: 'availability_requirement', measure: 'Confirm whether an availability SLA is required.' });
    if (base.operation === 'kb_retrieve' && localFanout === null) {
        gaps.push({ id: 'retrieve_fanout', measure: 'Measure local search operations per knowledge-base retrieve; Serverless limits count index searches, not retrieves.' });
    }
    if (rows.some((row) => row.status !== 'excluded' && row.deployability === 'unconfirmed')) {
        gaps.push({ id: 'region_capacity', measure: 'Confirm the tier can be created in the region now (quota and capacity) or choose an alternative region.' });
    }
    if (!pricing) gaps.push({ id: 'pricing', measure: 'Look up current list or negotiated rates with source and date.' });
    if (rows.some((row) => row.model === 'serverless' && row.status !== 'excluded' && row.monthly_cost_basis !== 'measured')) {
        gaps.push({ id: 'serverless_cu_usage', measure: 'Replay a sample of real queries against a Serverless test index and read x-ms-azs-compute-units-consumed (CU-hours per request); multiply by monthly volume.' });
    }
    const eligible = rows.filter((row) => row.status === 'eligible');
    const benchmark = eligible.length && current > 0 ?
        `Benchmark ${eligible.map((row) => row.topology ? `${row.id} (${row.topology.partitions}P×${row.topology.replicas}R)` : row.id).join(', ')} at ${round(current)}/s; sizing proves no throughput.` :
        null;
    const next = gaps[0]?.measure ?? benchmark ?? 'No eligible option; revisit candidate tiers or requirements.';
    const costs = rows.filter((row) => row.status !== 'excluded' && row.monthly_cost !== null).map((row) => row.monthly_cost);

    return {
        ...base,
        evidence: 'estimate_only',
        confidence,
        demand: {
            daily_requests: daily, active_mean_qps: mean, peak_offered_qps: peak, burst_qps: n('burst_qps'),
            headroom_fraction: headroom, growth_factor: n('growth_factor', 0), current_target_qps: current,
            projected_target_qps: product(current, n('growth_factor', 0)),
            current_local_search_ops_per_second: product(current, localFanout),
            current_remote_ops_per_second: product(current, remoteFanout),
            estimated_in_flight_at_target: derive([current, latency], (qps, ms) => qps * (ms / 1000)),
            sources, bracket_qps: bracket, target_bracket_qps: bracket && headroom !== null ?
                { low: bracket.low * (1 + headroom), high: bracket.high === null ? null : bracket.high * (1 + headroom) } : null,
            sources_disagree: disagree,
        },
        ingestion: { ...ingest, known: undefined },
        indexes: indexes.length,
        corpus: { storage_gb: storage, vector_gb: vectors, vector_gb_basis: corpus.vector_gb === rawVectors && rawVectors !== null ?
            'raw_lower_bound' : vectors === null ? null : 'supplied' },
        availability: { sla: slaKind, minimum_replicas: floor },
        provenance: {
            daily_requests: n('daily_requests') !== null ? 'supplied' : daily !== null ? 'derived' : 'unknown',
            peak_offered_qps: rate !== null ? 'supplied' : peak !== null ? 'derived' : 'unknown',
            current_target_qps: current !== null ? 'derived' : 'unknown',
        },
        limits_source: LIMITS_SOURCE,
        pricing,
        candidates: rows,
        replay_draft: replayDraft(base.operation, current, ingest),
        next_experiment: next,
        handoff: {
            advisor_ran: true, decision: 'plan_only', confidence,
            tested_boundary: 'Nothing measured; options are starting points for a benchmark, not a recommendation.',
            inputs,
            options_to_test: current === 0 ? [] : eligible.map(({ id, topology, monthly_cost: cost, monthly_cost_basis: basis, deployability }) =>
                ({ id, topology, monthly_cost: cost, monthly_cost_basis: basis, deployability }))
                .sort((a, b) => (a.monthly_cost ?? Infinity) - (b.monthly_cost ?? Infinity)),
            not_yet_qualified: rows.filter((row) => row.status === 'inconclusive').map(({ id, reasons }) => ({ id, reasons })),
            rejected: rows.filter((row) => row.status === 'excluded').map(({ id, reasons }) => ({ id, reasons })),
            cost_range: costs.length ? { low: Math.min(...costs), high: Math.max(...costs), currency: pricing.currency,
                basis: `${pricing.source} ${pricing.retrieved_on}; ${pricing.hours_basis} h/month; list prices; Serverless compute per monthly_cost_basis` } : null,
            evidence_gaps: gaps.map(({ id }) => id),
            next_experiment: next,
        },
    };
}

runCli({ plan, evaluate }, 'node advise.mjs <plan|evaluate> <input.json|-> [--out <folder>]');
