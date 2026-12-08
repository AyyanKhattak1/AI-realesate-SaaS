import assert from 'node:assert/strict';
import type { ITenantRegistryRepository, TenantRegistryRecord } from '../src/types/tenant.ts';
import { DeferredTenantResolver } from '../src/modules/tenant/tenant-resolver.interface.ts';
import { hashEmbedToken, RegistryTenantResolver } from '../src/modules/tenant/registry-tenant-resolver.ts';

const token = 'uqab_live_pk_test123';
const agencyId = '123e4567-e89b-42d3-a456-426614174000';
const baseRecord: TenantRegistryRecord = {
  agencyId,
  slug: 'north-star',
  name: 'North Star Realty',
  status: 'active',
  verifiedDomains: ['northstar.example'],
  rateLimitRpm: 60,
  timezone: 'Europe/Istanbul',
  quota: {
    monthlyMessageQuota: 100,
    currentMonthMessageCount: 12,
    observedAt: '2026-11-05T09:00:00.000Z',
    resetsAt: '2026-12-01T00:00:00.000Z',
    authoritative: false,
  },
  databaseRoute: {
    agencyId,
    databaseId: 'db-reference-1',
    projectUrl: 'https://agency-project.supabase.co',
    directDatabase: { host: 'db.agency-project.supabase.co', port: 5432, name: 'postgres', user: 'postgres' },
    credentialReferences: {
      supabaseServiceRoleKey: { secretId: 'agency-service-role-ref', version: 'v3' },
      directDatabasePassword: { secretId: 'agency-database-password-ref', version: 'v2' },
    },
  },
};

function createResolver(record: TenantRegistryRecord | null, overrides?: {
  throwOnLookup?: boolean;
  calls?: string[];
}) {
  const calls = overrides?.calls ?? [];
  const repository: ITenantRegistryRepository = {
    async findByEmbedTokenHash(tokenHash) {
      calls.push(tokenHash);
      if (overrides?.throwOnLookup) throw new Error('private registry connection detail');
      return record;
    },
    async findByAgencyId() {
      if (overrides?.throwOnLookup) throw new Error('private registry connection detail');
      return record;
    },
  };
  return { resolver: new RegistryTenantResolver({ repository, now: () => new Date('2026-11-05T10:00:00.000Z') }), calls };
}

const goodOptions = { embedToken: token, origin: 'https://northstar.example' };

{
  const { resolver, calls } = createResolver(baseRecord);
  const policy = await resolver.resolveEmbedPolicy(token);
  assert.deepEqual(policy, { success: true, verifiedDomains: ['northstar.example'] });
  assert.deepEqual(calls, [hashEmbedToken(token)], 'embed policy lookup hashes the public token');
}

{
  const result = await createResolver({ ...baseRecord, status: 'suspended' }).resolver.resolveEmbedPolicy(token);
  assert.equal(result.success, false, 'inactive tenant cannot obtain a framing policy');
}

{
  const { resolver, calls } = createResolver(baseRecord);
  const result = await resolver.resolveTenant(goodOptions);
  assert.equal(result.success, true, 'active tenant with verified Origin resolves');
  assert.deepEqual(calls, [hashEmbedToken(token)], 'repository receives token hash, not raw token');
  if (result.success) {
    assert.equal(result.context.agency.id, agencyId);
    assert.equal(result.context.quotaSnapshot?.authoritative, false);
    assert.equal(result.context.resolvedAt.toISOString(), '2026-11-05T10:00:00.000Z');
  }
}

{
  const { resolver, calls } = createResolver(null);
  const result = await resolver.resolveTenant(goodOptions);
  assert.equal(result.success, false);
  if (!result.success) assert.equal(result.code, 'TOKEN_INVALID');
  assert.equal(calls.length, 1);
}

{
  const { resolver, calls } = createResolver(baseRecord);
  const result = await resolver.resolveTenant({ ...goodOptions, embedToken: 'bad' });
  assert.equal(result.success, false);
  if (!result.success) assert.equal(result.code, 'TOKEN_INVALID');
  assert.equal(calls.length, 0, 'malformed identifiers do not reach registry');
}

{
  const { resolver, calls } = createResolver(baseRecord);
  const result = await resolver.resolveTenant({ embedToken: token });
  assert.equal(result.success, false);
  if (!result.success) assert.equal(result.code, 'DOMAIN_UNAUTHORIZED');
  assert.equal(calls.length, 0, 'missing Origin rejected before registry lookup');
}

{
  const { resolver } = createResolver(baseRecord);
  const result = await resolver.resolveTenant({ ...goodOptions, origin: 'https://attacker.example' });
  assert.equal(result.success, false);
  if (!result.success) assert.equal(result.code, 'DOMAIN_UNAUTHORIZED');
}

{
  const suspended = { ...baseRecord, status: 'suspended' as const };
  const suspendedResult = await createResolver(suspended).resolver.resolveTenant(goodOptions);
  const unknownResult = await createResolver(null).resolver.resolveTenant(goodOptions);
  assert.deepEqual(suspendedResult, unknownResult, 'suspended and unknown identifiers have indistinguishable public failures');
}

{
  const { resolver } = createResolver(null, { throwOnLookup: true });
  const result = await resolver.resolveTenant(goodOptions);
  assert.equal(result.success, false);
  if (!result.success) {
    assert.equal(result.code, 'REGISTRY_UNAVAILABLE');
    assert.equal(result.message, 'Tenant registry is unavailable.');
    assert.equal(result.message.includes('private registry'), false);
  }
}

{
  const crossTenantRoute = {
    ...baseRecord,
    databaseRoute: { ...baseRecord.databaseRoute, agencyId: '223e4567-e89b-42d3-a456-426614174000' },
  };
  const result = await createResolver(crossTenantRoute).resolver.resolveTenant(goodOptions);
  assert.equal(result.success, false, 'registry record cannot route to another tenant');
  if (!result.success) assert.equal(result.code, 'REGISTRY_UNAVAILABLE');
}

{
  const invalidMigrationRoute = {
    ...baseRecord,
    databaseRoute: {
      ...baseRecord.databaseRoute,
      directDatabase: { ...baseRecord.databaseRoute.directDatabase, port: 6543 as 5432 },
    },
  };
  const result = await createResolver(invalidMigrationRoute).resolver.resolveTenant(goodOptions);
  assert.equal(result.success, false, 'transaction-pooler port is rejected for migration routing');
  if (!result.success) assert.equal(result.code, 'REGISTRY_UNAVAILABLE');
}

{
  const { resolver } = createResolver(baseRecord);
  const result = await resolver.resolveTenant(goodOptions);
  assert.equal(result.success, true);
  if (result.success) {
    const serialized = JSON.stringify(result.context);
    assert.equal(serialized.includes('agency-secret-ref'), false);
    assert.equal(serialized.includes('agency-project.supabase.co'), false);
    assert.equal(serialized.includes('agency-service-role-ref'), false);
    assert.equal(serialized.includes('agency-database-password-ref'), false);
    assert.equal(serialized.includes(token), false);
    assert.equal('credentials' in result.context, false);
  }
}

{
  const exhaustedSnapshot = {
    ...baseRecord,
    quota: { ...baseRecord.quota, currentMonthMessageCount: 100 },
  };
  const result = await createResolver(exhaustedSnapshot).resolver.resolveTenant(goodOptions);
  assert.equal(result.success, true, 'non-atomic quota snapshot is not an authoritative resolver rejection');
  if (result.success) {
    assert.equal(result.context.quotaSnapshot?.authoritative, false);
    assert.equal(result.context.quotaSnapshot?.observedAt, '2026-11-05T09:00:00.000Z');
  }
}

{
  // The registry resolver has no database client dependency. A failed result
  // carries no context that a scoped connection factory could consume.
  const { resolver } = createResolver(null);
  const result = await resolver.resolveTenant(goodOptions);
  assert.equal(result.success, false);
  assert.equal('context' in result, false);
}

{
  const result = await new DeferredTenantResolver().resolveTenant(goodOptions);
  assert.equal(result.success, false);
  if (!result.success) assert.equal(result.code, 'REGISTRY_UNAVAILABLE');
  const policy = await new DeferredTenantResolver().resolveEmbedPolicy(token);
  assert.equal(policy.success, false);
  if (!policy.success) assert.equal(policy.code, 'REGISTRY_UNAVAILABLE');
}

{
  // Regression test: accepts timestamps ending in +00:00 and other offsets for quota snapshot
  for (const [observedAt, resetsAt] of [
    ['2026-11-22T13:01:42.141102+00:00', '2026-12-01T00:00:00+00:00'],
    ['2026-11-22T16:00:00.000+03:00', '2026-12-01T03:00:00+03:00'],
    ['2026-11-22T08:00:00.000-05:00', '2026-11-30T19:00:00-05:00'],
  ]) {
    const offsetRecord = {
      ...baseRecord,
      quota: { ...baseRecord.quota, observedAt, resetsAt },
    };
    const result = await createResolver(offsetRecord).resolver.resolveTenant(goodOptions);
    assert.equal(result.success, true, `resolves tenant with timestamp offset ${observedAt}`);
    if (result.success) {
      assert.equal(result.context.quotaSnapshot?.observedAt, observedAt);
      assert.equal(result.context.quotaSnapshot?.resetsAt, resetsAt);
    }
  }

  // Rejection of invalid timestamp strings
  for (const badDate of ['not-a-date', '2026-11-05', '2026-13-45T99:99:99Z']) {
    const invalidRecord = {
      ...baseRecord,
      quota: { ...baseRecord.quota, observedAt: badDate },
    };
    const result = await createResolver(invalidRecord).resolver.resolveTenant(goodOptions);
    assert.equal(result.success, false);
    if (!result.success) assert.equal(result.code, 'REGISTRY_UNAVAILABLE');
  }
}

console.log('Tenant registry tests passed: 14 cases');
