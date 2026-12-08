import assert from 'node:assert/strict';
import {
  createDeploymentTenantDatabaseCredentialKeySource, parseTenantDatabaseCredentialKeyring,
  TenantDatabaseCredentialKeySourceError,
} from '../src/lib/security/tenant-database-credential-key-source.ts';
import {
  decryptTenantDatabaseCredential, encryptTenantDatabaseCredential,
  type TenantDatabaseCredentialCiphertext, type TenantDatabaseCredentialType,
} from '../src/lib/security/tenant-database-credential-vault.ts';
import {
  CentralRegistryTenantCredentialResolver, CentralRegistryTenantCredentialRecordReader,
  TenantCredentialResolutionError, type EncryptedTenantCredentialReader,
} from '../src/modules/tenant/central-registry-tenant-credential-resolver.ts';
import type { ITenantRegistryRepository, TenantContext, TenantCredentialReference, TenantRegistryRecord } from '../src/types/tenant.ts';

const agencyId = 'aaaaaaaa-0000-4000-8000-000000000001';
const otherAgencyId = 'bbbbbbbb-0000-4000-8000-000000000002';
const keyBytes1 = Buffer.from(Array.from({ length: 32 }, (_, index) => index + 1));
const keyBytes2 = Buffer.from(Array.from({ length: 32 }, (_, index) => 255 - index));
const key1 = `hex:${keyBytes1.toString('hex')}`;
const key2 = `hex:${keyBytes2.toString('hex')}`;
const secret = 'test-only-tenant-database-password';
const serviceKeySecret = 'synthetic-service-role-key-long-enough';
const keyringV1 = parseTenantDatabaseCredentialKeyring(JSON.stringify({ activeKeyVersion: 'v1', keys: [{ version: 'v1', key: key1 }] }));
const keyringRotated = parseTenantDatabaseCredentialKeyring(JSON.stringify({ activeKeyVersion: 'v2', keys: [{ version: 'v1', key: key1 }, { version: 'v2', key: key2 }] }));
const serviceRef: TenantCredentialReference = { secretId: '10000000-0000-4000-8000-000000000001', version: '2' };
const passwordRef: TenantCredentialReference = { secretId: '20000000-0000-4000-8000-000000000002', version: '3' };
const now = new Date('2026-11-19T00:00:00.000Z');

function record(overrides: Partial<TenantRegistryRecord> = {}): TenantRegistryRecord {
  return {
    agencyId, slug: 'test', name: 'Test Agency', status: 'active', verifiedDomains: ['example.test'], rateLimitRpm: 30,
    timezone: 'UTC', quota: { monthlyMessageQuota: 100, currentMonthMessageCount: 0, observedAt: now.toISOString(), resetsAt: '2026-12-01T00:00:00.000Z', authoritative: false },
    databaseRoute: {
      agencyId, databaseId: 'db-test', projectUrl: 'https://agency-test.supabase.co',
      directDatabase: { host: 'db.example.test', port: 5432, name: 'postgres', user: 'postgres' },
      credentialReferences: { supabaseServiceRoleKey: serviceRef, directDatabasePassword: passwordRef },
    }, ...overrides,
  };
}
const context: TenantContext = {
  agency: { id: agencyId, slug: 'test', name: 'Test Agency', status: 'active', verifiedDomains: ['example.test'], rateLimitRpm: 30, monthlyMessageQuota: 100, currentMonthMessageCount: 0, timezone: 'UTC' },
  resolvedAt: now,
};

function encrypted(type: TenantDatabaseCredentialType, value = secret, ref = type === 'postgres_password' ? passwordRef : serviceRef, ring = keyringV1): TenantDatabaseCredentialCiphertext {
  const result = encryptTenantDatabaseCredential(value, { agencyId, credentialId: ref.secretId, credentialType: type, recordVersion: Number(ref.version) }, ring);
  assert.equal(result.success, true);
  if (!result.success) throw new Error('fixture encryption failed');
  return result.data;
}
function rawRow(type: TenantDatabaseCredentialType, encryptedData = encrypted(type), overrides: Record<string, unknown> = {}) {
  const ref = type === 'postgres_password' ? passwordRef : serviceRef;
  return {
    id: ref.secretId, agency_id: agencyId, credential_type: type, record_version: Number(ref.version),
    encryption_key_version: encryptedData.encryptionKeyVersion, ciphertext: encryptedData.ciphertext,
    nonce: encryptedData.nonce, authentication_tag: encryptedData.authenticationTag, revoked_at: null, ...overrides,
  };
}
function setup(options: { registryRecord?: TenantRegistryRecord | null; row?: unknown; rows?: unknown[]; keyring?: typeof keyringV1; keyError?: Error } = {}) {
  const current = options.registryRecord === undefined ? record() : options.registryRecord;
  const registry: ITenantRegistryRepository = {
    async findByAgencyId() { return current; }, async findByEmbedTokenHash() { return null; },
  };
  const captured: unknown[] = [];
  const credentials: EncryptedTenantCredentialReader = {
    async findActiveCredential(input) {
      captured.push(input);
      if (options.rows) return options.rows;
      return options.row === undefined ? [rawRow(input.credentialType)] : [options.row];
    },
  };
  const keySource = { async getKeyring() { if (options.keyError) throw options.keyError; return options.keyring ?? keyringV1; } };
  return { resolver: new CentralRegistryTenantCredentialResolver({ registry, credentials, keySource }), captured };
}

let passed = 0;
async function test(name: string, run: () => void | Promise<void>) { await run(); passed++; process.stdout.write(`  ✓ ${name}\n`); }
async function rejected(run: () => Promise<unknown>) { await assert.rejects(run, (error: unknown) => error instanceof TenantCredentialResolutionError); }

process.stdout.write('\nTenant database credential key source, vault and resolver tests\n');

await test('parses explicit active and retained historical tenant keys', async () => {
  const parsed = parseTenantDatabaseCredentialKeyring(JSON.stringify({ activeKeyVersion: 'v2', keys: [{ version: 'v1', key: key1 }, { version: 'v2', key: key2 }] }));
  assert.equal(parsed.activeKeyVersion, 'v2'); assert.equal(Object.isFrozen(parsed.keys), true);
  const source = createDeploymentTenantDatabaseCredentialKeySource(() => JSON.stringify({ activeKeyVersion: 'v1', keys: [{ version: 'v1', key: key1 }] }));
  assert.equal((await source.getKeyring()).activeKeyVersion, 'v1');
});
await test('rejects missing, malformed, weak, duplicate and inconsistent keyrings safely', async () => {
  for (const raw of [undefined, '', '{', JSON.stringify({ activeKeyVersion: 'v1', keys: [{ version: 'v1', key: `hex:${'00'.repeat(32)}` }] }), JSON.stringify({ activeKeyVersion: 'v1', keys: [{ version: 'v1', key: key1 }, { version: 'v1', key: key2 }] }), JSON.stringify({ activeKeyVersion: 'v2', keys: [{ version: 'v1', key: key1 }] }), JSON.stringify({ activeKeyVersion: 'v1', keys: [{ version: 'v1', key: `hex:${'aa'.repeat(40)}` }] })]) {
    assert.throws(() => parseTenantDatabaseCredentialKeyring(raw), TenantDatabaseCredentialKeySourceError);
  }
  await assert.rejects(createDeploymentTenantDatabaseCredentialKeySource(() => { throw new Error(secret); }).getKeyring(), (error: unknown) => error instanceof TenantDatabaseCredentialKeySourceError && !error.message.includes(secret));
});
await test('encrypts to the migration BYTEA fields and round trips', () => {
  const encryptedData = encrypted('postgres_password');
  assert.match(encryptedData.ciphertext, /^\\x[0-9a-f]+$/); assert.match(encryptedData.nonce, /^\\x[0-9a-f]{24}$/); assert.match(encryptedData.authenticationTag, /^\\x[0-9a-f]{32}$/);
  const result = decryptTenantDatabaseCredential(encryptedData, { agencyId, credentialId: passwordRef.secretId, credentialType: 'postgres_password', recordVersion: 3, encryptionKeyVersion: 'v1' }, keyringV1);
  assert.deepEqual(result, { success: true, data: secret });
  assert.deepEqual(encryptTenantDatabaseCredential(secret, { agencyId, credentialId: passwordRef.secretId, credentialType: 'postgres_password', recordVersion: 3 }, null), { success: false, error: 'MISSING_CONFIGURATION' });
});
await test('AAD prevents moving data across agencies, credential types, IDs or versions', () => {
  const encryptedData = encrypted('postgres_password');
  const contexts = [
    { agencyId: otherAgencyId, credentialId: passwordRef.secretId, credentialType: 'postgres_password' as const, recordVersion: 3, encryptionKeyVersion: 'v1' },
    { agencyId, credentialId: passwordRef.secretId, credentialType: 'supabase_service_role_key' as const, recordVersion: 3, encryptionKeyVersion: 'v1' },
    { agencyId, credentialId: serviceRef.secretId, credentialType: 'postgres_password' as const, recordVersion: 3, encryptionKeyVersion: 'v1' },
    { agencyId, credentialId: passwordRef.secretId, credentialType: 'postgres_password' as const, recordVersion: 4, encryptionKeyVersion: 'v1' },
  ];
  for (const wrong of contexts) assert.equal(decryptTenantDatabaseCredential(encryptedData, wrong, keyringV1).success, false);
});
await test('decrypts with a retained historical key and rejects unknown key versions', () => {
  const oldRecord = encrypted('postgres_password', secret, passwordRef, keyringV1);
  const oldContext = { agencyId, credentialId: passwordRef.secretId, credentialType: 'postgres_password' as const, recordVersion: 3, encryptionKeyVersion: 'v1' };
  assert.deepEqual(decryptTenantDatabaseCredential(oldRecord, oldContext, keyringRotated), { success: true, data: secret });
  assert.equal(decryptTenantDatabaseCredential(oldRecord, { ...oldContext, encryptionKeyVersion: 'unknown' }, keyringRotated).success, false);
  const wrongKeyring = parseTenantDatabaseCredentialKeyring(JSON.stringify({ activeKeyVersion: 'v1', keys: [{ version: 'v1', key: key2 }] }));
  assert.deepEqual(decryptTenantDatabaseCredential(oldRecord, oldContext, wrongKeyring), { success: false, error: 'AUTHENTICATION_FAILED' });
});
await test('rejects malformed nonce, tag and ciphertext plus authentication failure', () => {
  const valid = encrypted('postgres_password');
  for (const bad of [{ ...valid, nonce: '\\x00' }, { ...valid, authenticationTag: '\\x00' }, { ...valid, ciphertext: 'bad' }]) {
    assert.deepEqual(decryptTenantDatabaseCredential(bad, { agencyId, credentialId: passwordRef.secretId, credentialType: 'postgres_password', recordVersion: 3, encryptionKeyVersion: 'v1' }, keyringV1), { success: false, error: 'MALFORMED_CIPHERTEXT' });
  }
  const tampered = { ...valid, ciphertext: `\\x${'ff'.repeat(20)}` };
  assert.deepEqual(decryptTenantDatabaseCredential(tampered, { agencyId, credentialId: passwordRef.secretId, credentialType: 'postgres_password', recordVersion: 3, encryptionKeyVersion: 'v1' }, keyringV1), { success: false, error: 'AUTHENTICATION_FAILED' });
});
await test('returns only the service credential or route-bound database password', async () => {
  const { resolver } = setup({ row: rawRow('supabase_service_role_key', encrypted('supabase_service_role_key', serviceKeySecret)) });
  assert.deepEqual(await resolver.resolveServiceRoleCredentials(context, serviceRef), { supabaseUrl: 'https://agency-test.supabase.co', supabaseServiceRoleKey: serviceKeySecret });
  const direct = setup();
  assert.deepEqual(await direct.resolver.resolveDirectDatabaseCredentials(context, passwordRef), { host: 'db.example.test', port: 5432, name: 'postgres', user: 'postgres', password: secret });
});
await test('rejects wrong agency, inactive agency, inactive/missing route and changed credential references before ciphertext read', async () => {
  const missingRoute = setup({ registryRecord: null });
  await rejected(() => missingRoute.resolver.resolveDirectDatabaseCredentials(context, passwordRef));
  assert.equal(missingRoute.captured.length, 0);
  for (const altered of [
    record({ agencyId: otherAgencyId }), record({ status: 'suspended' }),
    record({ databaseRoute: { ...record().databaseRoute, agencyId: otherAgencyId } }),
    record({ databaseRoute: { ...record().databaseRoute, credentialReferences: { ...record().databaseRoute.credentialReferences, directDatabasePassword: { ...passwordRef, version: '4' } } } }),
  ]) {
    const { resolver, captured } = setup({ registryRecord: altered });
    await rejected(() => resolver.resolveDirectDatabaseCredentials(context, passwordRef));
    assert.equal(captured.length, 0);
  }
  const suspendedContext = { ...context, agency: { ...context.agency, status: 'suspended' as const } };
  await rejected(() => setup().resolver.resolveDirectDatabaseCredentials(suspendedContext, passwordRef));
});
await test('rejects revoked, mismatched, duplicate, malformed and undecryptable records', async () => {
  const valid = rawRow('postgres_password');
  for (const row of [
    { ...valid, revoked_at: '2026-11-18T00:00:00Z' }, { ...valid, agency_id: otherAgencyId },
    { ...valid, credential_type: 'supabase_service_role_key' }, { ...valid, record_version: 4 },
    { ...valid, ciphertext: 'malformed' }, { ...valid, authentication_tag: '\\x00' },
  ]) await rejected(() => setup({ row }).resolver.resolveDirectDatabaseCredentials(context, passwordRef));
  await rejected(() => setup({ rows: [valid, valid] }).resolver.resolveDirectDatabaseCredentials(context, passwordRef));
  await rejected(() => setup({ keyError: new Error(secret) }).resolver.resolveDirectDatabaseCredentials(context, passwordRef));
  await rejected(() => setup({ keyring: parseTenantDatabaseCredentialKeyring(JSON.stringify({ activeKeyVersion: 'v2', keys: [{ version: 'v2', key: key2 }] })) }).resolver.resolveDirectDatabaseCredentials(context, passwordRef));
});
await test('credential record reader scopes exact agency, type, id and version and requests bounded encrypted columns', async () => {
  let requested = '';
  const reader = new CentralRegistryTenantCredentialRecordReader(() => ({ supabaseUrl: 'https://registry.example.test', serviceRoleKey: 'test-role' }), async (input) => {
    requested = String(input); return Response.json([rawRow('postgres_password')]);
  });
  const rows = await reader.findActiveCredential({ agencyId, credentialId: passwordRef.secretId, credentialType: 'postgres_password', recordVersion: 3 });
  assert.equal(rows.length, 1); assert(requested.includes(`id=eq.${passwordRef.secretId}`)); assert(requested.includes(`agency_id=eq.${agencyId}`));
  assert(requested.includes('credential_type=eq.postgres_password')); assert(requested.includes('record_version=eq.3')); assert(requested.includes('limit=2'));
  assert(requested.includes('ciphertext') && requested.includes('authentication_tag'));
});
await test('registry, transport and decryption errors redact secret material', async () => {
  const badRegistry: ITenantRegistryRepository = { async findByEmbedTokenHash() { return null; }, async findByAgencyId() { throw new Error(secret); } };
  const resolver = new CentralRegistryTenantCredentialResolver({ registry: badRegistry, credentials: { async findActiveCredential() { throw new Error(secret); } }, keySource: { async getKeyring() { throw new Error(secret); } } });
  await assert.rejects(resolver.resolveDirectDatabaseCredentials(context, passwordRef), (error: unknown) => error instanceof TenantCredentialResolutionError && !error.message.includes(secret));
  const failedReader = new CentralRegistryTenantCredentialRecordReader(() => { throw new Error(secret); });
  await assert.rejects(failedReader.findActiveCredential({ agencyId, credentialId: passwordRef.secretId, credentialType: 'postgres_password', recordVersion: 3 }), (error: unknown) => error instanceof TenantCredentialResolutionError && !error.message.includes(secret));
});
process.stdout.write(`Passed ${passed} tests.\n`);
