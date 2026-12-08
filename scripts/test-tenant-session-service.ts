import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  SupabaseTenantSessionRepository, TenantSessionService, tenantBindingHash,
  type ITenantSessionRepository, type TenantSessionLookup, type TenantSessionRecordInput,
} from '../src/modules/tenant/tenant-session-service.ts';
import { MAX_SESSION_LIFETIME_MS, verifySessionToken } from '../src/lib/security/session.ts';
import type { SessionSigningConfig } from '../src/lib/env.ts';
import type { DistributedRateLimitDecision, IDistributedRateLimiter } from '../src/lib/security/distributed-rate-limiter.ts';
import type { ITenantConnectionFactory, ITenantDatabaseClient, TenantContext } from '../src/types/tenant.ts';

const agencyA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const agencyB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const originA = 'https://agency.example';
const otherOrigin = 'https://other.example';
const signingConfig: SessionSigningConfig = { activeKid: 'fixture-key', keys: { 'fixture-key': `utf8:${'test-only-signing-material-'.repeat(2)}` } };
let now = 1_800_000_000_000;
const idList = [
  '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222',
  '33333333-3333-4333-8333-333333333333', '44444444-4444-4444-8444-444444444444',
];

function context(agencyId: string): TenantContext {
  return { agency: { id: agencyId, slug: 'test', name: 'Test Agency', verifiedDomains: ['agency.example', 'other.example'], status: 'active', rateLimitRpm: 40, monthlyMessageQuota: 100, currentMonthMessageCount: 0, timezone: 'UTC' }, resolvedAt: new Date(now) };
}
interface StoredSession extends TenantSessionRecordInput { createdAt: string; revokedAt: string | null }

class MemorySessionFixture implements ITenantSessionRepository {
  readonly records = new Map<string, StoredSession>();
  fail = false;
  reads = 0;
  async create(_client: ITenantDatabaseClient, input: TenantSessionRecordInput): Promise<void> {
    if (this.fail) throw new Error('raw session storage credentials unavailable');
    this.records.set(input.sessionId, { ...input, createdAt: new Date(now).toISOString(), revokedAt: null });
  }
  async findActive(_client: ITenantDatabaseClient, lookup: TenantSessionLookup): Promise<unknown | null> {
    this.reads++;
    if (this.fail) throw new Error('database role secret');
    const row = this.records.get(lookup.sessionId);
    if (!row || row.expectedAgencyId !== lookup.expectedAgencyId || row.tenantBindingHash !== lookup.tenantBindingHash ||
        row.origin !== lookup.origin || row.revokedAt !== null || Date.parse(row.absoluteExpiresAt) <= Date.parse(lookup.now)) return null;
    return {
      session_id: row.sessionId, conversation_id: row.conversationId,
      tenant_binding_hash: row.tenantBindingHash, origin: row.origin,
      session_anchor_at: row.sessionAnchorAt, absolute_expires_at: row.absoluteExpiresAt,
      created_at: row.createdAt, revoked_at: row.revokedAt,
    };
  }
  async revoke(_client: ITenantDatabaseClient, lookup: TenantSessionLookup): Promise<boolean> {
    if (this.fail) throw new Error('raw role credentials');
    const row = this.records.get(lookup.sessionId);
    if (!row || row.expectedAgencyId !== lookup.expectedAgencyId || row.tenantBindingHash !== lookup.tenantBindingHash ||
        row.origin !== lookup.origin || row.revokedAt !== null || Date.parse(row.absoluteExpiresAt) <= Date.parse(lookup.now)) return false;
    row.revokedAt = lookup.now; return true;
  }
}

const queryTrace: Array<{ table: string; operations: Array<[string, string, unknown]> }> = [];
function tenantClient(clientAgencyId: string, resultData: unknown = { session_id: idList[0] }, resultError: unknown | null = null): ITenantDatabaseClient {
  const trace = { table: '', operations: [] as Array<[string, string, unknown]> };
  const result = { data: resultData, error: resultError };
  const builder = {
    insert(value: Record<string, unknown>) { trace.operations.push(['insert', '', value]); return this; },
    update(value: Record<string, unknown>) { trace.operations.push(['update', '', value]); return this; },
    select(value: string) { trace.operations.push(['select', '', value]); return this; },
    eq(column: string, value: string) { trace.operations.push(['eq', column, value]); return this; },
    is(column: string, value: null) { trace.operations.push(['is', column, value]); return this; },
    gt(column: string, value: string) { trace.operations.push(['gt', column, value]); return this; },
    maybeSingle: async () => result,
    single: async () => result,
  };
  const conversations = new Map<string, string>();
  const client = {
    agencyId: clientAgencyId,
    conversations,
    conversationFailure: false,
    from: (table: string) => { trace.table = table; queryTrace.push(trace); return builder; },
    rpc: async (name: string, args: Record<string, unknown>) => {
      if (name !== 'ensure_tenant_conversation') return { data: null, error: null };
      if (client.conversationFailure) return { data: null, error: new Error('synthetic restricted executor failure') };
      const sessionId = String(args['p_session_id']);
      const conversationId = String(args['p_conversation_id']);
      const existing = conversations.get(sessionId);
      if (existing && existing !== conversationId) return { data: null, error: new Error('identity conflict') };
      conversations.set(sessionId, conversationId);
      return { data: conversationId, error: null };
    },
  };
  return client as unknown as ITenantDatabaseClient;
}

function limiter(outcome: 'allowed' | 'limited' | 'unavailable' | 'invalid_request' = 'allowed') {
  const decision: DistributedRateLimitDecision = outcome === 'allowed'
    ? { outcome, remaining: 5, resetAt: new Date(now + 60_000) }
    : outcome === 'limited'
      ? { outcome, remaining: 0, resetAt: new Date(now + 60_000), retryAfterMs: 60_000 }
      : { outcome };
  const calls: string[] = [];
  const service: IDistributedRateLimiter = {
    async checkIp() { calls.push('ip'); return decision; },
    async checkTenant() { calls.push('tenant'); return decision; },
    async checkSession(_context, _sessionId, endpoint, policy) { calls.push(`session:${endpoint}:${policy.limit}`); return decision; },
  };
  return { service, calls };
}

function service(options: { agencyId?: string; dbAgencyId?: string; repository?: ITenantSessionRepository; rateOutcome?: 'allowed' | 'limited' | 'unavailable' | 'invalid_request'; ids?: string[] } = {}) {
  const selectedContext = context(options.agencyId ?? agencyA);
  const client = tenantClient(options.dbAgencyId ?? selectedContext.agency.id);
  const connectionFactory: ITenantConnectionFactory = { async getDatabaseClient() { return client; } };
  const repository = options.repository ?? new MemorySessionFixture();
  const rates = limiter(options.rateOutcome);
  let idIndex = 0;
  const ids = options.ids ?? idList;
  return {
    session: new TenantSessionService({
      connectionFactory, repository, rateLimiter: rates.service, signingConfig,
      now: () => now, createId: () => ids[idIndex++] ?? cryptoRandomFallback(),
    }), selectedContext, client, repository, rates,
  };
}
function cryptoRandomFallback(): string { return '55555555-5555-4555-8555-555555555555'; }

let passed = 0;
async function test(name: string, run: () => void | Promise<void>) { await run(); passed++; process.stdout.write(`  ✓ ${name}\n`); }

process.stdout.write('\nTenant session service and repository tests\n');

await test('creates a persisted session before returning an agency- and origin-bound signed token', async () => {
  now = 1_800_000_000_000;
  const fixture = service();
  const result = await fixture.session.initialize(fixture.selectedContext, originA);
  assert.equal(result.outcome, 'created');
  if (result.outcome !== 'created') return;
  const verified = verifySessionToken(result.sessionToken, { expectedAid: agencyA, expectedOri: originA, now }, signingConfig);
  assert.equal(verified.valid, true);
  if (!verified.valid) return;
  const stored = (fixture.repository as MemorySessionFixture).records.get(result.sessionId);
  assert(stored); assert.equal(stored.conversationId, result.conversationId);
  assert.equal(stored.expectedAgencyId, agencyA); assert.equal(stored.origin, originA);
  assert.equal(stored.tenantBindingHash, tenantBindingHash(agencyA));
  assert.equal(stored.sessionAnchorAt, new Date(now).toISOString());
  assert.equal(Date.parse(stored.absoluteExpiresAt), now + MAX_SESSION_LIFETIME_MS);
  assert.equal('sessionToken' in stored, false);
  assert.equal((fixture.client as unknown as { conversations: Map<string, string> }).conversations.get(result.sessionId), result.conversationId);
});

await test('repeated and concurrent initialization reuses one conversation for the session identity', async () => {
  now = 1_800_000_000_000;
  const fixedIds = [idList[0]!, idList[1]!, idList[0]!, idList[1]!];
  const fixture = service({ ids: fixedIds });
  const initialized = await fixture.session.initialize(fixture.selectedContext, originA);
  assert.equal(initialized.outcome, 'created'); if (initialized.outcome !== 'created') return;
  const repeated = await fixture.session.initialize(fixture.selectedContext, originA);
  assert.equal(repeated.outcome, 'created'); if (repeated.outcome !== 'created') return;
  assert.equal(repeated.sessionId, initialized.sessionId);
  assert.equal(repeated.conversationId, initialized.conversationId);
  const client = fixture.client as unknown as { conversations: Map<string, string> };
  assert.equal(client.conversations.size, 1);
  assert.equal(client.conversations.get(initialized.sessionId), initialized.conversationId);

  const parallelFixture = service({ ids: [idList[2]!, idList[3]!, idList[2]!, idList[3]!] });
  const parallel = await Promise.all([
    parallelFixture.session.initialize(parallelFixture.selectedContext, originA),
    parallelFixture.session.initialize(parallelFixture.selectedContext, originA),
  ]);
  assert(parallel.every((result) => result.outcome === 'created'));
  assert.equal((parallelFixture.client as unknown as { conversations: Map<string, string> }).conversations.size, 1);
});

await test('conversation creation errors and identity conflicts fail initialization closed', async () => {
  now = 1_800_000_000_000;
  const failed = service();
  (failed.client as unknown as { conversationFailure: boolean }).conversationFailure = true;
  assert.deepEqual(await failed.session.initialize(failed.selectedContext, originA), { outcome: 'unavailable' });

  const conflict = service();
  (conflict.client as unknown as { conversations: Map<string, string> }).conversations.set(idList[0]!, idList[2]!);
  assert.deepEqual(await conflict.session.initialize(conflict.selectedContext, originA), { outcome: 'unavailable' });
});

await test('restores only a persisted session for the correct agency and canonical origin', async () => {
  now = 1_800_000_000_000;
  const fixture = service();
  const created = await fixture.session.initialize(fixture.selectedContext, originA);
  assert.equal(created.outcome, 'created'); if (created.outcome !== 'created') return;
  const restored = await fixture.session.validate(fixture.selectedContext, originA, created.sessionToken);
  assert.equal(restored.outcome, 'valid');
  if (restored.outcome === 'valid') assert.deepEqual([restored.payload.sid, restored.payload.cid, restored.payload.aid, restored.payload.ori], [created.sessionId, created.conversationId, agencyA, originA]);
  assert.deepEqual(fixture.rates.calls, ['tenant', 'session:session_restore:20']);
});

await test('lead contact session validation uses its own distributed limiter boundary', async () => {
  now = 1_800_000_000_000;
  const fixture = service();
  const created = await fixture.session.initialize(fixture.selectedContext, originA);
  assert.equal(created.outcome, 'created'); if (created.outcome !== 'created') return;
  const sessionService = fixture.session as TenantSessionService;
  const leadContactValidated = await sessionService.validate(fixture.selectedContext, originA, created.sessionToken, 'lead_contact');
  assert.equal(leadContactValidated.outcome, 'valid');
  assert.equal(fixture.rates.calls.at(-1), 'session:lead_contact:10');
});

await test('rejects cross-agency and cross-origin tokens before tenant storage access', async () => {
  now = 1_800_000_000_000;
  const creator = service();
  const created = await creator.session.initialize(creator.selectedContext, originA);
  assert.equal(created.outcome, 'created'); if (created.outcome !== 'created') return;
  const before = (creator.repository as MemorySessionFixture).reads;
  const otherAgency = service({ agencyId: agencyB });
  assert.deepEqual(await otherAgency.session.validate(otherAgency.selectedContext, originA, created.sessionToken), { outcome: 'invalid_session' });
  assert.deepEqual(await creator.session.validate(creator.selectedContext, otherOrigin, created.sessionToken), { outcome: 'invalid_session' });
  assert.equal((creator.repository as MemorySessionFixture).reads, before);
});

await test('rejects expired, forged, malformed, missing, revoked, and expired stored sessions', async () => {
  now = 1_800_000_000_000;
  const fixture = service();
  const created = await fixture.session.initialize(fixture.selectedContext, originA);
  assert.equal(created.outcome, 'created'); if (created.outcome !== 'created') return;
  assert.deepEqual(await fixture.session.validate(fixture.selectedContext, originA, 'forged.token'), { outcome: 'invalid_session' });
  assert.deepEqual(await fixture.session.validate(fixture.selectedContext, originA, ''), { outcome: 'invalid_session' });
  now += 2 * 60 * 60 * 1000;
  assert.deepEqual(await fixture.session.validate(fixture.selectedContext, originA, created.sessionToken), { outcome: 'invalid_session' });
  now = 1_800_000_000_000;
  const second = service();
  const active = await second.session.initialize(second.selectedContext, originA);
  assert.equal(active.outcome, 'created'); if (active.outcome !== 'created') return;
  const rows = second.repository as MemorySessionFixture;
  rows.records.delete(active.sessionId);
  assert.deepEqual(await second.session.validate(second.selectedContext, originA, active.sessionToken), { outcome: 'invalid_session' });

  const third = service();
  const revocable = await third.session.initialize(third.selectedContext, originA);
  assert.equal(revocable.outcome, 'created'); if (revocable.outcome !== 'created') return;
  const stored = (third.repository as MemorySessionFixture).records.get(revocable.sessionId)!;
  stored.revokedAt = new Date(now).toISOString();
  assert.deepEqual(await third.session.validate(third.selectedContext, originA, revocable.sessionToken), { outcome: 'invalid_session' });
  stored.revokedAt = null;
  stored.absoluteExpiresAt = new Date(now - 1).toISOString();
  assert.deepEqual(await third.session.validate(third.selectedContext, originA, revocable.sessionToken), { outcome: 'invalid_session' });
});

await test('revokes a valid session and refuses its token on subsequent restoration', async () => {
  now = 1_800_000_000_000;
  const fixture = service();
  const created = await fixture.session.initialize(fixture.selectedContext, originA);
  assert.equal(created.outcome, 'created'); if (created.outcome !== 'created') return;
  assert.deepEqual(await fixture.session.revoke(fixture.selectedContext, originA, created.sessionToken), { outcome: 'revoked' });
  assert.deepEqual(await fixture.session.validate(fixture.selectedContext, originA, created.sessionToken), { outcome: 'invalid_session' });
});

await test('fails closed on tenant client mismatch, missing tenant storage, and database errors', async () => {
  now = 1_800_000_000_000;
  const wrongClient = service({ dbAgencyId: agencyB });
  assert.deepEqual(await wrongClient.session.initialize(wrongClient.selectedContext, originA), { outcome: 'unavailable' });
  const missing: ITenantConnectionFactory = { async getDatabaseClient() { throw new Error('role secret and database URL'); } };
  const memory = new MemorySessionFixture(); const rates = limiter();
  const noDb = new TenantSessionService({ connectionFactory: missing, repository: memory, rateLimiter: rates.service, signingConfig, now: () => now, createId: (() => { let i = 0; return () => idList[i++]!; })() });
  assert.deepEqual(await noDb.initialize(context(agencyA), originA), { outcome: 'unavailable' });
  const failedRepo = new MemorySessionFixture(); failedRepo.fail = true;
  const failed = service({ repository: failedRepo });
  const failure = await failed.session.initialize(failed.selectedContext, originA);
  assert.deepEqual(failure, { outcome: 'unavailable' }); assert.equal(JSON.stringify(failure).includes('role credentials'), false);
});

await test('limiter limited and unavailable outcomes never authorize creation or restoration', async () => {
  now = 1_800_000_000_000;
  for (const outcome of ['limited', 'unavailable', 'invalid_request'] as const) {
    const fixture = service({ rateOutcome: outcome });
    const created = await fixture.session.initialize(fixture.selectedContext, originA);
    assert.equal(created.outcome, outcome === 'limited' ? 'rate_limited' : outcome === 'invalid_request' ? 'invalid_request' : 'unavailable');
    assert.equal((fixture.repository as MemorySessionFixture).records.size, 0);
    assert.equal((await fixture.session.checkInitializationIp('203.0.113.40')).outcome, outcome);
  }
  const fixture = service();
  const created = await fixture.session.initialize(fixture.selectedContext, originA);
  assert.equal(created.outcome, 'created'); if (created.outcome !== 'created') return;
  const blocked = service({ repository: fixture.repository, rateOutcome: 'unavailable' });
  const validated = await blocked.session.validate(blocked.selectedContext, originA, created.sessionToken);
  assert.deepEqual(validated, { outcome: 'unavailable' });
  assert.equal((fixture.repository as MemorySessionFixture).reads, 0);
});

await test('thrown or malformed limiter decisions and invalid signing configuration fail closed', async () => {
  now = 1_800_000_000_000;
  const base = service();
  const throwing: IDistributedRateLimiter = {
    async checkIp() { throw new Error('secret registry endpoint'); },
    async checkTenant() { throw new Error('service role secret'); },
    async checkSession() { throw new Error('service role secret'); },
  };
  const thrown = new TenantSessionService({ connectionFactory: { async getDatabaseClient() { return base.client; } }, repository: base.repository, rateLimiter: throwing, signingConfig, now: () => now, createId: (() => { let i = 0; return () => idList[i++]!; })() });
  assert.deepEqual(await thrown.initialize(base.selectedContext, originA), { outcome: 'unavailable' });
  assert.deepEqual(await thrown.checkInitializationIp('203.0.113.40'), { outcome: 'unavailable' });
  const malformedDecision = { outcome: 'unexpected_allow' } as unknown as DistributedRateLimitDecision;
  const malformed: IDistributedRateLimiter = {
    async checkIp() { return malformedDecision; },
    async checkTenant() { return malformedDecision; },
    async checkSession() { return malformedDecision; },
  };
  const badDecision = new TenantSessionService({ connectionFactory: { async getDatabaseClient() { return base.client; } }, repository: base.repository, rateLimiter: malformed, signingConfig, now: () => now, createId: (() => { let i = 0; return () => idList[i++]!; })() });
  assert.deepEqual(await badDecision.initialize(base.selectedContext, originA), { outcome: 'unavailable' });
  assert.deepEqual(await badDecision.checkInitializationIp('203.0.113.40'), { outcome: 'unavailable' });
  assert.equal((base.repository as MemorySessionFixture).records.size, 0);
  const created = await base.session.initialize(base.selectedContext, originA);
  assert.equal(created.outcome, 'created'); if (created.outcome !== 'created') return;
  const invalidSigning = new TenantSessionService({ connectionFactory: { async getDatabaseClient() { return base.client; } }, repository: base.repository, rateLimiter: limiter().service, signingConfig: { activeKid: 'bad', keys: {} }, now: () => now });
  assert.deepEqual(await invalidSigning.validate(base.selectedContext, originA, created.sessionToken), { outcome: 'invalid_session' });
  const secretText = JSON.stringify(await invalidSigning.validate(base.selectedContext, originA, created.sessionToken));
  assert.equal(secretText.includes('service role secret'), false);
});

await test('rejects unverified or non-canonical origins and does not accept agency ids from the browser', async () => {
  now = 1_800_000_000_000;
  const fixture = service();
  assert.deepEqual(await fixture.session.initialize(fixture.selectedContext, 'https://agency.example/path'), { outcome: 'origin_unauthorized' });
  assert.deepEqual(await fixture.session.initialize(fixture.selectedContext, 'https://evil.example'), { outcome: 'origin_unauthorized' });
  assert.equal((fixture.repository as MemorySessionFixture).records.size, 0);
});

await test('PostgREST repository scopes every operation to the tenant client and stored binding/origin', async () => {
  queryTrace.length = 0;
  const client = tenantClient(agencyA);
  const repository = new SupabaseTenantSessionRepository();
  const record: TenantSessionRecordInput = {
    sessionId: idList[0]!, conversationId: idList[1]!, tenantBindingHash: tenantBindingHash(agencyA), origin: originA,
    sessionAnchorAt: new Date(now).toISOString(), absoluteExpiresAt: new Date(now + MAX_SESSION_LIFETIME_MS).toISOString(), expectedAgencyId: agencyA,
  };
  await repository.create(client, record);
  await repository.findActive(client, { sessionId: record.sessionId, tenantBindingHash: record.tenantBindingHash, origin: originA, now: new Date(now).toISOString(), expectedAgencyId: agencyA });
  await repository.revoke(client, { sessionId: record.sessionId, tenantBindingHash: record.tenantBindingHash, origin: originA, now: new Date(now).toISOString(), expectedAgencyId: agencyA });
  assert.deepEqual(queryTrace.map((trace) => trace.table), ['visitor_sessions', 'visitor_sessions', 'visitor_sessions']);
  assert(queryTrace[0]?.operations.some(([op, , value]) => op === 'insert' && typeof value === 'object' && value !== null && 'tenant_binding_hash' in value));
  for (const trace of queryTrace.slice(1)) {
    assert(trace.operations.some(([op, column, value]) => op === 'eq' && column === 'tenant_binding_hash' && value === tenantBindingHash(agencyA)));
    assert(trace.operations.some(([op, column, value]) => op === 'eq' && column === 'origin' && value === originA));
    assert(trace.operations.some(([op, column]) => op === 'is' && column === 'revoked_at'));
    assert(trace.operations.some(([op, column]) => op === 'gt' && column === 'absolute_expires_at'));
  }
});

await test('session repository rejects a client from another tenant and sanitizes raw database errors', async () => {
  const repository = new SupabaseTenantSessionRepository();
  const record: TenantSessionRecordInput = { sessionId: idList[0]!, conversationId: idList[1]!, tenantBindingHash: tenantBindingHash(agencyA), origin: originA, sessionAnchorAt: new Date(now).toISOString(), absoluteExpiresAt: new Date(now + MAX_SESSION_LIFETIME_MS).toISOString(), expectedAgencyId: agencyA };
  await assert.rejects(repository.create(tenantClient(agencyB), record), /Tenant database client scope mismatch/);
  const badClient = tenantClient(agencyA, null, new Error('synthetic database secret'));
  await assert.rejects(repository.findActive(badClient, { sessionId: idList[0]!, tenantBindingHash: tenantBindingHash(agencyA), origin: originA, now: new Date(now).toISOString(), expectedAgencyId: agencyA }), (error: unknown) => error instanceof Error && !error.message.includes('synthetic database secret'));
});

await test('tenant binding hashes are distinct and migration stores no session token or signing key', async () => {
  assert.notEqual(tenantBindingHash(agencyA), tenantBindingHash(agencyB));
  const migration = await readFile(new URL('../supabase/migrations/20261119000000_tenant_session_records.sql', import.meta.url), 'utf8');
  const migrationSql = migration.replace(/^--.*$/gm, '');
  assert.match(migrationSql, /CREATE TABLE public\.visitor_sessions/);
  assert.match(migrationSql, /tenant_binding_hash CHAR\(64\)/);
  assert.match(migrationSql, /origin TEXT NOT NULL/);
  assert.match(migrationSql, /absolute_expires_at TIMESTAMPTZ NOT NULL/);
  assert.match(migrationSql, /revoked_at TIMESTAMPTZ/);
  assert.match(migrationSql, /ENABLE ROW LEVEL SECURITY/);
  assert.doesNotMatch(migrationSql, /session_token|signing_key|agency_id/i);
});

process.stdout.write(`Passed ${passed} tests.\n`);
