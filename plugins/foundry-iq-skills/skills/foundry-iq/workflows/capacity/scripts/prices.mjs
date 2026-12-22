import { pathToFileURL } from 'node:url';
import { choice, fail, number, object, parseArgs, readJson, requireInput, writeArtifacts } from './input.mjs';

// Public, unauthenticated catalog; no subscription, credentials or resource calls.
// https://learn.microsoft.com/rest/api/cost-management/retail-prices/azure-retail-prices
const ENDPOINT = 'https://prices.azure.com/api/retail/prices';
const METERS = {
    basic: ['Basic Unit', '1 Hour'],
    s1: ['Standard S1 Unit', '1 Hour'],
    s2: ['Standard S2 Unit', '1 Hour'],
    s3: ['Standard S3 Unit', '1 Hour'],
    l1: ['Storage Optimized L1 Unit', '1 Hour'],
    l2: ['Storage Optimized L2 Unit', '1 Hour'],
    serverless_cu_hour: ['Serverless Compute Unit', '1 Hour'],
    serverless_storage_gb_month: ['Serverless Storage Data Stored', '1 GB/Month'],
};

export function lookupUrl(region, currency) {
    requireInput(/^[a-z0-9]{2,40}$/.test(region), 'region', 'expected an ARM region name such as eastus2');
    requireInput(/^[A-Z]{3}$/.test(currency), 'currency', 'expected a three-letter currency');
    const filter = `serviceName eq 'Azure Cognitive Search' and armRegionName eq '${region}' and priceType eq 'Consumption'`;
    return `${ENDPOINT}?api-version=2023-01-01-preview&currencyCode='${currency}'&$filter=${encodeURIComponent(filter)}`;
}

export async function lookupPrices(region, currency, fetchImpl = fetch, today = new Date().toISOString().slice(0, 10)) {
    let url = lookupUrl(region, currency);
    const items = [];
    let page = 0;
    for (; url && page < 10; page++) {
        requireInput(url.startsWith(ENDPOINT), 'lookup', 'unexpected pagination host');
        let response;
        try {
            response = await fetchImpl(url);
        } catch {
            requireInput(false, 'lookup', 'Retail Prices API unreachable; supply an offline price file with --offline');
        }
        requireInput(response.ok, 'lookup', `Retail Prices API returned ${response.status}; use --offline`);
        const body = await response.json();
        items.push(...(body.Items ?? []));
        url = body.NextPageLink ?? null;
    }
    const rates = {};
    const meters = [];
    for (const [key, [meterName, unit]] of Object.entries(METERS)) {
        const match = items.filter((item) => item.meterName === meterName && item.unitOfMeasure === unit &&
            item.type === 'Consumption' && (item.tierMinimumUnits ?? 0) === 0 &&
            String(item.effectiveStartDate ?? '').slice(0, 10) <= today)
            .sort((a, b) => String(b.effectiveStartDate).localeCompare(String(a.effectiveStartDate)))[0];
        rates[key] = match ? match.retailPrice : null;
        if (match) meters.push({ rate: key, meterName, unitOfMeasure: unit, effectiveStartDate: match.effectiveStartDate });
    }
    const complete = !url;
    return { currency, source: 'azure_retail_prices_api', retrieved_on: today, region, rates, meters, complete,
        scope: 'search_units_and_serverless_only',
        note: `Retail list prices effective on ${today}; negotiated, reserved or savings-plan rates may differ. S3 HD and Confidential Compute meters are not mapped; semantic ranker, agentic retrieval and model charges are excluded.${complete ? '' : ' Pagination stopped early; rates may be incomplete.'}` };
}

export function offlinePrices(input) {
    const p = object(input, 'prices');
    choice(p.source, ['price_sheet', 'negotiated', 'user_supplied', 'azure_retail_prices_api'], 'source');
    requireInput(typeof p.retrieved_on === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(p.retrieved_on), 'retrieved_on', 'expected YYYY-MM-DD');
    requireInput(/^[A-Z]{3}$/.test(p.currency ?? ''), 'currency', 'expected a three-letter currency');
    const rates = object(p.rates, 'rates');
    for (const [key, value] of Object.entries(rates)) number(value, `rates.${key}`);
    return { ...p, rates };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const { positional, out } = parseArgs(process.argv.slice(2));
    const usage = 'node prices.mjs --lookup <arm-region> [USD] [--out <folder>] | node prices.mjs --offline <prices.json|-> [--out <folder>]';
    try {
        const [mode, value, currency = 'USD'] = positional;
        requireInput(['--lookup', '--offline'].includes(mode) && value, 'usage', usage);
        const result = mode === '--lookup' ? await lookupPrices(value, currency) : offlinePrices(readJson(value));
        writeArtifacts(out, { 'pricing.json': result });
        console.log(JSON.stringify(result, null, 2));
    } catch (error) {
        fail(error);
    }
}
