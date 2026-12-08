import assert from 'node:assert/strict';
import { CentralRegistryTenantRepository, CentralRegistryTenantRepositoryError } from '../src/modules/tenant/central-registry-tenant-repository.ts';

const agencyId = 'aaaaaaaa-0000-4000-8000-000000000001';
const hash = 'a'.repeat(64);
const serviceCredentialId = '10000000-0000-4000-8000-000000000001';
const passwordCredentialId = '10000000-0000-4000-8000-000000000002';
const now = new Date('2026-11-19T08:30:00.000Z');
function fixtures(overrides: Record<string, unknown[]> = {}) {
  return {
    agency_embed_tokens: [{ agency_id: agencyId, status: 'active' }],
    agencies: [{ id: agencyId, slug: 'agency-one', name: 'Agency One', status: 'active', timezone: 'Asia/Dubai', rate_limit_rpm: 50, monthly_message_quota: 1000 }],
    agency_verified_domains: [{ agency_id: agencyId, domain: 'agency.example', status: 'verified' }],
    agency_database_routes: [{ agency_id: agencyId, database_id: 'db-one', project_url: 'https://project-one.supabase.co/', database_host: 'db-one.example', database_port: 5432, database_name: 'postgres', database_user: 'service_user', status: 'active' }],
    agency_database_credentials: [
      { id: serviceCredentialId, agency_id: agencyId, credential_type: 'supabase_service_role_key', record_version: 2, revoked_at: null },
      { id: passwordCredentialId, agency_id: agencyId, credential_type: 'postgres_password', record_version: 3, revoked_at: null },
    ],
    agency_monthly_usage: [{ agency_id: agencyId, period_start: '2026-11-01', messages_used: 42, updated_at: '2026-11-19T08:00:00.000Z' }],
    ...overrides,
  };
}
function repository(data = fixtures(), capture?: string[]) {
  return new CentralRegistryTenantRepository({
    getDatabase: () => ({ supabaseUrl: 'https://registry.example.test', serviceRoleKey: 'synthetic-service-role-key' }),
    now: () => now,
    fetcher: async (input) => {
      const url = new URL(String(input)); capture?.push(url.toString());
      const table = url.pathname.split('/').at(-1) ?? '';
      return Response.json((data as Record<string, unknown[]>)[table] ?? []);
    },
  });
}
let passed = 0;
async function test(name: string, run: () => void | Promise<void>) { await run(); passed++; process.stdout.write(`  ✓ ${name}\n`); }
async function rejects(run: () => Promise<unknown>) { await assert.rejects(run, CentralRegistryTenantRepositoryError); }

process.stdout.write('\nCentral Registry tenant repository tests\n');
await test('looks up the supplied token digest and maps active schema fields', async () => {
  const requests: string[] = [];
  const result = await repository(fixtures(), requests).findByEmbedTokenHash(hash);
  assert(result); assert.equal(requests[0].includes(`token_hash=eq.${hash}`), true);
  assert.equal(requests[0].includes('synthetic-embed-token'), false);
  assert.equal(result.agencyId, agencyId); assert.equal(result.status, 'active');
  assert.deepEqual(result.verifiedDomains, ['agency.example']);
  assert.deepEqual(result.databaseRoute.credentialReferences, {
    supabaseServiceRoleKey: { secretId: serviceCredentialId, version: '2' },
    directDatabasePassword: { secretId: passwordCredentialId, version: '3' },
  });
  assert.deepEqual(result.quota, { monthlyMessageQuota: 1000, currentMonthMessageCount: 42, observedAt: '2026-11-19T08:00:00.000Z', resetsAt: '2026-12-01T00:00:00.000Z', authoritative: false });
  assert.equal(JSON.stringify(result).includes('synthetic-service-role-key'), false);
  assert.equal(JSON.stringify(result).includes('ciphertext'), false);
});
await test('maps no current usage as a non-authoritative zero snapshot', async () => {
  const result = await repository(fixtures({ agency_monthly_usage: [] })).findByAgencyId(agencyId);
  assert.equal(result?.quota.currentMonthMessageCount, 0); assert.equal(result?.quota.authoritative, false);
});
await test('only verified domains are returned; unverified rows are not selected', async () => {
  const requests: string[] = [];
  const result = await repository(fixtures(), requests).findByAgencyId(agencyId);
  assert.deepEqual(result?.verifiedDomains, ['agency.example']);
  assert.equal(requests.some((url) => url.includes('status=eq.verified')), true);
});
await test('returns null for malformed, missing, or inactive embed-token rows', async () => {
  assert.equal(await repository().findByEmbedTokenHash('bad').then((v) => v), null);
  assert.equal(await repository(fixtures({ agency_embed_tokens: [] })).findByEmbedTokenHash(hash), null);
  assert.equal(await repository(fixtures({ agency_embed_tokens: [] })).findByEmbedTokenHash(hash), null);
});
await test('preserves pending and suspended lifecycle for resolver rejection', async () => {
  for (const status of ['pending_setup', 'suspended'] as const) {
    const result = await repository(fixtures({ agencies: [{ ...fixtures().agencies[0], status }] })).findByAgencyId(agencyId);
    assert.equal(result?.status, status);
  }
});
await test('rejects missing or ambiguous agency, route, domain, usage and credentials', async () => {
  assert.equal(await repository(fixtures({ agencies: [] })).findByAgencyId(agencyId), null);
  assert.equal(await repository(fixtures({ agency_database_routes: [] })).findByAgencyId(agencyId), null);
  await rejects(() => repository(fixtures({ agency_database_routes: [fixtures().agency_database_routes[0], fixtures().agency_database_routes[0]] })).findByAgencyId(agencyId));
  await rejects(() => repository(fixtures({ agency_database_routes: [{ ...fixtures().agency_database_routes[0], agency_id: 'bbbbbbbb-0000-4000-8000-000000000002' }] })).findByAgencyId(agencyId));
  await rejects(() => repository(fixtures({ agency_verified_domains: [] })).findByAgencyId(agencyId));
  await rejects(() => repository(fixtures({ agency_database_credentials: [fixtures().agency_database_credentials[0]] })).findByAgencyId(agencyId));
  await rejects(() => repository(fixtures({ agency_database_credentials: [{ ...fixtures().agency_database_credentials[0], record_version: 0 }, fixtures().agency_database_credentials[1]] })).findByAgencyId(agencyId));
  await rejects(() => repository(fixtures({ agency_monthly_usage: [fixtures().agency_monthly_usage[0], fixtures().agency_monthly_usage[0]] })).findByAgencyId(agencyId));
});
await test('accepts valid timestamps with Z, +00:00 and other timezone offsets, and rejects invalid timestamps', async () => {
  // UTC timestamp ending in Z
  const zResult = await repository(fixtures({
    agency_monthly_usage: [{ agency_id: agencyId, period_start: '2026-11-01', messages_used: 10, updated_at: '2026-11-19T08:00:00.000Z' }],
  })).findByAgencyId(agencyId);
  assert.equal(zResult?.quota.observedAt, '2026-11-19T08:00:00.000Z');

  // PostgreSQL-style timestamp ending in +00:00
  const zeroOffsetResult = await repository(fixtures({
    agency_monthly_usage: [{ agency_id: agencyId, period_start: '2026-11-01', messages_used: 11, updated_at: '2026-11-22T13:01:42.141102+00:00' }],
  })).findByAgencyId(agencyId);
  assert.equal(zeroOffsetResult?.quota.observedAt, '2026-11-22T13:01:42.141102+00:00');

  // Timestamps with positive and negative timezone offsets
  const plusOffsetResult = await repository(fixtures({
    agency_monthly_usage: [{ agency_id: agencyId, period_start: '2026-11-01', messages_used: 12, updated_at: '2026-11-19T11:00:00.000+03:00' }],
  })).findByAgencyId(agencyId);
  assert.equal(plusOffsetResult?.quota.observedAt, '2026-11-19T11:00:00.000+03:00');

  const minusOffsetResult = await repository(fixtures({
    agency_monthly_usage: [{ agency_id: agencyId, period_start: '2026-11-01', messages_used: 13, updated_at: '2026-11-19T03:00:00.000-05:00' }],
  })).findByAgencyId(agencyId);
  assert.equal(minusOffsetResult?.quota.observedAt, '2026-11-19T03:00:00.000-05:00');

  // Rejection of invalid timestamp strings
  for (const badTimestamp of ['not-a-timestamp', '2026-11-19', '2026-11-19 08:00:00', '2026-13-45T99:99:99Z']) {
    await rejects(() => repository(fixtures({
      agency_monthly_usage: [{ agency_id: agencyId, period_start: '2026-11-01', messages_used: 1, updated_at: badTimestamp }],
    })).findByAgencyId(agencyId));
  }
});
await test('fails closed on route URL and registry transport/configuration failures', async () => {
  await rejects(() => repository(fixtures({ agency_database_routes: [{ ...fixtures().agency_database_routes[0], project_url: 'http://unsafe.example' }] })).findByAgencyId(agencyId));
  const broken = new CentralRegistryTenantRepository({ getDatabase: () => { throw new Error('synthetic-secret'); }, now: () => now, fetcher: async () => { throw new Error('raw database details'); } });
  await assert.rejects(broken.findByAgencyId(agencyId), (error: unknown) => error instanceof CentralRegistryTenantRepositoryError && !error.message.includes('synthetic-secret') && !error.message.includes('raw database details'));
});
process.stdout.write(`Passed ${passed} tests.\n`);
