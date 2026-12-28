import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export class InputError extends Error {}

export function requireInput(ok, field, expected) {
    if (!ok) throw new InputError(`${field}: ${expected}`);
}

export function object(value, field) {
    requireInput(value !== null && typeof value === 'object' && !Array.isArray(value), field, 'expected an object');
    return value;
}

export function array(value, field) {
    requireInput(Array.isArray(value), field, 'expected an array');
    return value;
}

export function number(value, field, min = 0, max = Infinity, integer = false) {
    if (value == null) return null;
    requireInput(Number.isFinite(value) && value >= min && value <= max &&
        (!integer || Number.isSafeInteger(value)), field, 'expected a number in the documented unit and range');
    return value;
}

export function flag(value, field) {
    if (value == null) return null;
    requireInput(typeof value === 'boolean', field, 'expected true, false or null');
    return value;
}

export function alias(value, field) {
    requireInput(typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(value), field,
        'expected a short sanitized alias');
    return value;
}

export function choice(value, options, field) {
    requireInput(options.includes(value), field, `expected ${options.join(' or ')}`);
    return value;
}

export function envelope(value) {
    object(value, 'input');
    requireInput(value.schema_version === 1, 'schema_version', 'expected 1');
    choice(value.operation, ['index_query', 'kb_retrieve'], 'operation');
    return { schema_version: 1, operation: value.operation };
}

export function candidates(list, convert) {
    const seen = new Set();
    return array(list, 'candidates').map((item) => {
        const row = object(item, 'candidate');
        const id = alias(row.id, 'candidate.id');
        requireInput(!seen.has(id), 'candidate.id', 'duplicate alias');
        seen.add(id);
        return { id, ...convert(row) };
    });
}

export function derive(inputs, calculate) {
    if (inputs.some((input) => input == null)) return null;
    const result = calculate(...inputs);
    requireInput(Number.isFinite(result), 'calculation', 'result is out of range');
    return result;
}

// measured: observed telemetry or a benchmark; supplied: stated by the user
// without a measurement; assumed: a planning guess. Unlabeled means assumed.
export const PROVENANCE = ['measured', 'supplied', 'assumed'];

export function provenanceOf(map, field, label = 'provenance') {
    if (map == null) return 'assumed';
    const value = object(map, label)[field];
    return value == null ? 'assumed' : choice(value, PROVENANCE, `${label}.${field}`);
}

export function readText(file) {
    try {
        return readFileSync(file === '-' ? 0 : file, 'utf8').replace(/^\uFEFF/, '');
    } catch {
        throw new InputError('input: unable to read the supplied file or stdin');
    }
}

export function readJson(file) {
    const contents = readText(file);
    try {
        return JSON.parse(contents);
    } catch {
        throw new InputError('input: invalid JSON');
    }
}

// Splits `--out <dir>` from positional arguments.
export function parseArgs(argv) {
    const positional = [];
    let out = null;
    for (let index = 0; index < argv.length; index++) {
        if (argv[index] === '--out') {
            requireInput(argv[index + 1] && !argv[index + 1].startsWith('--'), '--out', 'expected a folder');
            out = argv[++index];
        } else {
            positional.push(argv[index]);
        }
    }
    return { positional, out };
}

// Writes each named artifact under the user-chosen folder and returns the paths.
export function writeArtifacts(out, files) {
    if (!out) return [];
    mkdirSync(out, { recursive: true });
    return Object.entries(files).map(([name, contents]) => {
        const path = join(out, name);
        writeFileSync(path, typeof contents === 'string' ? contents : `${JSON.stringify(contents, null, 2)}\n`);
        return path;
    });
}

// Capacity is confirmed only by nonblank evidence scoped to the candidate's region, tier and topology.
// Returns true, false (capacity known unavailable) or null (unconfirmed).
export function capacityStatus(row, scope = {}) {
    const stated = flag(row.capacity_confirmed, 'capacity_confirmed');
    if (stated !== true) return stated;
    const evidence = row.capacity_evidence;
    if (evidence === null || typeof evidence !== 'object' || Array.isArray(evidence)) return null;
    const text = (value) => typeof value === 'string' && value.trim().length > 0;
    if (!['region', 'reference'].every((key) => text(evidence[key]))) return null;
    if (!(typeof evidence.checked_on === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(evidence.checked_on))) return null;
    const region = scope.region ?? row.region;
    if (!text(region) || evidence.region !== region) return null;
    const tier = scope.tier ?? row.tier;
    if (tier != null && evidence.tier !== tier) return null;
    const topology = scope.topology;
    if (topology && evidence.search_units != null && evidence.search_units < topology.partitions * topology.replicas) return null;
    return true;
}

export function fail(error) {
    if (!(error instanceof InputError)) throw error;
    console.error(error.message);
    process.exitCode = 2;
}

export function runCli(modes, usage) {
    const { positional: [mode, file, ...extra], out } = parseArgs(process.argv.slice(2));
    if ((mode === '--help' || mode === '-h') && !file) {
        console.log(usage);
        return;
    }
    try {
        requireInput(Object.hasOwn(modes, mode) && file && !extra.length, 'usage', usage);
        const result = modes[mode](readJson(file));
        writeArtifacts(out, { [`${mode.replace(/^-+/, '')}.json`]: result });
        console.log(JSON.stringify(result, null, 2));
    } catch (error) {
        fail(error);
    }
}
