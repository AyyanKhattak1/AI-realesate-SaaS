import assert from 'node:assert/strict';
import { createEmbedPolicyDeniedResponse, evaluateEmbedPolicy, logEmbedPolicyDiagnostic } from '../src/lib/security/embed-policy-gate.ts';
import { CentralRegistryTenantRepository } from '../src/modules/tenant/central-registry-tenant-repository.ts';
import { RegistryTenantResolver } from '../src/modules/tenant/registry-tenant-resolver.ts';
import type { TenantEmbedPolicyDiagnosticReason } from '../src/types/tenant.ts';

const embedToken = `uqab_live_${'a'.repeat(64)}`;
const sentinel = 'synthetic-secret-sentinel';
const agencyId = 'aaaaaaaa-0000-4000-8000-000000000001';
const baseRows: Record<string, unknown[]> = {
  agency_embed_tokens: [{ agency_id: agencyId, status: 'active' }],
  agencies: [{ id: agencyId, slug: 'agency-one', name: 'Agency One', status: 'active', timezone: 'UTC', rate_limit_rpm: 50, monthly_message_quota: 100 }],
  agency_verified_domains: [{ agency_id: agencyId, domain: 'agency.example', status: 'verified' }],
  agency_database_routes: [{ agency_id: agencyId, database_id: 'project-one', project_url: 'https://project-one.supabase.co/', database_host: 'db.example', database_port: 5432, database_name: 'postgres', database_user: 'postgres', status: 'active' }],
  agency_database_credentials: [
    { id: '10000000-0000-4000-8000-000000000001', agency_id: agencyId, credential_type: 'supabase_service_role_key', record_version: 1, revoked_at: null },
    { id: '10000000-0000-4000-8000-000000000002', agency_id: agencyId, credential_type: 'postgres_password', record_version: 1, revoked_at: null },
  ],
  agency_monthly_usage: [],
};

function makeResolver(failure?: 'configuration' | 'fetch' | 'http' | 'json' | 'record' | 'unknown-token' | 'frame') {
  const repository = new CentralRegistryTenantRepository({
    getDatabase: () => {
      if (failure === 'configuration') throw new Error(sentinel);
      return { supabaseUrl: 'https://registry.example.test', serviceRoleKey: sentinel };
    },
    now: () => new Date('2026-12-01T00:00:00.000Z'),
    fetcher: async (input) => {
      const table = new URL(String(input)).pathname.split('/').at(-1) ?? '';
      if (failure === 'fetch') throw new Error(sentinel);
      if (failure === 'http') return new Response(sentinel, { status: 503 });
      if (failure === 'json') return new Response('{ malformed');
      if (failure === 'unknown-token' && table === 'agency_embed_tokens') return Response.json([]);
      if (failure === 'record' && table === 'agencies') return Response.json([{ malformed: sentinel }]);
      const rows = failure === 'frame' && table === 'agency_verified_domains'
        ? [{ agency_id: agencyId, domain: '*.agency.example', status: 'verified' }]
        : baseRows[table] ?? [];
      return Response.json(rows);
    },
  });
  return new RegistryTenantResolver({ repository });
}

const cases: Array<{ label: string; failure: Parameters<typeof makeResolver>[0]; reason: TenantEmbedPolicyDiagnosticReason; status: 404 | 503 }> = [
  { label: 'configuration failure', failure: 'configuration', reason: 'registry_configuration_unavailable', status: 503 },
  { label: 'fetch failure', failure: 'fetch', reason: 'registry_fetch_failed', status: 503 },
  { label: 'HTTP failure', failure: 'http', reason: 'registry_http_error', status: 503 },
  { label: 'JSON failure', failure: 'json', reason: 'registry_response_invalid', status: 503 },
  { label: 'record validation failure', failure: 'record', reason: 'registry_record_invalid', status: 503 },
  { label: 'unknown token', failure: 'unknown-token', reason: 'token_invalid', status: 404 },
  { label: 'frame policy rejection', failure: 'frame', reason: 'frame_ancestor_policy_invalid', status: 503 },
];

for (const testCase of cases) {
  const events: Array<{ correlationId: string; reason: TenantEmbedPolicyDiagnosticReason }> = [];
  const result = await evaluateEmbedPolicy(embedToken, makeResolver(testCase.failure), (event) => events.push(event), '00000000-0000-4000-8000-000000000001');
  assert.deepEqual(result, { allowed: false, status: testCase.status }, testCase.label);
  assert.deepEqual(events, [{ correlationId: '00000000-0000-4000-8000-000000000001', reason: testCase.reason }], testCase.label);
  const response = createEmbedPolicyDeniedResponse(testCase.status);
  assert.equal(response.status, testCase.status);
  assert.equal(await response.text(), testCase.status === 404 ? 'Not found' : 'Widget policy is temporarily unavailable.');
  assert.equal(response.headers.get('content-security-policy'), "frame-ancestors 'none'; object-src 'none'; base-uri 'none'");
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
}

const thrownEvents: Array<{ correlationId: string; reason: TenantEmbedPolicyDiagnosticReason }> = [];
const thrownResult = await evaluateEmbedPolicy(embedToken, { resolveEmbedPolicy: async () => { throw new Error(sentinel); } }, (event) => thrownEvents.push(event), '00000000-0000-4000-8000-000000000002');
assert.deepEqual(thrownResult, { allowed: false, status: 503 });
assert.deepEqual(thrownEvents, [{ correlationId: '00000000-0000-4000-8000-000000000002', reason: 'registry_unexpected_failure' }]);

const malformedReasonEvents: Array<{ correlationId: string; reason: TenantEmbedPolicyDiagnosticReason }> = [];
const malformedReasonResult = await evaluateEmbedPolicy(embedToken, {
  resolveEmbedPolicy: async () => ({ success: false, code: 'REGISTRY_UNAVAILABLE', message: sentinel, diagnosticReason: sentinel }),
}, (event) => malformedReasonEvents.push(event), '00000000-0000-4000-8000-000000000003');
assert.deepEqual(malformedReasonResult, { allowed: false, status: 503 });
assert.deepEqual(malformedReasonEvents, [{ correlationId: '00000000-0000-4000-8000-000000000003', reason: 'registry_unexpected_failure' }]);

const frameExceptionEvents: Array<{ correlationId: string; reason: TenantEmbedPolicyDiagnosticReason }> = [];
const throwingDomains = new Proxy<string[]>([], {
  get(target, property, receiver) {
    if (property === 'length') throw new Error(sentinel);
    return Reflect.get(target, property, receiver);
  },
});
const frameExceptionResult = await evaluateEmbedPolicy(embedToken, {
  resolveEmbedPolicy: async () => ({ success: true, verifiedDomains: throwingDomains }),
}, (event) => frameExceptionEvents.push(event), '00000000-0000-4000-8000-000000000004');
assert.deepEqual(frameExceptionResult, { allowed: false, status: 503 });
assert.deepEqual(frameExceptionEvents, [{ correlationId: '00000000-0000-4000-8000-000000000004', reason: 'registry_unexpected_failure' }]);

const originalWarn = console.warn;
const logged: unknown[][] = [];
try {
  console.warn = (...args: unknown[]) => { logged.push(args); };
  logEmbedPolicyDiagnostic({ correlationId: '00000000-0000-4000-8000-000000000005', reason: 'registry_fetch_failed' });
  logEmbedPolicyDiagnostic({ correlationId: 'not-a-correlation-id', reason: sentinel });
} finally {
  console.warn = originalWarn;
}
assert.equal(logged.length, 2);
assert.deepEqual(logged[0], ['embed_policy_denied', { correlationId: '00000000-0000-4000-8000-000000000005', reason: 'registry_fetch_failed' }]);
assert.equal(logged[1]?.[0], 'embed_policy_denied');
const malformedLogPayload = logged[1]?.[1] as Record<string, unknown>;
assert.deepEqual(Object.keys(malformedLogPayload).sort(), ['correlationId', 'reason']);
assert.match(String(malformedLogPayload.correlationId), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
assert.equal(malformedLogPayload.reason, 'registry_unexpected_failure');
assert.deepEqual(Object.keys(logged[0]?.[1] as Record<string, unknown>).sort(), ['correlationId', 'reason']);
assert.equal(JSON.stringify(logged).includes(embedToken), false);
assert.equal(JSON.stringify(logged).includes(sentinel), false);

const environmentKeys = [
  'AGENCY_DEPLOYMENT_AGENCY_ID', 'AGENCY_DEPLOYMENT_EMBED_TOKEN', 'AGENCY_DEPLOYMENT_VERIFIED_DOMAINS_JSON',
  'AGENCY_DEPLOYMENT_STATUS', 'AGENCY_DEPLOYMENT_RATE_LIMIT_RPM', 'AGENCY_DEPLOYMENT_MONTHLY_MESSAGE_QUOTA',
  'AGENCY_DEPLOYMENT_SLUG', 'AGENCY_DEPLOYMENT_NAME', 'AGENCY_DEPLOYMENT_TIMEZONE',
  'AGENCY_DEPLOYMENT_SUPABASE_URL', 'AGENCY_DEPLOYMENT_SUPABASE_SERVICE_ROLE_KEY',
] as const;
const previousEnvironment = environmentKeys.map((key) => process.env[key]);
const previousProxyWarn = console.warn;
const proxyLogs: unknown[][] = [];
process.env.AGENCY_DEPLOYMENT_AGENCY_ID = agencyId;
process.env.AGENCY_DEPLOYMENT_EMBED_TOKEN = embedToken;
process.env.AGENCY_DEPLOYMENT_VERIFIED_DOMAINS_JSON = '["agency.example"]';
process.env.AGENCY_DEPLOYMENT_STATUS = 'active';
process.env.AGENCY_DEPLOYMENT_RATE_LIMIT_RPM = '50';
process.env.AGENCY_DEPLOYMENT_MONTHLY_MESSAGE_QUOTA = '100';
process.env.AGENCY_DEPLOYMENT_SLUG = 'agency-one';
process.env.AGENCY_DEPLOYMENT_NAME = 'Agency One';
process.env.AGENCY_DEPLOYMENT_TIMEZONE = 'UTC';
process.env.AGENCY_DEPLOYMENT_SUPABASE_URL = 'https://abcdefghijklmnopqrst.supabase.co';
process.env.AGENCY_DEPLOYMENT_SUPABASE_SERVICE_ROLE_KEY = 'test-deployment-service-role-key';
console.warn = (...args: unknown[]) => { proxyLogs.push(args); };
try {
  const { resetEnvCacheForTesting } = await import('../src/lib/env.ts');
  resetEnvCacheForTesting();
  const { NextRequest } = await import('next/server');
  const { proxy } = await import('../src/proxy.ts');
  const successResponse = await proxy(new NextRequest(`https://widget.example/embed/${embedToken}`));
  assert.equal(successResponse.status, 200);
  assert.equal(successResponse.headers.get('content-security-policy'), 'frame-ancestors https://agency.example; object-src \'none\'; base-uri \'none\'');
  assert.equal(successResponse.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(proxyLogs, []);

  const malformedTokenResponse = await proxy(new NextRequest('https://widget.example/embed/a'));
  assert.equal(malformedTokenResponse.status, 404);
  assert.equal(await malformedTokenResponse.text(), 'Not found');
  assert.deepEqual(proxyLogs, []);

  const unknownTokenResponse = await proxy(new NextRequest(`https://widget.example/embed/${'b'.repeat(64)}`));
  assert.equal(unknownTokenResponse.status, 404);
  assert.equal(await unknownTokenResponse.text(), 'Not found');
  assert.equal(proxyLogs.length, 1);
  assert.deepEqual(proxyLogs[0]?.[0], 'embed_policy_denied');
  const unknownTokenPayload = proxyLogs[0]?.[1] as Record<string, unknown>;
  assert.deepEqual(Object.keys(unknownTokenPayload).sort(), ['correlationId', 'reason']);
  assert.match(String(unknownTokenPayload.correlationId), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  assert.equal(unknownTokenPayload.reason, 'token_invalid');

  proxyLogs.length = 0;
  process.env.AGENCY_DEPLOYMENT_VERIFIED_DOMAINS_JSON = '{invalid-json';
  resetEnvCacheForTesting();
  const configFailureResponse = await proxy(new NextRequest(`https://widget.example/embed/${embedToken}`));
  assert.equal(configFailureResponse.status, 503);
  assert.equal(await configFailureResponse.text(), 'Widget policy is temporarily unavailable.');
  assert.equal(configFailureResponse.headers.get('content-security-policy'), "frame-ancestors 'none'; object-src 'none'; base-uri 'none'");
  assert.equal(configFailureResponse.headers.get('cache-control'), 'private, no-store');
  assert.equal(configFailureResponse.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(proxyLogs.length, 1);
  assert.deepEqual(proxyLogs[0]?.[0], 'embed_policy_denied');
  const configFailurePayload = proxyLogs[0]?.[1] as Record<string, unknown>;
  assert.deepEqual(Object.keys(configFailurePayload).sort(), ['correlationId', 'reason']);
  assert.match(String(configFailurePayload.correlationId), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  assert.equal(configFailurePayload.reason, 'deployment_configuration_invalid');
  const serializedProxyLogs = JSON.stringify(proxyLogs);
  assert.equal(serializedProxyLogs.includes(embedToken), false);
  assert.equal(serializedProxyLogs.includes(sentinel), false);
  assert.equal(serializedProxyLogs.includes('agency.example'), false);
} finally {
  console.warn = previousProxyWarn;
  for (const [index, key] of environmentKeys.entries()) {
    const previousValue = previousEnvironment[index];
    if (previousValue === undefined) delete process.env[key];
    else process.env[key] = previousValue;
  }
  const { resetEnvCacheForTesting } = await import('../src/lib/env.ts');
  resetEnvCacheForTesting();
}

const allowedEvents: unknown[] = [];
const allowed = await evaluateEmbedPolicy(embedToken, { resolveEmbedPolicy: async () => ({ success: true, verifiedDomains: ['agency.example'] }) }, (event) => allowedEvents.push(event), 'safe-id');
assert.deepEqual(allowed, { allowed: true, frameAncestorSources: ['https://agency.example'] });
assert.deepEqual(allowedEvents, []);
console.log(`Embed policy diagnostics passed: ${cases.length + 3} failure cases plus gate and proxy success paths.`);
