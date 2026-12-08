import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import type { SupabaseClient } from '@supabase/supabase-js';
import { SupabaseTenantConnectionFactory, TenantConnectionFactoryError, type TenantSupabaseClientConstructor } from '../src/modules/tenant/supabase-tenant-connection-factory.ts';
import type { ITenantCredentialResolver, ITenantRegistryRepository, TenantContext, TenantCredentialReference, TenantDatabaseCredentials, TenantDirectDatabaseCredentials, TenantRegistryRecord } from '../src/types/tenant.ts';

const agencyA = 'aaaaaaaa-0000-4000-8000-000000000001';
const agencyB = 'bbbbbbbb-0000-4000-8000-000000000002';
const secretA = 'synthetic-service-role-key-for-agency-a';
const secretB = 'synthetic-service-role-key-for-agency-b';
const referenceA = { secretId: '10000000-0000-4000-8000-000000000001', version: '1' };
const referenceB = { secretId: '20000000-0000-4000-8000-000000000002', version: '4' };
const urlA = 'https://agency-a.supabase.co';
const urlB = 'https://agency-b.supabase.co';
const contexts = new Map<string, TenantContext>([
  [agencyA, { agency: { id: agencyA, slug: 'agency-a', name: 'Agency A', status: 'active', verifiedDomains: [], rateLimitRpm: 30, monthlyMessageQuota: 100, currentMonthMessageCount: 0, timezone: 'UTC' }, resolvedAt: new Date() }],
  [agencyB, { agency: { id: agencyB, slug: 'agency-b', name: 'Agency B', status: 'active', verifiedDomains: [], rateLimitRpm: 30, monthlyMessageQuota: 100, currentMonthMessageCount: 0, timezone: 'UTC' }, resolvedAt: new Date() }],
]);

function record(agencyId: string, projectUrl: string, reference: TenantCredentialReference, overrides: Partial<TenantRegistryRecord> = {}): TenantRegistryRecord {
  return {
    agencyId, slug: agencyId === agencyA ? 'agency-a' : 'agency-b', name: 'Agency', status: 'active', verifiedDomains: [],
    rateLimitRpm: 30, timezone: 'UTC', quota: { monthlyMessageQuota: 100, currentMonthMessageCount: 0, observedAt: new Date().toISOString(), resetsAt: '2026-12-01T00:00:00.000Z', authoritative: false },
    databaseRoute: {
      agencyId, databaseId: `database-${agencyId}`, projectUrl,
      directDatabase: { host: 'db.example.test', port: 5432, name: 'postgres', user: 'postgres' },
      credentialReferences: { supabaseServiceRoleKey: reference, directDatabasePassword: { secretId: '30000000-0000-4000-8000-000000000003', version: '2' } },
    }, ...overrides,
  };
}
const registryRecords = new Map<string, TenantRegistryRecord>([
  [agencyA, record(agencyA, urlA, referenceA)], [agencyB, record(agencyB, urlB, referenceB)],
]);

interface Constructed { url: string; key: string; options: Parameters<TenantSupabaseClientConstructor>[2]; client: Pick<SupabaseClient, 'from' | 'rpc'> }
function fakeClient(): Pick<SupabaseClient, 'from' | 'rpc'> {
  const value = { from: (() => ({ mock: true })) as unknown as SupabaseClient['from'], rpc: (async () => ({ data: null, error: null })) as unknown as SupabaseClient['rpc'] };
  return value;
}
function setup(options: {
  records?: Map<string, TenantRegistryRecord>;
  resolve?: (context: TenantContext, reference: TenantCredentialReference) => Promise<TenantDatabaseCredentials>;
  construct?: TenantSupabaseClientConstructor;
} = {}) {
  const records = options.records ?? registryRecords;
  const registry: ITenantRegistryRepository = {
    async findByAgencyId(id) { return records.get(id) ?? null; }, async findByEmbedTokenHash() { return null; },
  };
  const requestedReferences: Array<{ agencyId: string; reference: TenantCredentialReference }> = [];
  const credentials: ITenantCredentialResolver = {
    async resolveServiceRoleCredentials(context, reference) {
      requestedReferences.push({ agencyId: context.agency.id, reference });
      if (options.resolve) return options.resolve(context, reference);
      return { supabaseUrl: context.agency.id === agencyA ? urlA : urlB, supabaseServiceRoleKey: context.agency.id === agencyA ? secretA : secretB };
    },
    async resolveDirectDatabaseCredentials(): Promise<TenantDirectDatabaseCredentials> { throw new Error('unexpected path'); },
  };
  const constructed: Constructed[] = [];
  const construct: TenantSupabaseClientConstructor = options.construct ?? ((url, key, clientOptions) => {
    const client = fakeClient(); constructed.push({ url, key, options: clientOptions, client }); return client;
  });
  return { factory: new SupabaseTenantConnectionFactory({ registry, credentials, constructClient: construct }), constructed, requestedReferences };
}
async function rejects(run: () => Promise<unknown>) {
  await assert.rejects(run, (error: unknown) => error instanceof TenantConnectionFactoryError && !error.message.includes(secretA) && !error.message.includes(secretB));
}
let passed = 0;
async function test(name: string, run: () => void | Promise<void>) { await run(); passed++; process.stdout.write(`  ✓ ${name}\n`); }

process.stdout.write('\nSupabase tenant connection factory tests\n');

await test('correct tenant receives a query-only client bound to its own route and credential reference', async () => {
  const { factory, constructed, requestedReferences } = setup();
  const client = await factory.getDatabaseClient(contexts.get(agencyA)!);
  assert.equal(client.agencyId, agencyA); assert.equal(constructed.length, 1);
  assert.equal(constructed[0].url, urlA); assert.equal(constructed[0].key, secretA);
  assert.deepEqual(requestedReferences, [{ agencyId: agencyA, reference: referenceA }]);
  assert.deepEqual(constructed[0].options.auth, { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false });
  assert.equal('supabaseServiceRoleKey' in client, false); assert.equal('auth' in client, false); assert.equal('storage' in client, false);
});
await test('two agencies receive independent clients and cannot cross-use route credentials', async () => {
  const { factory, constructed } = setup();
  const clientA = await factory.getDatabaseClient(contexts.get(agencyA)!);
  const clientB = await factory.getDatabaseClient(contexts.get(agencyB)!);
  assert.notEqual(clientA, clientB); assert.notEqual(constructed[0].client, constructed[1].client);
  assert.deepEqual([clientA.agencyId, clientB.agencyId], [agencyA, agencyB]);
  assert.deepEqual(constructed.map(({ url, key }) => ({ url, key })), [{ url: urlA, key: secretA }, { url: urlB, key: secretB }]);
});
await test('an agency lookup returning another owner is rejected before credential resolution', async () => {
  const records = new Map([[agencyA, record(agencyB, urlB, referenceB)]]);
  const { factory, requestedReferences } = setup({ records });
  await rejects(() => factory.getDatabaseClient(contexts.get(agencyA)!)); assert.equal(requestedReferences.length, 0);
});
await test('inactive agency, route owner mismatch and malformed credential reference fail closed', async () => {
  for (const badRecord of [
    record(agencyA, urlA, referenceA, { status: 'suspended' }),
    record(agencyA, urlA, referenceA, { databaseRoute: { ...record(agencyA, urlA, referenceA).databaseRoute, agencyId: agencyB } }),
    record(agencyA, urlA, { secretId: 'bad-id', version: '1' }),
  ]) {
    const { factory } = setup({ records: new Map([[agencyA, badRecord]]) });
    await rejects(() => factory.getDatabaseClient(contexts.get(agencyA)!));
  }
  const inactiveContext = { ...contexts.get(agencyA)!, agency: { ...contexts.get(agencyA)!.agency, status: 'suspended' as const } };
  await rejects(() => setup().factory.getDatabaseClient(inactiveContext));
});
await test('malformed, unsupported and credential-route-mismatched URLs fail before construction', async () => {
  for (const invalid of ['not-a-url', 'http://agency-a.supabase.co', 'https://example.test', 'https://user:pass@agency-a.supabase.co', 'https://agency-a.supabase.co/path', 'https://agency-a.supabase.co?key=secret']) {
    const { factory, constructed } = setup({ records: new Map([[agencyA, record(agencyA, invalid, referenceA)]]) });
    await rejects(() => factory.getDatabaseClient(contexts.get(agencyA)!)); assert.equal(constructed.length, 0);
  }
  const mismatch = setup({ resolve: async () => ({ supabaseUrl: urlB, supabaseServiceRoleKey: secretA }) });
  await rejects(() => mismatch.factory.getDatabaseClient(contexts.get(agencyA)!)); assert.equal(mismatch.constructed.length, 0);
});
await test('missing, malformed and invalid service credentials fail safely', async () => {
  for (const credentials of [
    undefined,
    { supabaseUrl: urlA, supabaseServiceRoleKey: 'short' },
    { supabaseUrl: urlA, supabaseServiceRoleKey: `${secretA}\n` },
    { supabaseUrl: urlA, supabaseServiceRoleKey: secretA, extra: 'unexpected' },
  ]) {
    const { factory, constructed } = setup({ resolve: async () => credentials as TenantDatabaseCredentials });
    await rejects(() => factory.getDatabaseClient(contexts.get(agencyA)!)); assert.equal(constructed.length, 0);
  }
  const unavailable = setup({ resolve: async () => { throw new Error(secretA); } });
  await rejects(() => unavailable.factory.getDatabaseClient(contexts.get(agencyA)!));
});
await test('client-construction failures are safe and do not reveal credentials', async () => {
  const { factory } = setup({ construct: () => { throw new Error(`failed ${secretA}`); } });
  await rejects(() => factory.getDatabaseClient(contexts.get(agencyA)!));
});
await test('each request creates a new client and a reused injected client is rejected', async () => {
  const { factory, constructed } = setup();
  const first = await factory.getDatabaseClient(contexts.get(agencyA)!);
  const second = await factory.getDatabaseClient(contexts.get(agencyA)!);
  assert.notEqual(first, second); assert.equal(constructed.length, 2); assert.notEqual(constructed[0].client, constructed[1].client);
  const shared = fakeClient();
  const reuse = setup({ construct: () => shared });
  await reuse.factory.getDatabaseClient(contexts.get(agencyA)!);
  await rejects(() => reuse.factory.getDatabaseClient(contexts.get(agencyA)!));
});
await test('server-only marker prevents importing the factory into a browser module graph', async () => {
  const source = await readFile(new URL('../src/modules/tenant/supabase-tenant-connection-factory.ts', import.meta.url), 'utf8');
  assert.match(source, /^\/\*\*[^]*?\*\/\s*import 'server-only';/);
  assert.match(source, /from '@supabase\/supabase-js'/);
  assert.equal(source.includes('NEXT_PUBLIC_'), false);
});

process.stdout.write(`Passed ${passed} tests.\n`);
