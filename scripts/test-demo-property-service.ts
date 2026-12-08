import assert from 'node:assert/strict';
import { resetEnvCacheForTesting, resolveDemoAgencyDatabaseConfig } from '../src/lib/env.ts';
import { DemoPropertyService } from '../src/modules/demo/demo-property-service.ts';
import { DEMO_AGENCY_ID } from '../src/modules/demo/demo-agency-identity.ts';
import type { TenantContext } from '../src/types/tenant.ts';
import { POST as demoPropertySearchPost } from '../src/app/api/demo/properties/search/route.ts';

const DEMO_CONFIG = {
  supabaseUrl: 'https://demo-project.supabase.co',
  serviceRoleKey: 'sb_secret_test-only-service-role-secret',
};

const context: TenantContext = {
  agency: {
    id: DEMO_AGENCY_ID, slug: 'uqabai-demo-agency', name: 'UqabAI Demo Agency',
    verifiedDomains: [], status: 'active', rateLimitRpm: 60,
    monthlyMessageQuota: 0, currentMonthMessageCount: 0, timezone: 'Europe/Istanbul',
  },
  resolvedAt: new Date('2026-11-09T00:00:00.000Z'),
};

function property(id: string, changes: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    source_id: null,
    external_id: `DEMO-${id.slice(-3)}`,
    title: 'DEMO SAMPLE — Kadikoy Garden Apartment',
    slug: null,
    description: 'Fictional sample listing for integration testing.',
    listing_type: 'sale',
    property_type: 'apartment',
    status: 'available',
    price: 12500000,
    currency: 'TRY',
    rental_frequency: null,
    bedrooms: 2,
    bathrooms: 1.5,
    area_value: 105,
    area_unit: 'sqm',
    address: null,
    city: 'Istanbul',
    community: 'Kadikoy',
    sub_community: null,
    latitude: null,
    longitude: null,
    amenities: ['balcony'],
    features: { demo_notice: 'Synthetic sample only' },
    listing_url: 'https://uqabai-demo.example/properties/demo',
    featured: false,
    last_synced_at: null,
    last_verified_at: null,
    is_demo_sample: true,
    verification_status: 'unknown',
    published_at: null,
    created_at: '2026-11-01T00:00:00.000Z',
    updated_at: '2026-11-01T00:00:00.000Z',
    ...changes,
  };
}

const sampleRows = [
  property('90000000-0000-4000-8000-000000000101'),
  property('90000000-0000-4000-8000-000000000102', {
    title: 'DEMO SAMPLE — Besiktas Courtyard Townhouse',
    property_type: 'townhouse', city: 'Istanbul', community: 'Besiktas', price: 21800000,
  }),
  property('90000000-0000-4000-8000-000000000103', {
    title: 'DEMO SAMPLE — Sisli City Apartment', listing_type: 'rent', price: 32000,
    rental_frequency: 'monthly', bedrooms: 1, city: 'Istanbul', community: 'Sisli',
  }),
  property('90000000-0000-4000-8000-000000000104', { is_demo_sample: false, title: 'Non-demo control record' }),
];

const eligibilityService = new DemoPropertyService(DEMO_CONFIG, async () => Response.json([
  property('90000000-0000-4000-8000-000000000105', { status: 'under_offer' }),
  property('90000000-0000-4000-8000-000000000106', { status: 'sold' }),
]));
const eligibleOnly = await eligibilityService.searchProperties(context, { embedToken: 'ignored', filters: { page: 1, limit: 10 } });
assert.deepEqual(eligibleOnly.properties.map((item) => item.status), ['under_offer'], 'demo search excludes statuses outside available and under_offer');

const disabled = resolveDemoAgencyDatabaseConfig(false);
assert.equal(disabled, null, 'demo database config is unavailable while the feature flag is off');
assert.throws(
  () => resolveDemoAgencyDatabaseConfig(true),
  /configuration is incomplete/,
  'enabled demo fails closed when credentials are missing'
);
assert.throws(
  () => resolveDemoAgencyDatabaseConfig(true, 'http://demo-project.supabase.co', DEMO_CONFIG.serviceRoleKey),
  /configuration is invalid/,
  'demo database credentials require an HTTPS project URL'
);

const observations: Array<{ url: URL; method: string | null; apiKey: string | null; authorization: string | null }> = [];
const mockFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  const headers = new Headers(init?.headers);
  observations.push({
    url,
    method: init?.method ?? null,
    apiKey: headers.get('apikey'),
    authorization: headers.get('authorization'),
  });
  return Response.json(sampleRows.filter((row) => row.is_demo_sample === true), {
    headers: { 'content-range': '0-2/3' },
  });
};

const service = new DemoPropertyService(DEMO_CONFIG, mockFetch);
const facetRequest: { url?: URL; body?: string } = {};
const facetService = new DemoPropertyService(DEMO_CONFIG, async (input, init) => {
  facetRequest.url = new URL(String(input));
  facetRequest.body = String(init?.body);
  return Response.json({ inventoryCount: 1, cities: [{ name: 'London', count: 1 }], neighbourhoods: [], propertyTypes: [{ type: 'apartment', count: 1 }] });
});
const facets = await facetService.getInventoryFacets(context);
assert.equal(facets.inventoryCount, 1);
assert.equal(facetRequest.url?.pathname, '/rest/v1/rpc/get_inventory_facets');
assert.deepEqual(JSON.parse(facetRequest.body ?? '{}'), { p_demo_only: true }, 'demo aggregation explicitly restricts to demo rows');
const emptyFacets = await new DemoPropertyService(DEMO_CONFIG, async () => Response.json({ inventoryCount: 0, cities: [], neighbourhoods: [], propertyTypes: [] })).getInventoryFacets(context);
assert.deepEqual(emptyFacets, { inventoryCount: 0, cities: [], neighbourhoods: [], propertyTypes: [] });
await assert.rejects(() => new DemoPropertyService(DEMO_CONFIG, async () => Response.json({ inventoryCount: 2, cities: [], neighbourhoods: [], propertyTypes: [{ type: 'villa', count: 1 }] })).getInventoryFacets(context), /temporarily unavailable/, 'malformed or incomplete facets fail closed');
const invalidDemoFacets = [
  { inventoryCount: 1, cities: [{ name: 'London', count: 2 }], neighbourhoods: [], propertyTypes: [{ type: 'apartment', count: 1 }] },
  { inventoryCount: 1, cities: [{ name: 'London', count: 1 }, { name: 'Paris', count: 1 }], neighbourhoods: [], propertyTypes: [{ type: 'apartment', count: 1 }] },
  { inventoryCount: 1, cities: [{ name: 'London', count: 1 }], neighbourhoods: [{ name: 'Soho', city: 'London', count: 2 }], propertyTypes: [{ type: 'apartment', count: 1 }] },
  { inventoryCount: 1, cities: [{ name: 'London', count: 1 }], neighbourhoods: [{ name: 'Soho', city: 'Paris', count: 1 }], propertyTypes: [{ type: 'apartment', count: 1 }] },
  { inventoryCount: 3, cities: [{ name: 'London', count: 2 }], neighbourhoods: [{ name: 'Soho', city: 'London', count: 3 }], propertyTypes: [{ type: 'apartment', count: 3 }] },
  { inventoryCount: 4, cities: [{ name: 'London', count: 3 }], neighbourhoods: [{ name: 'Soho', city: 'London', count: 2 }, { name: 'Mayfair', city: 'London', count: 2 }], propertyTypes: [{ type: 'apartment', count: 4 }] },
  { inventoryCount: 1, cities: [{ name: 'London', count: 1 }], neighbourhoods: [], propertyTypes: [{ type: 'villa', count: 0 }] },
];
for (const invalid of invalidDemoFacets) {
  await assert.rejects(() => new DemoPropertyService(DEMO_CONFIG, async () => Response.json(invalid)).getInventoryFacets(context), /temporarily unavailable/);
}
const validPartialDemoFacets = { inventoryCount: 3, cities: [{ name: 'London', count: 2 }], neighbourhoods: [{ name: 'Soho', city: 'London', count: 1 }], propertyTypes: [{ type: 'apartment', count: 3 }] };
assert.deepEqual(await new DemoPropertyService(DEMO_CONFIG, async () => Response.json(validPartialDemoFacets)).getInventoryFacets(context), validPartialDemoFacets, 'missing optional geography does not reduce inventory total');
const validMultipleDemoFacets = { inventoryCount: 4, cities: [{ name: 'London', count: 2 }, { name: 'Paris', count: 2 }], neighbourhoods: [{ name: 'Soho', city: 'London', count: 1 }, { name: 'Soho', city: 'Paris', count: 2 }], propertyTypes: [{ type: 'apartment', count: 4 }] };
assert.deepEqual(await new DemoPropertyService(DEMO_CONFIG, async () => Response.json(validMultipleDemoFacets)).getInventoryFacets(context), validMultipleDemoFacets);
const result = await service.searchProperties(context, {
  embedToken: 'untrusted-demo-identifier',
  filters: { community: 'kadikoy', listingType: 'sale', page: 1, limit: 10 },
});
const observed = observations[0];
assert.equal(observed.method, 'GET', 'property lookup uses GET only');
assert.equal(observed.url.pathname, '/rest/v1/properties');
assert.equal(observed.url.searchParams.get('is_demo_sample'), 'eq.true', 'database query always restricts to demo records');
assert.equal(observed.url.searchParams.get('select')?.includes('is_demo_sample'), true);
assert.equal(observed.apiKey, DEMO_CONFIG.serviceRoleKey);
assert.equal(observed.authorization, null, 'new-format secret keys are not sent as bearer tokens');
assert.equal(result.total, 1);
assert.equal(result.properties[0].id, '90000000-0000-4000-8000-000000000101');
assert.equal(result.properties[0].is_demo_sample, true);

const currencyResult = await service.searchProperties(context, {
  embedToken: 'ignored', filters: { currency: 'TRY', minPrice: 10000000, page: 1, limit: 10 },
});
assert.equal(currencyResult.total, 2, 'demo price bounds are restricted to the requested currency');
const currencyOnly = await service.searchProperties(context, {
  embedToken: 'ignored', filters: { currency: 'TRY', page: 1, limit: 10 },
});
assert.equal(currencyOnly.total, 3, 'currency-only demo filters work');
const mixedCurrencyService = new DemoPropertyService(DEMO_CONFIG, async () => Response.json([
  property('90000000-0000-4000-8000-000000000201'),
  property('90000000-0000-4000-8000-000000000202', { currency: 'USD' }),
]));
const mixedCurrencyResults = await mixedCurrencyService.searchProperties(context, {
  embedToken: 'ignored', filters: { page: 1, limit: 10 },
});
assert.deepEqual(mixedCurrencyResults.properties.map((item) => item.currency), ['TRY', 'USD'], 'unconstrained demo search preserves mixed currencies');
const onlyTry = await mixedCurrencyService.searchProperties(context, {
  embedToken: 'ignored', filters: { currency: 'TRY', maxPrice: 20000000, page: 1, limit: 10 },
});
assert.deepEqual(onlyTry.properties.map((item) => item.currency), ['TRY'], 'demo bounds do not compare another currency');
const invalidCurrencyService = new DemoPropertyService(DEMO_CONFIG, async () => Response.json([
  property('90000000-0000-4000-8000-000000000203', { currency: 'ZZZ' }),
]));
await assert.rejects(invalidCurrencyService.searchProperties(context, {
  embedToken: 'ignored', filters: { page: 1, limit: 10 },
}), /temporarily unavailable/, 'invalid listing currency is rejected without default substitution');
await assert.rejects(service.searchProperties(context, {
  embedToken: 'ignored', filters: { minPrice: 1, page: 1, limit: 10 },
}), /temporarily unavailable/, 'price filters require explicit currency');

const detailRequest: { url?: URL } = {};
const detailService = new DemoPropertyService(DEMO_CONFIG, async (input) => {
  detailRequest.url = new URL(String(input));
  return Response.json([sampleRows[0]]);
});
const detail = await detailService.getPropertyById(context, '90000000-0000-4000-8000-000000000101');
assert.equal(detail?.title, sampleRows[0].title);
assert.equal(detailRequest.url?.searchParams.get('id'), 'eq.90000000-0000-4000-8000-000000000101');
assert.equal(detailRequest.url?.searchParams.get('is_demo_sample'), 'eq.true');

const missingDetailService = new DemoPropertyService(DEMO_CONFIG, async () => Response.json([]));
assert.equal(await missingDetailService.getPropertyById(context, '90000000-0000-4000-8000-000000000101'), null);
await assert.rejects(
  detailService.getPropertyById({ ...context, agency: { ...context.agency, id: 'other-agency' } }, '90000000-0000-4000-8000-000000000101'),
  /temporarily unavailable/,
  'property detail lookup rejects another agency identity'
);

const emptyService = new DemoPropertyService(DEMO_CONFIG, async () =>
  Response.json([], { headers: { 'content-range': '*/0' } })
);
const emptyResult = await emptyService.searchProperties(context, {
  embedToken: 'ignored', filters: { page: 1, limit: 5 },
});
assert.equal(emptyResult.total, 0);
assert.deepEqual(emptyResult.properties, []);

const malformedService = new DemoPropertyService(DEMO_CONFIG, async () => Response.json([{ id: 'not-a-property' }]));
await assert.rejects(
  malformedService.searchProperties(context, { embedToken: 'ignored', filters: { page: 1, limit: 5 } }),
  /temporarily unavailable/,
  'malformed database rows fail safely'
);

const nonDemoService = new DemoPropertyService(DEMO_CONFIG, async () =>
  Response.json([property('90000000-0000-4000-8000-000000000104', { is_demo_sample: false })])
);
await assert.rejects(
  nonDemoService.searchProperties(context, { embedToken: 'ignored', filters: { page: 1, limit: 5 } }),
  /temporarily unavailable/,
  'unexpected non-demo rows are rejected'
);

const failedService = new DemoPropertyService(DEMO_CONFIG, async () =>
  Response.json({ message: 'internal database details' }, { status: 500 })
);
await assert.rejects(
  failedService.searchProperties(context, { embedToken: 'ignored', filters: { page: 1, limit: 5 } }),
  (error: unknown) => error instanceof Error && error.message === 'Demo property search is temporarily unavailable.',
  'database errors are reduced to a safe generic error'
);

const networkFailureService = new DemoPropertyService(DEMO_CONFIG, async () => { throw new Error('private network detail'); });
await assert.rejects(
  networkFailureService.searchProperties(context, { embedToken: 'ignored', filters: { page: 1, limit: 5 } }),
  (error: unknown) => error instanceof Error && error.message === 'Demo property search is temporarily unavailable.',
  'network errors are reduced to a safe generic error'
);

const envKeys = ['DEMO_MODE_ENABLED', 'DEMO_AGENCY_SUPABASE_URL', 'DEMO_AGENCY_SUPABASE_SERVICE_ROLE_KEY'] as const;
const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
const routeRequest = () => new Request('http://localhost/api/demo/properties/search', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ filters: { page: 1, limit: 5 } }),
});
try {
  process.env.DEMO_MODE_ENABLED = 'false';
  delete process.env.DEMO_AGENCY_SUPABASE_URL;
  delete process.env.DEMO_AGENCY_SUPABASE_SERVICE_ROLE_KEY;
  resetEnvCacheForTesting();
  const disabledResponse = await demoPropertySearchPost(routeRequest());
  assert.equal(disabledResponse.status, 404, 'demo endpoint stays disabled by default');

  process.env.DEMO_MODE_ENABLED = 'true';
  process.env.DEMO_AGENCY_SUPABASE_URL = DEMO_CONFIG.supabaseUrl;
  delete process.env.DEMO_AGENCY_SUPABASE_SERVICE_ROLE_KEY;
  resetEnvCacheForTesting();
  const missingCredentialResponse = await demoPropertySearchPost(routeRequest());
  assert.equal(missingCredentialResponse.status, 503, 'enabled demo fails safely without required credentials');
  const missingCredentialBody = await missingCredentialResponse.json() as { error?: { message?: string } };
  assert.equal(missingCredentialBody.error?.message, 'Demo property search is temporarily unavailable.');
} finally {
  for (const key of envKeys) {
    const value = previousEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetEnvCacheForTesting();
}

console.log('Demo property service tests passed.');
