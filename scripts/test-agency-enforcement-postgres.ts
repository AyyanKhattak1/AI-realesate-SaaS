/** PostgreSQL integration test. The migration must first be applied to a fresh,
 * isolated local PostgreSQL database. Never run against a hosted database. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

interface PgQueryResult<Row extends Record<string, unknown> = Record<string, unknown>> { rows: Row[] }
interface PgQueryable {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(text: string, values?: readonly unknown[]): Promise<PgQueryResult<Row>>;
}
interface PgClient extends PgQueryable { release(): void }
interface PgPool extends PgQueryable {
  connect(): Promise<PgClient>;
  end(): Promise<void>;
}
interface PgModule { Pool: new (options: { connectionString: string; max: number; ssl: false }) => PgPool }
const pg = createRequire(import.meta.url)('pg') as PgModule;

const databaseUrl = process.env.AGENCY_ENFORCEMENT_TEST_DATABASE_URL;
if (!databaseUrl) {
  process.stdout.write('SKIP: AGENCY_ENFORCEMENT_TEST_DATABASE_URL is not set.\n');
  process.exit(0);
}
const parsed = new URL(databaseUrl);
if (!['localhost', '127.0.0.1', '::1'].includes(parsed.hostname)) {
  throw new Error('Refusing PostgreSQL enforcement test unless the database host is loopback.');
}

const pool = new pg.Pool({ connectionString: databaseUrl, max: 8, ssl: false });
const periodStart = await pool.query<{ period_start: string }>(
  "SELECT date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date::text AS period_start",
);
const period = periodStart.rows[0]?.period_start;
assert(period, 'current UTC quota period should resolve');
const keys = Array.from({ length: 6 }, () => randomUUID());
const fingerprints = keys.map((_, index) => index.toString(16).padStart(64, '0'));
const hashes = Array.from({ length: 2 }, () => randomUUID().replaceAll('-', '').padEnd(64, '0').slice(0, 64));
const saturatedHash = randomUUID().replaceAll('-', '').padEnd(64, '0').slice(0, 64);
const retentionKeys = Array.from({ length: 105 }, () => randomUUID());
const retentionFingerprints = retentionKeys.map((_, index) => (index + 10).toString(16).padStart(64, '0'));
const retentionRateHashes = Array.from({ length: 105 }, () => randomUUID().replaceAll('-', '').padEnd(64, '0').slice(0, 64));
const boundaryKey = randomUUID();
let schemaPresent = false;
let usageExisted = false;
let testDatabaseWasEmpty = false;
let retentionPeriodsForCleanup: string[] = [];

try {
  const functions = await pool.query<{ present: boolean }>(
    "SELECT to_regprocedure('public.consume_deployment_rate_limit(text,text,integer,integer)') IS NOT NULL AND to_regprocedure('public.reserve_deployment_message(date,uuid,text,bigint,boolean)') IS NOT NULL AS present",
  );
  assert.equal(functions.rows[0]?.present, true, 'the existing migration must already be applied to this local test database');
  schemaPresent = true;

  const privileges = await pool.query<{
    public_execute: boolean; anon_execute: boolean; authenticated_execute: boolean; service_execute: boolean;
    anon_table_select: boolean; service_table_select: boolean; anon_private_usage: boolean;
  }>(
    `SELECT NOT EXISTS (
              SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) AS acl
               WHERE acl.grantee = 0 AND acl.privilege_type = 'EXECUTE'
            ) AS public_execute,
            has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_execute,
            has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated_execute,
            has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_execute,
            has_table_privilege('anon', 'private.deployment_monthly_usage', 'SELECT') AS anon_table_select,
            has_table_privilege('service_role', 'private.deployment_monthly_usage', 'SELECT') AS service_table_select,
            has_schema_privilege('anon', 'private', 'USAGE') AS anon_private_usage
       FROM pg_proc AS p
      WHERE p.oid = 'public.reserve_deployment_message(date,uuid,text,bigint,boolean)'::regprocedure`,
  );
  assert.deepEqual(privileges.rows[0], {
    public_execute: true, anon_execute: false, authenticated_execute: false, service_execute: true,
    anon_table_select: false, service_table_select: false, anon_private_usage: false,
  });
  const ratePrivileges = await pool.query<{ public_execute: boolean; anon_execute: boolean; authenticated_execute: boolean; service_execute: boolean }>(
    `SELECT NOT EXISTS (
              SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) AS acl
               WHERE acl.grantee = 0 AND acl.privilege_type = 'EXECUTE'
            ) AS public_execute,
            has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_execute,
            has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated_execute,
            has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_execute
       FROM pg_proc AS p
      WHERE p.oid = 'public.consume_deployment_rate_limit(text,text,integer,integer)'::regprocedure`,
  );
  assert.deepEqual(ratePrivileges.rows[0], { public_execute: true, anon_execute: false, authenticated_execute: false, service_execute: true });
  const cleanupPrivileges = await pool.query<{ public_execute: boolean; anon_execute: boolean; authenticated_execute: boolean; service_execute: boolean }>(
    `SELECT NOT EXISTS (
              SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) AS acl
               WHERE acl.grantee = 0 AND acl.privilege_type = 'EXECUTE'
            ) AS public_execute,
            has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_execute,
            has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated_execute,
            has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_execute
       FROM pg_proc AS p WHERE p.oid = 'public.cleanup_deployment_enforcement()'::regprocedure`,
  );
  assert.deepEqual(cleanupPrivileges.rows[0], { public_execute: true, anon_execute: false, authenticated_execute: false, service_execute: true });
  const initialRows = await pool.query<{ empty: boolean }>(
    `SELECT (NOT EXISTS (SELECT 1 FROM private.deployment_rate_counters) AND
             NOT EXISTS (SELECT 1 FROM private.deployment_monthly_usage) AND
             NOT EXISTS (SELECT 1 FROM private.deployment_message_reservations)) AS empty`,
  );
  assert.equal(initialRows.rows[0]?.empty, true, 'integration requires an isolated empty local database');
  testDatabaseWasEmpty = true;
  const anonymous = await pool.connect();
  try {
    await anonymous.query('BEGIN');
    await anonymous.query('SET LOCAL ROLE anon');
    await assert.rejects(anonymous.query('SELECT * FROM private.deployment_monthly_usage'));
    await anonymous.query('ROLLBACK');
    await anonymous.query('BEGIN');
    await anonymous.query('SET LOCAL ROLE anon');
    await assert.rejects(anonymous.query("SELECT * FROM public.consume_deployment_rate_limit('ip', $1, 1, 60)", [hashes[0]]));
  } finally {
    await anonymous.query('ROLLBACK').catch(() => undefined);
    anonymous.release();
  }
  const serviceRole = await pool.connect();
  try {
    await serviceRole.query('BEGIN');
    await serviceRole.query('SET LOCAL ROLE service_role');
    await assert.rejects(serviceRole.query('SELECT * FROM private.deployment_monthly_usage'));
  } finally {
    await serviceRole.query('ROLLBACK').catch(() => undefined);
    serviceRole.release();
  }

  const rateHash = hashes[0]!;
  const rateFirst = await pool.query<{ allowed: boolean; current_count: string; reset_at: Date }>('SELECT * FROM public.consume_deployment_rate_limit($1,$2,$3,$4)', ['ip', rateHash, 1, 60]);
  const rateSecond = await pool.query<{ allowed: boolean; current_count: string; reset_at: Date }>('SELECT * FROM public.consume_deployment_rate_limit($1,$2,$3,$4)', ['ip', rateHash, 1, 60]);
  assert.equal(rateFirst.rows[0]?.allowed, true);
  assert.equal(rateSecond.rows[0]?.allowed, false);
  assert.equal(Number(rateSecond.rows[0]?.current_count), 2);
  assert.equal(
    new Date(rateFirst.rows[0]?.reset_at).toISOString(),
    new Date(rateSecond.rows[0]?.reset_at).toISOString(),
    'reset_at remains stable within one fixed window',
  );
  assert.equal(new Date(rateSecond.rows[0]?.reset_at).getTime() % 60_000, 0, '60-second reset aligns to a UTC epoch boundary');

  const saturationWindow = await pool.query<{ window_start: Date; reset_at: Date }>(
    `SELECT to_timestamp(floor(extract(epoch FROM clock_timestamp()) / 86400) * 86400) AS window_start,
            to_timestamp(floor(extract(epoch FROM clock_timestamp()) / 86400) * 86400) + interval '86400 seconds' AS reset_at`,
  );
  await pool.query(
    `INSERT INTO private.deployment_rate_counters(scope,bucket_hash,window_start,current_count,expires_at)
     VALUES ('ip',$1,$2,1000000,$3)`,
    [saturatedHash, saturationWindow.rows[0]?.window_start, saturationWindow.rows[0]?.reset_at],
  );
  const saturatedFirst = await pool.query<{ allowed: boolean; current_count: string; reset_at: Date }>(
    'SELECT * FROM public.consume_deployment_rate_limit($1,$2,$3,$4)', ['ip', saturatedHash, 1000000, 86400],
  );
  const saturatedAgain = await pool.query<{ allowed: boolean; current_count: string }>(
    'SELECT * FROM public.consume_deployment_rate_limit($1,$2,$3,$4)', ['ip', saturatedHash, 1000000, 86400],
  );
  assert.equal(saturatedFirst.rows[0]?.allowed, false);
  assert.equal(Number(saturatedFirst.rows[0]?.current_count), 1000001);
  assert.equal(new Date(saturatedFirst.rows[0]?.reset_at).toISOString(), new Date(saturationWindow.rows[0]?.reset_at).toISOString());
  assert.equal(saturatedAgain.rows[0]?.allowed, false);
  assert.equal(Number(saturatedAgain.rows[0]?.current_count), 1000001, 'counter saturation prevents bigint growth and stays over limit');
  const independentScope = await pool.query('SELECT * FROM public.consume_deployment_rate_limit($1,$2,$3,$4)', ['session', rateHash, 1, 60]);
  assert.equal(independentScope.rows[0]?.allowed, true, 'scope is part of the counter key');
  const rollingHash = hashes[1]!;
  const oldWindowClient = await pool.connect();
  const newWindowClient = await pool.connect();
  try {
    await oldWindowClient.query('BEGIN');
    const oldWindow = await oldWindowClient.query('SELECT * FROM public.consume_deployment_rate_limit($1,$2,$3,$4)', ['tenant', rollingHash, 1, 1]);
    assert.equal(oldWindow.rows[0]?.allowed, true);
    await pool.query('SELECT pg_sleep(1.1)');
    await newWindowClient.query("SET statement_timeout = '3s'");
    const newWindow = await newWindowClient.query('SELECT * FROM public.consume_deployment_rate_limit($1,$2,$3,$4)', ['tenant', rollingHash, 1, 1]);
    assert.equal(newWindow.rows[0]?.allowed, true, 'new window uses a distinct counter key');
    await newWindowClient.query('COMMIT');
    await oldWindowClient.query('COMMIT');
    const rows = await pool.query<{ window_count: string }>(
      'SELECT count(*)::text AS window_count FROM private.deployment_rate_counters WHERE scope = $1 AND bucket_hash = $2', ['tenant', rollingHash],
    );
    assert.equal(Number(rows.rows[0]?.window_count), 2, 'a delayed old-window transaction does not overwrite the new-window counter');
  } finally {
    await oldWindowClient.query('ROLLBACK').catch(() => undefined);
    await newWindowClient.query('ROLLBACK').catch(() => undefined);
    oldWindowClient.release();
    newWindowClient.release();
  }

  const before = await pool.query<{ used_count: string }>(
    'SELECT used_count::text FROM private.deployment_monthly_usage WHERE period_start = $1::date', [period],
  );
  usageExisted = before.rows.length > 0;
  const initialUsed = Number(before.rows[0]?.used_count ?? 0);
  const limit = initialUsed + 2;
  const results = await Promise.all(keys.map((key, index) =>
    pool.query('SELECT * FROM public.reserve_deployment_message($1::date,$2::uuid,$3::text,$4::bigint,$5::boolean)',
      [period, key, fingerprints[index], limit, true])));
  const outcomes = results.map((result) => result.rows[0]?.outcome);
  const reservedCount = outcomes.filter((value) => value === 'reserved').length;
  assert.equal(reservedCount, 2);
  assert.equal(outcomes.filter((value) => value === 'exhausted').length, 4);

  const retry = await pool.query('SELECT * FROM public.reserve_deployment_message($1::date,$2::uuid,$3::text,$4::bigint,$5::boolean)',
    [period, keys[0], fingerprints[0], limit, true]);
  assert.equal(retry.rows[0]?.outcome, 'replayed');
  const priorPeriodRetry = await pool.query('SELECT * FROM public.reserve_deployment_message(($1::date - interval \'1 month\')::date,$2::uuid,$3::text,$4::bigint,$5::boolean)',
    [period, keys[0], fingerprints[0], limit, true]);
  assert.equal(priorPeriodRetry.rows[0]?.outcome, 'replayed', 'existing idempotency keys replay across UTC month rollover');
  const conflict = await pool.query('SELECT * FROM public.reserve_deployment_message($1::date,$2::uuid,$3::text,$4::bigint,$5::boolean)',
    [period, keys[0], 'f'.repeat(64), limit, true]);
  assert.equal(conflict.rows[0]?.outcome, 'conflict');
  const inactive = await pool.query('SELECT * FROM public.reserve_deployment_message($1::date,$2::uuid,$3::text,$4::bigint,$5::boolean)',
    [period, randomUUID(), 'e'.repeat(64), limit, false]);
  assert.equal(inactive.rows[0]?.outcome, 'inactive_agency');
  const invalid = await pool.query('SELECT * FROM public.reserve_deployment_message($1::date,$2::uuid,$3::text,$4::bigint,$5::boolean)',
    [period, randomUUID(), 'e'.repeat(64), -1, true]);
  assert.equal(invalid.rows[0]?.outcome, 'invalid_request');

  const retentionPeriods = await pool.query<{ old_period: string; cutoff_period: string }>(
    `SELECT (date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date - interval '14 months')::date::text AS old_period,
            (date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date - interval '13 months')::date::text AS cutoff_period`,
  );
  const oldPeriod = retentionPeriods.rows[0]?.old_period;
  const cutoffPeriod = retentionPeriods.rows[0]?.cutoff_period;
  assert(oldPeriod && cutoffPeriod);
  retentionPeriodsForCleanup = [oldPeriod, cutoffPeriod];
  await pool.query(
    `INSERT INTO private.deployment_rate_counters(scope,bucket_hash,window_start,current_count,expires_at)
     SELECT 'ip', bucket, clock_timestamp() - interval '2 days', 1, clock_timestamp() - interval '1 day'
       FROM unnest($1::text[]) AS bucket`, [retentionRateHashes],
  );
  await pool.query(
    'INSERT INTO private.deployment_monthly_usage(period_start,used_count) VALUES ($1::date,0),($2::date,0)', [oldPeriod, cutoffPeriod],
  );
  await pool.query(
    `INSERT INTO private.deployment_message_reservations(idempotency_key,request_fingerprint,period_start,reservation_outcome,used_count)
     SELECT reservation_key, fingerprint, $3::date, 'exhausted', NULL
       FROM unnest($1::uuid[],$2::text[]) AS rows(reservation_key,fingerprint)`,
    [retentionKeys, retentionFingerprints, oldPeriod],
  );
  await pool.query(
    `INSERT INTO private.deployment_message_reservations(idempotency_key,request_fingerprint,period_start,reservation_outcome,used_count)
     VALUES ($1::uuid,$2::text,$3::date,'exhausted',NULL)`,
    [boundaryKey, 'b'.repeat(64), cutoffPeriod],
  );
  const firstCleanup = await pool.query<{ rate_counters_deleted: number; reservations_deleted: number; usage_periods_deleted: number }>(
    'SELECT * FROM public.cleanup_deployment_enforcement()',
  );
  assert.equal(firstCleanup.rows[0]?.rate_counters_deleted, 100);
  assert.equal(firstCleanup.rows[0]?.reservations_deleted, 100);
  assert.equal(firstCleanup.rows[0]?.usage_periods_deleted, 0);
  const remainingStale = await pool.query<{ reservations: string; rates: string }>(
    `SELECT (SELECT count(*)::text FROM private.deployment_message_reservations WHERE period_start = $1::date) AS reservations,
            (SELECT count(*)::text FROM private.deployment_rate_counters WHERE bucket_hash = ANY($2::text[])) AS rates`,
    [oldPeriod, retentionRateHashes],
  );
  assert.equal(Number(remainingStale.rows[0]?.reservations), 5);
  assert.equal(Number(remainingStale.rows[0]?.rates), 5);
  const secondCleanup = await pool.query<{ rate_counters_deleted: number; reservations_deleted: number; usage_periods_deleted: number }>(
    'SELECT * FROM public.cleanup_deployment_enforcement()',
  );
  assert.equal(secondCleanup.rows[0]?.rate_counters_deleted, 5);
  assert.equal(secondCleanup.rows[0]?.reservations_deleted, 5);
  assert.equal(secondCleanup.rows[0]?.usage_periods_deleted, 1);
  const retainedBoundary = await pool.query<{ reservation_count: string; usage_count: string }>(
    `SELECT (SELECT count(*)::text FROM private.deployment_message_reservations WHERE idempotency_key = $1::uuid) AS reservation_count,
            (SELECT count(*)::text FROM private.deployment_monthly_usage WHERE period_start = $2::date) AS usage_count`,
    [boundaryKey, cutoffPeriod],
  );
  assert.equal(Number(retainedBoundary.rows[0]?.reservation_count), 1, 'the exact 13-month cutoff is retained');
  assert.equal(Number(retainedBoundary.rows[0]?.usage_count), 1, 'usage period at cutoff remains while idempotency is retained');

  process.stdout.write('PASS: local PostgreSQL stale-window race, concurrent quota limit, replay/conflict, permissions, and bounded retention.\n');
} finally {
  // This script is limited to loopback, and deletes only its generated hash/UUID rows.
  if (schemaPresent) {
    const ownReservedRows = await pool.query<{ reserved_count: string }>(
      'SELECT count(*)::text AS reserved_count FROM private.deployment_message_reservations WHERE idempotency_key = ANY($1::uuid[]) AND reservation_outcome = $2',
      [keys, 'reserved'],
    );
    const ownReservedCount = Number(ownReservedRows.rows[0]?.reserved_count ?? 0);
    if (ownReservedCount > 0) {
      await pool.query('UPDATE private.deployment_monthly_usage SET used_count = GREATEST(0, used_count - $2) WHERE period_start = $1::date', [period, ownReservedCount]);
    }
    await pool.query('DELETE FROM private.deployment_rate_counters WHERE bucket_hash = ANY($1::text[])', [[...hashes, saturatedHash]]);
    await pool.query('DELETE FROM private.deployment_rate_counters WHERE bucket_hash = ANY($1::text[])', [retentionRateHashes]);
    await pool.query('DELETE FROM private.deployment_message_reservations WHERE idempotency_key = ANY($1::uuid[])', [keys]);
    await pool.query('DELETE FROM private.deployment_message_reservations WHERE idempotency_key = ANY($1::uuid[])', [[...retentionKeys, boundaryKey]]);
    if (testDatabaseWasEmpty) {
      if (!usageExisted) {
        await pool.query('DELETE FROM private.deployment_monthly_usage WHERE period_start = $1::date AND used_count = 0', [period]);
      }
      if (retentionPeriodsForCleanup.length > 0) {
        await pool.query('DELETE FROM private.deployment_monthly_usage WHERE period_start = ANY($1::date[])', [retentionPeriodsForCleanup]);
      }
    }
  }
  await pool.end();
}
