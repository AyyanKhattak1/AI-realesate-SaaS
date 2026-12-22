import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DistributedRateLimiter, CentralRegistryDistributedRateLimitStorage, type DistributedRateLimitBucketRequest, type DistributedRateLimitStorage } from '../src/lib/security/distributed-rate-limiter.ts';
import { createDeploymentDistributedRateLimitKeySource, parseDistributedRateLimitHmacKey, DistributedRateLimitKeySourceError } from '../src/lib/security/distributed-rate-limit-key-source.ts';
import type { TenantContext } from '../src/types/tenant.ts';

const agencyA = 'aaaaaaaa-0000-4000-8000-000000000001';
const agencyB = 'bbbbbbbb-0000-4000-8000-000000000002';
const sessionA = '30000000-0000-4000-8000-000000000003';
const sessionB = '40000000-0000-4000-8000-000000000004';
const ipA = '203.0.113.25';
const ipB = '203.0.113.26';
const hmacKey = `hex:${Buffer.from(Array.from({ length: 32 }, (_, index) => index + 11)).toString('hex')}`;
const key = parseDistributedRateLimitHmacKey(hmacKey);
const context = (agencyId: string): TenantContext => ({
  agency: { id: agencyId, slug: 'agency', name: 'Agency', status: 'active', verifiedDomains: [], rateLimitRpm: 30, monthlyMessageQuota: 100, currentMonthMessageCount: 0, timezone: 'UTC' },
  resolvedAt: new Date('2026-11-19T00:00:00.000Z'),
});
let fakeNow = Date.UTC(2026, 10, 19, 12, 0, 0);

class SharedAtomicMockStorage implements DistributedRateLimitStorage {
  readonly requests: DistributedRateLimitBucketRequest[] = [];
  private readonly counts = new Map<string, number>();
  async consume(request: DistributedRateLimitBucketRequest): Promise<unknown> {
    this.requests.push(request);
    const now = fakeNow;
    const windowMs = request.windowSeconds * 1000;
    const windowStart = Math.floor(now / windowMs) * windowMs;
    const bucket = `${request.scope}:${request.bucketHash}:${request.windowSeconds}:${windowStart}`;
    const current = this.counts.get(bucket) ?? 0;
    const allowed = current < request.limit;
    const count = allowed ? current + 1 : current;
    if (allowed) this.counts.set(bucket, count);
    return [{ allowed, current_count: count, reset_at: new Date(windowStart + windowMs).toISOString() }];
  }
}

function makeLimiter(storage: DistributedRateLimitStorage, options: { key?: Buffer; keyFailure?: boolean } = {}) {
  return new DistributedRateLimiter({
    keySource: { async getKey() { if (options.keyFailure) throw new Error(hmacKey); return Buffer.from(options.key ?? key); } },
    storage,
    now: () => fakeNow,
  });
}
const policy = { limit: 2, windowSeconds: 60 };
let passed = 0;
async function test(name: string, run: () => void | Promise<void>) { await run(); passed++; process.stdout.write(`  ✓ ${name}\n`); }

process.stdout.write('\nDistributed rate limiter tests\n');

await test('strictly parses a dedicated HMAC key and rejects missing, malformed and weak key material', async () => {
  assert.equal(parseDistributedRateLimitHmacKey(hmacKey).length, 32);
  for (const candidate of [undefined, '', 'utf8:do-not-accept', `hex:${'00'.repeat(32)}`, `hex:${'a1'.repeat(40)}`]) {
    assert.throws(() => parseDistributedRateLimitHmacKey(candidate), DistributedRateLimitKeySourceError);
  }
  await assert.rejects(createDeploymentDistributedRateLimitKeySource(() => { throw new Error(hmacKey); }).getKey(), (error: unknown) => error instanceof DistributedRateLimitKeySourceError && !error.message.includes(hmacKey));
});

await test('allows requests below limit and limits at and beyond the configured allowance', async () => {
  fakeNow = Date.UTC(2026, 10, 19, 12, 0, 0);
  const storage = new SharedAtomicMockStorage(); const limiter = makeLimiter(storage);
  assert.deepEqual(await limiter.checkIp(ipA, 'chat', policy), { outcome: 'allowed', remaining: 1, resetAt: new Date(Date.UTC(2026, 10, 19, 12, 1, 0)) });
  assert.deepEqual(await limiter.checkIp(ipA, 'chat', policy), { outcome: 'allowed', remaining: 0, resetAt: new Date(Date.UTC(2026, 10, 19, 12, 1, 0)) });
  const limited = await limiter.checkIp(ipA, 'chat', policy);
  assert.equal(limited.outcome, 'limited');
  if (limited.outcome === 'limited') { assert.equal(limited.remaining, 0); assert.equal(limited.retryAfterMs, 60_000); }
});

await test('concurrent requests across limiter instances share an atomic allowance', async () => {
  fakeNow = Date.UTC(2026, 10, 19, 12, 0, 0);
  const sharedStorage = new SharedAtomicMockStorage();
  const instanceA = makeLimiter(sharedStorage); const instanceB = makeLimiter(sharedStorage);
  const decisions = await Promise.all(Array.from({ length: 30 }, (_, index) =>
    (index % 2 === 0 ? instanceA : instanceB).checkIp(ipA, 'chat', { limit: 5, windowSeconds: 60 })));
  assert.equal(decisions.filter((result) => result.outcome === 'allowed').length, 5);
  assert.equal(decisions.filter((result) => result.outcome === 'limited').length, 25);
});

await test('separates IP, tenant and session buckets and namespaces endpoint purposes', async () => {
  const storage = new SharedAtomicMockStorage(); const limiter = makeLimiter(storage);
  await limiter.checkIp(ipA, 'chat', policy);
  await limiter.checkIp(ipB, 'chat', policy);
  await limiter.checkIp(ipA, 'session_init', policy);
  await limiter.checkTenant(context(agencyA), 'chat', policy);
  await limiter.checkTenant(context(agencyB), 'chat', policy);
  await limiter.checkSession(context(agencyA), sessionA, 'chat', policy);
  await limiter.checkSession(context(agencyA), sessionB, 'chat', policy);
  assert.equal(new Set(storage.requests.map((request) => request.bucketHash)).size, 7);
});

await test('only HMAC digests reach storage; raw IP, tenant and session identifiers are absent', async () => {
  const storage = new SharedAtomicMockStorage(); const limiter = makeLimiter(storage);
  await limiter.checkIp(ipA, 'chat', policy);
  await limiter.checkTenant(context(agencyA), 'chat', policy);
  await limiter.checkSession(context(agencyA), sessionA, 'chat', policy);
  for (const request of storage.requests) {
    assert.match(request.bucketHash, /^[0-9a-f]{64}$/);
    const serialized = JSON.stringify(request);
    for (const identifier of [ipA, agencyA, sessionA]) assert.equal(serialized.includes(identifier), false);
  }
});

await test('uses fixed database-aligned window rollover and expiration semantics', async () => {
  const storage = new SharedAtomicMockStorage(); const limiter = makeLimiter(storage);
  fakeNow = Date.UTC(2026, 10, 19, 12, 0, 59, 900);
  assert.equal((await limiter.checkIp(ipA, 'chat', { limit: 1, windowSeconds: 60 })).outcome, 'allowed');
  fakeNow = Date.UTC(2026, 10, 19, 12, 1, 0);
  const afterBoundary = await limiter.checkIp(ipA, 'chat', { limit: 1, windowSeconds: 60 });
  assert.equal(afterBoundary.outcome, 'allowed');
});

await test('malformed identifiers and policies fail without storage access', async () => {
  const storage = new SharedAtomicMockStorage(); const limiter = makeLimiter(storage);
  assert.deepEqual(await limiter.checkIp('not-an-ip', 'chat', policy), { outcome: 'invalid_request' });
  assert.deepEqual(await limiter.checkTenant(context('bad-id'), 'chat', policy), { outcome: 'invalid_request' });
  assert.deepEqual(await limiter.checkSession(context(agencyA), 'not-a-session', 'chat', policy), { outcome: 'invalid_request' });
  assert.deepEqual(await limiter.checkIp(ipA, 'chat', { limit: 0, windowSeconds: 60 }), { outcome: 'invalid_request' });
  assert.equal(storage.requests.length, 0);
});

await test('key-source, storage, timeout, malformed and unexpected RPC outcomes fail closed', async () => {
  const storage = new SharedAtomicMockStorage();
  assert.deepEqual(await makeLimiter(storage, { keyFailure: true }).checkIp(ipA, 'chat', policy), { outcome: 'unavailable' });
  for (const result of [null, [], [{ allowed: true, current_count: 3, reset_at: '2026-11-19T12:01:00.000Z' }], [{ allowed: 'yes', current_count: 1, reset_at: 'now' }], [{ allowed: false, current_count: 1, reset_at: 'invalid' }], [{ allowed: true, current_count: 1, reset_at: 'invalid', extra: true }]]) {
    const malformed: DistributedRateLimitStorage = { async consume() { return result; } };
    assert.deepEqual(await makeLimiter(malformed).checkIp(ipA, 'chat', policy), { outcome: 'unavailable' });
  }
  const failed: DistributedRateLimitStorage = { async consume() { throw new Error(`database failure ${hmacKey}`); } };
  assert.deepEqual(await makeLimiter(failed).checkIp(ipA, 'chat', policy), { outcome: 'unavailable' });
});

await test('PostgREST adapter sends the exact RPC contract without raw identifiers and fails safely', async () => {
  let requestUrl = ''; let requestInit: RequestInit | undefined;
  const storage = new CentralRegistryDistributedRateLimitStorage({
    getDatabase: () => ({ supabaseUrl: 'https://registry.example.test', serviceRoleKey: 'synthetic-registry-role-key' }),
    fetcher: async (input, init) => { requestUrl = String(input); requestInit = init; return Response.json([{ allowed: true, current_count: 1, reset_at: '2026-11-19T12:01:00.000Z' }]); },
  });
  const bucketHash = 'ab'.repeat(32);
  const payload = await storage.consume({ scope: 'ip', bucketHash, limit: 5, windowSeconds: 60 });
  assert.equal(requestUrl, 'https://registry.example.test/rest/v1/rpc/consume_distributed_rate_limit');
  assert.equal(requestInit?.method, 'POST'); assert.equal(requestInit?.cache, 'no-store');
  assert.deepEqual(JSON.parse(String(requestInit?.body)), { p_scope: 'ip', p_bucket_hash: bucketHash, p_limit: 5, p_window_seconds: 60 });
  assert.equal(JSON.stringify(payload).includes(ipA), false);
  const unavailable = new CentralRegistryDistributedRateLimitStorage({ getDatabase: () => { throw new Error(hmacKey); }, fetcher: async () => Response.json([]) });
  await assert.rejects(unavailable.consume({ scope: 'ip', bucketHash, limit: 5, windowSeconds: 60 }), (error: unknown) => error instanceof Error && !error.message.includes(hmacKey));
});

await test('Agency deployment rate adapter calls local RPC with the strict existing response contract', async () => {
  let requestUrl = '';
  let body: unknown;
  const storage = new CentralRegistryDistributedRateLimitStorage({
    getDatabase: () => ({ supabaseUrl: 'https://abcdefghijklmnopqrst.supabase.co', serviceRoleKey: 'synthetic-agency-role-key' }),
    rpcName: 'consume_deployment_rate_limit',
    fetcher: async (input, init) => {
      requestUrl = String(input); body = JSON.parse(String(init?.body));
      return Response.json([{ allowed: false, current_count: 2, reset_at: '2026-11-19T12:01:00.000Z' }]);
    },
  });
  const result = await storage.consume({ scope: 'tenant', bucketHash: 'cd'.repeat(32), limit: 1, windowSeconds: 60 });
  assert.equal(requestUrl, 'https://abcdefghijklmnopqrst.supabase.co/rest/v1/rpc/consume_deployment_rate_limit');
  assert.deepEqual(body, { p_scope: 'tenant', p_bucket_hash: 'cd'.repeat(32), p_limit: 1, p_window_seconds: 60 });
  assert.deepEqual(result, [{ allowed: false, current_count: 2, reset_at: '2026-11-19T12:01:00.000Z' }]);
  const limiter = makeLimiter({ async consume() { return result; } });
  const limited = await limiter.checkTenant(context(agencyA), 'chat', { limit: 1, windowSeconds: 60 });
  assert.equal(limited.outcome, 'limited');
});

await test('invalid deployment rate RPC responses and database errors remain unavailable', async () => {
  const malformed = new CentralRegistryDistributedRateLimitStorage({
    getDatabase: () => ({ supabaseUrl: 'https://abcdefghijklmnopqrst.supabase.co', serviceRoleKey: 'synthetic-agency-role-key' }),
    rpcName: 'consume_deployment_rate_limit', fetcher: async () => Response.json([{ allowed: 'true', current_count: 1, reset_at: 'bad' }]),
  });
  const malformedDecision = await makeLimiter({ async consume(request) { return malformed.consume(request); } }).checkIp(ipA, 'chat', policy);
  assert.deepEqual(malformedDecision, { outcome: 'unavailable' });
  const failed = new CentralRegistryDistributedRateLimitStorage({
    getDatabase: () => ({ supabaseUrl: 'https://abcdefghijklmnopqrst.supabase.co', serviceRoleKey: 'synthetic-agency-role-key' }),
    rpcName: 'consume_deployment_rate_limit', fetcher: async () => Response.json({ code: '42501' }, { status: 403 }),
  });
  const failedDecision = await makeLimiter({ async consume(request) { return failed.consume(request); } }).checkIp(ipA, 'chat', policy);
  assert.deepEqual(failedDecision, { outcome: 'unavailable' });
});

await test('production limiter has no in-memory fallback and migration defines only bounded atomic hashed buckets', async () => {
  const source = await readFile(new URL('../src/lib/security/distributed-rate-limiter.ts', import.meta.url), 'utf8');
  const migration = await readFile(new URL('../supabase/registry/supabase/migrations/20261119000000_distributed_rate_limit_counters.sql', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /InMemoryRateLimiter/); assert.doesNotMatch(source, /new Map</);
  assert.match(source, /import 'server-only';/);
  assert.match(migration, /CREATE FUNCTION consume_distributed_rate_limit\([\s\S]*p_scope TEXT[\s\S]*p_bucket_hash TEXT[\s\S]*p_limit INTEGER[\s\S]*p_window_seconds INTEGER/);
  assert.match(migration, /ON CONFLICT \(scope, bucket_hash, window_seconds, window_start\)/);
  assert.match(migration, /WHERE bucket\.request_count < p_limit/);
  assert.match(migration, /ALTER TABLE distributed_rate_limit_counters ENABLE ROW LEVEL SECURITY/);
  const deploymentMigration = await readFile(new URL('../supabase/migrations/20261221000000_agency_deployment_enforcement.sql', import.meta.url), 'utf8');
  assert.match(deploymentMigration, /PRIMARY KEY \(scope, bucket_hash, window_start\)/);
  assert.match(deploymentMigration, /RETURNS TABLE \(allowed boolean, current_count bigint, reset_at timestamptz\)/);
  assert.match(deploymentMigration, /ON CONFLICT \(scope, bucket_hash, window_start\)/);
  assert.match(deploymentMigration, /delayed across a boundary can update only its original row/);
  assert.match(deploymentMigration, /deployment_rate_counters_cleanup_idx[\s\S]+expires_at, scope, bucket_hash, window_start/);
  assert.match(deploymentMigration, /LIMIT 100[\s\S]+FOR UPDATE SKIP LOCKED/);
  assert.match(deploymentMigration, /PERFORM private\.cleanup_deployment_enforcement_batch\(\)/);
});

process.stdout.write(`Passed ${passed} tests.\n`);
