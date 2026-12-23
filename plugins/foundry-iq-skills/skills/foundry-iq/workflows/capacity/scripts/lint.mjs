import { pathToFileURL } from 'node:url';
import { alias, array, candidates, fail, number, object, parseArgs, readJson, requireInput, writeArtifacts } from './input.mjs';

// Rules cite Microsoft Learn (verified 2026-12-21):
// https://learn.microsoft.com/azure/search/search-performance-tips
// https://learn.microsoft.com/azure/search/search-limits-quotas-capacity#api-request-limits
// https://learn.microsoft.com/rest/api/searchservice/documents/search-post ($skip <= 100,000)
const SOURCES = {
    partial_terms: 'https://learn.microsoft.com/azure/search/search-performance-tips',
    expansion_cap: 'https://learn.microsoft.com/azure/search/search-limits-quotas-capacity#api-request-limits',
    skip: 'https://learn.microsoft.com/rest/api/searchservice/documents/search-post',
    paging: 'https://learn.microsoft.com/azure/search/search-pagination-page-layout#paging-through-a-large-number-of-results',
    attributes: 'https://learn.microsoft.com/azure/search/search-performance-tips',
};
const MAX_SKIP = 100000;
const HIGH_SKIP = 1000;
const MAX_PATTERN_CHARS = 1000;

function terms(search) {
    return search.match(/\/(?:[^/\\]|\\.)+\/|"[^"]*"|\S+/g) ?? [];
}

function fieldNames(expression) {
    if (typeof expression !== 'string') return [];
    return [...expression.replace(/'(?:[^']|'')*'/g, '').matchAll(/([A-Za-z_][A-Za-z0-9_]*)(?:\/[A-Za-z_][A-Za-z0-9_/]*)?/g)].map((match) => match[1]);
}

export function lint(input) {
    object(input, 'input');
    requireInput(input.schema_version === 1, 'schema_version', 'expected 1');
    const findings = [];
    const used = new Set();
    const add = (severity, rule, query, message, source) => {
        if (!findings.some((f) => f.rule === rule && f.query === query)) findings.push({ severity, rule, query, message, source });
    };
    candidates(input.queries ?? [], (raw) => raw); // validates unique aliases
    for (const raw of array(input.queries ?? [], 'queries')) {
        const q = object(raw, 'query');
        const id = alias(q.id, 'query.id');
        const search = typeof q.search === 'string' ? q.search : '';
        const full = q.query_type === 'full';
        for (const term of terms(search)) {
            const regex = full && term.startsWith('/') && term.endsWith('/') && term.length > 2;
            const body = term.replace(/^[+-]/, '');
            const leading = full && /^[*?]./.test(body);
            const infix = /[*?]/.test(body.slice(0, -1).replace(/^[*?]/, '')) && full;
            if (regex) {
                add('high', 'regex', id, 'Regular expression queries scan the index and are capped at 1,000 expansions; use n-gram or edge n-gram analyzers or exact filters.', SOURCES.partial_terms);
            } else if (leading || infix) {
                add('high', 'wildcard', id, 'Leading or infix wildcards are expensive partial-term searches capped at 1,000 expansions; prefer trailing prefixes or an n-gram analyzer field.', SOURCES.partial_terms);
            }
            if ((regex || body.endsWith('*')) && body.length > MAX_PATTERN_CHARS) {
                add('error', 'pattern_length', id, 'Prefix and regex terms are limited to 1,000 characters.', SOURCES.expansion_cap);
            }
        }
        const skip = number(q.skip, 'query.skip', 0, Infinity, true) ?? 0;
        if (skip > MAX_SKIP) add('error', 'skip_limit', id, '$skip cannot exceed 100,000; page with a sort and range filter on a unique key.', SOURCES.skip);
        else if (skip >= HIGH_SKIP) add('medium', 'deep_skip', id, 'High $skip values (thousands) increase latency; page with a sort and range filter on a unique key.', SOURCES.paging);
        if (q.count === true && skip > 0) {
            add('low', 'count_every_page', id, 'The total count does not change between pages; request count on the first page only.', SOURCES.paging);
        }
        for (const name of [...fieldNames(q.filter), ...fieldNames(q.orderby), ...array(q.facets ?? [], 'facets').map(String)]) {
            used.add(name);
        }
    }
    let unused = [];
    if (input.index != null) {
        const fields = array(object(input.index, 'index').fields, 'index.fields');
        const keywords = new Set(['eq', 'ne', 'gt', 'ge', 'lt', 'le', 'and', 'or', 'not', 'any', 'all', 'asc', 'desc', 'search', 'geo', 'true', 'false', 'null']);
        unused = fields.map((raw) => object(raw, 'field')).filter((field) =>
            (field.filterable || field.sortable || field.facetable) && !used.has(field.name) && !keywords.has(field.name) && !field.key)
            .map((field) => ({ name: field.name, attributes: ['filterable', 'sortable', 'facetable'].filter((key) => field[key]) }));
        if (unused.length) {
            add('medium', 'unused_attributes', null,
                `${unused.length} field(s) are filterable, sortable or facetable but unused by the sampled queries; these attributes can quadruple storage. Confirm before removing (requires a rebuild).`,
                SOURCES.attributes);
        }
    }
    const order = { error: 0, high: 1, medium: 2, low: 3 };
    findings.sort((a, b) => order[a.severity] - order[b.severity]);
    return {
        schema_version: 1, evidence: 'static_lint', queries: (input.queries ?? []).length, findings, unused_attributes: unused,
        benchmark_ready: !findings.some((finding) => ['error', 'high'].includes(finding.severity)),
        note: 'Fix or accept high findings before benchmarking; the benchmark should use the shapes you will ship.',
    };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const { positional, out } = parseArgs(process.argv.slice(2));
    try {
        requireInput(positional.length === 1, 'usage', 'node lint.mjs <query-shapes.json|-> [--out <folder>]');
        const result = lint(readJson(positional[0]));
        writeArtifacts(out, { 'lint.json': result });
        console.log(JSON.stringify(result, null, 2));
    } catch (error) {
        fail(error);
    }
}
