import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  CentralRegistryAgencyMessageQuotaRepository,
  type CentralRegistryAgencyMessageQuotaDependencies,
} from '../src/modules/tenant/central-registry-agency-message-quota.ts';
import type { TenantContext } from '../src/types/tenant.ts';

const agencyId = 'aaaaaaaa-0000-4000-8000-000000000001';
const key = '44444444-4444-4444-8444-444444444444';
const fingerprint = 'a'.repeat(64);
const roleKey = 'synthetic-central-registry-service-role-key';
const registryUrl = 'https://registry.example.test';
const context: TenantContext = {
  agency: { id: agencyId, slug: 'agency-a', name: 'Agency A', status: 'active', verifiedDomains: [], rateLimitRpm: 30, monthlyMessageQuota: 1, currentMonthMessageCount: 1, timezone: 'UTC' },
  resolvedAt: new Date('2026-11-19T00:00:00.000Z'),
  quotaSnapshot: { monthlyMessageQuota: 1, currentMonthMessageCount: 1, observedAt: '2026-11-01T00:00:00.000Z', resetsAt: '2026-12-01T00:00:00.000Z', authoritative: false },
};
const db = { supabaseUrl: registryUrl, serviceRoleKey: roleKey };
const fixedNow = () => new Date('2026-11-19T23:59:00.000Z');

function repository(overrides: Partial<CentralRegistryAgencyMessageQuotaDependencies> = {}) {
  return new CentralRegistryAgencyMessageQuotaRepository({ getDatabase: () => db, now: fixedNow, ...overrides });
}
let passed = 0;
async function test(name: string, run: () => void | Promise<void>) { await run(); passed++; process.stdout.write(`  ✓ ${name}\n`); }

process.stdout.write('\nCentral Registry atomic message quota tests\n');

await test('reserves one message through the exact RPC using server-derived agency and UTC period', async () => {
  let requestUrl = '';
  let requestInit: RequestInit | undefined;
  const repo = repository({ fetcher: async (input, init) => { requestUrl = String(input); requestInit = init; return Response.json([{ outcome: 'reserved', reservation_outcome: 'reserved', used_count: 7, reservation_period: '2026-11-01' }]); } });
  assert.deepEqual(await repo.reserveMessage(context, key, fingerprint), { outcome: 'reserved', reservationOutcome: 'reserved', usedCount: '7', periodStart: '2026-11-01' });
  assert.equal(requestUrl, `${registryUrl}/rest/v1/rpc/reserve_agency_message_v2`);
  assert.equal(requestInit?.method, 'POST');
  assert.deepEqual(JSON.parse(String(requestInit?.body)), { p_agency_id: agencyId, p_period_start: '2026-11-01', p_idempotency_key: key, p_request_fingerprint: fingerprint });
  const headers = new Headers(requestInit?.headers);
  assert.equal(headers.get('apikey'), roleKey); assert.equal(headers.get('content-type'), 'application/json');
  assert.equal(requestInit?.cache, 'no-store'); assert(requestInit?.signal instanceof AbortSignal);
});

await test('maps quota-exhausted and inactive/unknown agency SQL outcomes explicitly', async () => {
  const exhausted = repository({ fetcher: async () => Response.json([{ outcome: 'exhausted', reservation_outcome: 'exhausted', used_count: null, reservation_period: '2026-11-01' }]) });
  const inactive = repository({ fetcher: async () => Response.json([{ outcome: 'inactive_agency', reservation_outcome: null, used_count: null, reservation_period: null }]) });
  assert.deepEqual(await exhausted.reserveMessage(context, key, fingerprint), { outcome: 'exhausted' });
  assert.deepEqual(await inactive.reserveMessage(context, key, fingerprint), { outcome: 'inactive_agency' });
});

await test('rejects malformed or unauthorized contexts without making an RPC call', async () => {
  let calls = 0;
  const repo = repository({ fetcher: async () => { calls++; return Response.json(1); } });
  const malformed = { ...context, agency: { ...context.agency, id: 'not-a-uuid' } };
  const inactive = { ...context, agency: { ...context.agency, status: 'suspended' as const } };
  assert.deepEqual(await repo.reserveMessage(malformed, key, fingerprint), { outcome: 'invalid_request' });
  assert.deepEqual(await repo.reserveMessage(inactive, key, fingerprint), { outcome: 'invalid_request' });
  assert.equal(calls, 0);
});

await test('fails closed on malformed and unexpected successful RPC responses', async () => {
  for (const response of [
    new Response('not json', { status: 200 }), Response.json(null), Response.json(0),
    Response.json(-1), Response.json(1.5), Response.json(Number.MAX_SAFE_INTEGER + 1),
    Response.json({ used_count: 3 }), Response.json('0'), Response.json('01'),
  ]) {
    assert.deepEqual(await repository({ fetcher: async () => response }).reserveMessage(context, key, fingerprint), { outcome: 'registry_failure' });
  }
});

await test('fails closed on registry configuration, HTTP, fetch, and timeout failures', async () => {
  const missingConfig = new CentralRegistryAgencyMessageQuotaRepository({ getDatabase: () => { throw new Error(roleKey); }, now: fixedNow, fetcher: async () => Response.json(1) });
  assert.deepEqual(await missingConfig.reserveMessage(context, key, fingerprint), { outcome: 'registry_failure' });
  const invalidConfig = new CentralRegistryAgencyMessageQuotaRepository({ getDatabase: () => ({ supabaseUrl: 'http://registry.example.test', serviceRoleKey: roleKey }), now: fixedNow, fetcher: async () => Response.json(1) });
  assert.deepEqual(await invalidConfig.reserveMessage(context, key, fingerprint), { outcome: 'registry_failure' });
  for (const error of [new Error('network failure'), new DOMException('timed out', 'TimeoutError')]) {
    const failed = repository({ fetcher: async () => { throw error; } });
    assert.deepEqual(await failed.reserveMessage(context, key, fingerprint), { outcome: 'registry_failure' });
  }
  assert.deepEqual(await repository({ fetcher: async () => Response.json({ message: `internal error ${roleKey}` }, { status: 500 }) }).reserveMessage(context, key, fingerprint), { outcome: 'registry_failure' });
});

await test('bounds RPC response consumption', async () => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode(' '.repeat(5000))); controller.close(); },
  });
  const result = await repository({ fetcher: async () => new Response(body, { status: 200 }) }).reserveMessage(context, key, fingerprint);
  assert.deepEqual(result, { outcome: 'registry_failure' });
});

await test('binds RPC solely to the authorized context and rejects malformed agency identifiers', async () => {
  const seen: Array<{ agencyId: string; body: string }> = [];
  const repo = repository({ fetcher: async (_input, init) => {
    const body = String(init?.body); seen.push({ agencyId: JSON.parse(body).p_agency_id, body }); return Response.json([{ outcome: 'reserved', reservation_outcome: 'reserved', used_count: '9223372036854775807', reservation_period: '2026-11-01' }]);
  } });
  const result = await repo.reserveMessage(context, key, fingerprint);
  assert.deepEqual(result, { outcome: 'reserved', reservationOutcome: 'reserved', usedCount: '9223372036854775807', periodStart: '2026-11-01' });
  assert.equal(seen[0].agencyId, agencyId);
  assert.equal(seen[0].body.includes('conversationId'), false);
  assert.deepEqual(await repo.reserveMessage({ ...context, agency: { ...context.agency, id: '' } }, key, fingerprint), { outcome: 'invalid_request' });
  assert.equal(seen.length, 1);
});

await test('replays identical request without charging twice and maps conflicts', async () => {
  let calls = 0;
  const repo = repository({ fetcher: async (_input, init) => { calls++; assert.equal(JSON.parse(String(init?.body)).p_request_fingerprint, fingerprint); return Response.json([{ outcome: 'replayed', reservation_outcome: 'reserved', used_count: 1, reservation_period: '2026-11-01' }]); } });
  const first = await repo.reserveMessage(context, key, fingerprint);
  const second = await repo.reserveMessage(context, key, fingerprint);
  assert.equal(first.outcome, 'replayed'); assert.equal(second.outcome, 'replayed'); assert.equal(calls, 2);
  const conflict = repository({ fetcher: async () => Response.json([{ outcome: 'conflict', reservation_outcome: 'reserved', used_count: 1, reservation_period: '2026-11-01' }]) });
  assert.deepEqual(await conflict.reserveMessage(context, key, 'b'.repeat(64)), { outcome: 'conflict' });
  assert.equal('settleMessage' in repo, false); assert.equal('releaseMessage' in repo, false);
});

await test('never returns service-role keys or raw error content', async () => {
  const repo = repository({ fetcher: async () => Response.json({ message: `db error: ${roleKey}`, detail: 'sensitive request detail' }, { status: 500 }) });
  const result = await repo.reserveMessage(context, key, fingerprint);
  assert.deepEqual(result, { outcome: 'registry_failure' });
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(roleKey), false); assert.equal(serialized.includes('sensitive request detail'), false);
});

await test('migration defines transaction-safe idempotency, per-agency serialization, and bounded retention', async () => {
  const sql = await readFile(new URL('../supabase/registry/supabase/migrations/20261121000000_quota_idempotency_across_periods.sql', import.meta.url), 'utf8');
  const retentionSql = await readFile(new URL('../supabase/registry/supabase/migrations/20261120000000_idempotent_agency_message_quota.sql', import.meta.url), 'utf8');
  const initialSql = await readFile(new URL('../supabase/registry/supabase/migrations/20261106000000_central_tenant_registry.sql', import.meta.url), 'utf8');
  assert.match(sql, /PRIMARY KEY \(agency_id, idempotency_key\)/);
  assert.match(sql, /FROM agencies WHERE id = p_agency_id AND status = 'active' FOR UPDATE/);
  assert.match(sql, /request_fingerprint <> p_request_fingerprint/);
  assert.match(sql, /WHERE agency_id = p_agency_id AND idempotency_key = p_idempotency_key/);
  assert.match(sql, /Resolve a retry before validating the submitted period/);
  assert.match(sql, /agency_monthly_usage\.messages_used < v_quota/);
  assert.match(sql, /INSERT INTO agency_message_quota_reservations/);
  assert.match(retentionSql, /DELETE FROM agency_message_quota_reservations[\s\S]+INTERVAL '13 months'/);
  assert.match(sql, /p_period_start <> v_current_period/);
  assert.match(initialSql, /GRANT EXECUTE ON FUNCTION reserve_agency_message\(UUID, DATE\) TO service_role/);
  assert.match(retentionSql, /REVOKE ALL ON FUNCTION reserve_agency_message\(UUID, DATE\) FROM PUBLIC, anon, authenticated, service_role/);
});

await test('uses UTC month boundaries and rejects invalid server dates and request keys', async () => {
  const boundary = repository({ now: () => new Date('2026-12-01T00:00:00.000Z'), fetcher: async (_input, init) => {
    assert.equal(JSON.parse(String(init?.body)).p_period_start, '2026-12-01');
    return Response.json([{ outcome: 'reserved', reservation_outcome: 'reserved', used_count: 1, reservation_period: '2026-12-01' }]);
  } });
  assert.equal((await boundary.reserveMessage(context, key, fingerprint)).outcome, 'reserved');
  const invalidDate = new CentralRegistryAgencyMessageQuotaRepository({ getDatabase: () => db, now: () => new Date(Number.NaN), fetcher: async () => { throw new Error('must not call'); } });
  assert.deepEqual(await invalidDate.reserveMessage(context, key, fingerprint), { outcome: 'invalid_request' });
  assert.deepEqual(await boundary.reserveMessage(context, 'invalid-key', fingerprint), { outcome: 'invalid_request' });
});

await test('matching reservation retry after UTC rollover returns its original period', async () => {
  let now = new Date('2026-11-30T23:59:59.999Z');
  const sentPeriods: string[] = [];
  const repo = repository({ now: () => now, fetcher: async (_input, init) => {
    sentPeriods.push(JSON.parse(String(init?.body)).p_period_start);
    return Response.json([{ outcome: 'replayed', reservation_outcome: 'reserved', used_count: 9, reservation_period: '2026-11-01' }]);
  } });
  const first = await repo.reserveMessage(context, key, fingerprint);
  now = new Date('2026-12-01T00:00:00.000Z');
  const retry = await repo.reserveMessage(context, key, fingerprint);
  assert.deepEqual(sentPeriods, ['2026-11-01', '2026-12-01']);
  assert.deepEqual(first, { outcome: 'replayed', reservationOutcome: 'reserved', usedCount: '9', periodStart: '2026-11-01' });
  assert.deepEqual(retry, first);
});

await test('exhaustion and fingerprint conflicts replay across the month boundary; new key uses new period', async () => {
  let now = new Date('2026-11-30T23:59:59.999Z');
  const repo = repository({ now: () => now, fetcher: async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.p_idempotency_key === key) return Response.json([{ outcome: 'replayed', reservation_outcome: 'exhausted', used_count: null, reservation_period: '2026-11-01' }]);
    if (body.p_idempotency_key === '55555555-5555-4555-8555-555555555555') return Response.json([{ outcome: 'conflict', reservation_outcome: 'exhausted', used_count: null, reservation_period: '2026-11-01' }]);
    return Response.json([{ outcome: 'reserved', reservation_outcome: 'reserved', used_count: 1, reservation_period: '2026-12-01' }]);
  } });
  const exhausted = await repo.reserveMessage(context, key, fingerprint);
  now = new Date('2026-12-01T00:00:00.000Z');
  assert.deepEqual(await repo.reserveMessage(context, key, fingerprint), { outcome: 'replayed', reservationOutcome: 'exhausted', periodStart: '2026-11-01' });
  assert.deepEqual(await repo.reserveMessage(context, '55555555-5555-4555-8555-555555555555', 'b'.repeat(64)), { outcome: 'conflict' });
  const fresh = await repo.reserveMessage(context, '66666666-6666-4666-8666-666666666666', 'c'.repeat(64));
  assert.deepEqual(exhausted, { outcome: 'replayed', reservationOutcome: 'exhausted', periodStart: '2026-11-01' });
  assert.deepEqual(fresh, { outcome: 'reserved', reservationOutcome: 'reserved', usedCount: '1', periodStart: '2026-12-01' });
});

await test('concurrent mocked retries preserve one original reservation result across rollover', async () => {
  let calls = 0;
  const repo = repository({ now: () => new Date('2027-01-01T00:00:00.000Z'), fetcher: async () => {
    calls++;
    return Response.json([{ outcome: 'replayed', reservation_outcome: 'reserved', used_count: 1, reservation_period: '2026-12-01' }]);
  } });
  const results = await Promise.all(Array.from({ length: 8 }, () => repo.reserveMessage(context, key, fingerprint)));
  assert.equal(calls, 8);
  assert(results.every((result) => result.outcome === 'replayed' && result.periodStart === '2026-12-01'));
});

await test('Agency deployment adapter uses the local RPC and sends trusted status and configured quota', async () => {
  let requestUrl = '';
  let body: Record<string, unknown> = {};
  const local = new CentralRegistryAgencyMessageQuotaRepository({
    getDatabase: () => ({ supabaseUrl: 'https://abcdefghijklmnopqrst.supabase.co', serviceRoleKey: roleKey }),
    rpcName: 'reserve_deployment_message', deploymentLocal: true, now: fixedNow,
    fetcher: async (input, init) => {
      requestUrl = String(input); body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json([{ outcome: 'reserved', reservation_outcome: 'reserved', reservation_period: '2026-11-01', used_count: 1 }]);
    },
  });
  assert.deepEqual(await local.reserveMessage(context, key, fingerprint), { outcome: 'reserved', reservationOutcome: 'reserved', usedCount: '1', periodStart: '2026-11-01' });
  assert.equal(requestUrl, 'https://abcdefghijklmnopqrst.supabase.co/rest/v1/rpc/reserve_deployment_message');
  assert.deepEqual(body, { p_period_start: '2026-11-01', p_idempotency_key: key, p_request_fingerprint: fingerprint, p_monthly_limit: 1, p_agency_active: true });
  const inactiveContext = { ...context, agency: { ...context.agency, status: 'suspended' as const } };
  const inactive = new CentralRegistryAgencyMessageQuotaRepository({
    getDatabase: () => db, rpcName: 'reserve_deployment_message', deploymentLocal: true, now: fixedNow,
    fetcher: async (_input, init) => {
      assert.equal(JSON.parse(String(init?.body)).p_agency_active, false);
      return Response.json([{ outcome: 'inactive_agency', reservation_outcome: 'exhausted', reservation_period: '2026-11-01', used_count: null }]);
    },
  });
  assert.deepEqual(await inactive.reserveMessage(inactiveContext, key, fingerprint), { outcome: 'inactive_agency' });
});

await test('Agency deployment adapter preserves all seven quota outcomes and fails closed on invalid RPC data', async () => {
  const cases: Array<{ row: Record<string, unknown>; expected: string }> = [
    { row: { outcome: 'reserved', reservation_outcome: 'reserved', reservation_period: '2026-11-01', used_count: 1 }, expected: 'reserved' },
    { row: { outcome: 'exhausted', reservation_outcome: 'exhausted', reservation_period: '2026-11-01', used_count: null }, expected: 'exhausted' },
    { row: { outcome: 'replayed', reservation_outcome: 'reserved', reservation_period: '2026-11-01', used_count: 1 }, expected: 'replayed' },
    { row: { outcome: 'conflict', reservation_outcome: 'reserved', reservation_period: '2026-11-01', used_count: 1 }, expected: 'conflict' },
    { row: { outcome: 'inactive_agency', reservation_outcome: 'exhausted', reservation_period: '2026-11-01', used_count: null }, expected: 'inactive_agency' },
    { row: { outcome: 'invalid_request', reservation_outcome: 'exhausted', reservation_period: '2026-11-01', used_count: null }, expected: 'invalid_request' },
    { row: { outcome: 'storage_failure', reservation_outcome: 'exhausted', reservation_period: '2026-11-01', used_count: null }, expected: 'registry_failure' },
  ];
  for (const item of cases) {
    const local = new CentralRegistryAgencyMessageQuotaRepository({
      getDatabase: () => ({ supabaseUrl: 'https://abcdefghijklmnopqrst.supabase.co', serviceRoleKey: roleKey }),
      rpcName: 'reserve_deployment_message', deploymentLocal: true, now: fixedNow,
      fetcher: async () => Response.json([item.row]),
    });
    assert.equal((await local.reserveMessage(context, key, fingerprint)).outcome, item.expected);
  }
  const unavailable = new CentralRegistryAgencyMessageQuotaRepository({
    getDatabase: () => ({ supabaseUrl: 'https://abcdefghijklmnopqrst.supabase.co', serviceRoleKey: roleKey }),
    rpcName: 'reserve_deployment_message', deploymentLocal: true, now: fixedNow,
    fetcher: async () => Response.json([{ outcome: 'storage_failure' }]),
  });
  assert.deepEqual(await unavailable.reserveMessage(context, key, fingerprint), { outcome: 'registry_failure' });
  const transportFailure = new CentralRegistryAgencyMessageQuotaRepository({
    getDatabase: () => ({ supabaseUrl: 'https://abcdefghijklmnopqrst.supabase.co', serviceRoleKey: roleKey }),
    rpcName: 'reserve_deployment_message', deploymentLocal: true, now: fixedNow,
    fetcher: async () => { throw new Error(roleKey); },
  });
  assert.deepEqual(await transportFailure.reserveMessage(context, key, fingerprint), { outcome: 'registry_failure' });
});

await test('deployment migration documents outcome mapping, idempotency serialization, and service-only RPC grants', async () => {
  const sql = await readFile(new URL('../supabase/migrations/20261221000000_agency_deployment_enforcement.sql', import.meta.url), 'utf8');
  for (const outcome of ['reserved', 'exhausted', 'replayed', 'conflict', 'inactive_agency', 'invalid_request', 'storage_failure']) assert.match(sql, new RegExp(outcome));
  assert.match(sql, /pg_advisory_xact_lock/);
  assert.match(sql, /request_fingerprint <> p_request_fingerprint/);
  assert.match(sql, /p_period_start <> v_current_period/);
  assert.match(sql, /FROM PUBLIC, anon, authenticated, service_role/);
  assert.match(sql, /TO service_role/);
  assert.match(sql, /SET search_path = pg_catalog, pg_temp/);
  assert.match(sql, /deployment_message_reservations_retention_idx[\s\S]+period_start, idempotency_key/);
  assert.match(sql, /period_start < v_cutoff/);
  assert.match(sql, /LIMIT 100[\s\S]+FOR UPDATE SKIP LOCKED/);
  assert.match(sql, /cleanup_deployment_enforcement_batch\(\)/);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.cleanup_deployment_enforcement/);
  assert.equal((sql.match(/PERFORM private\.cleanup_deployment_enforcement_batch\(\)/g) ?? []).length, 2, 'both enforcement RPCs opportunistically run cleanup');
});

process.stdout.write(`Passed ${passed} tests.\n`);
