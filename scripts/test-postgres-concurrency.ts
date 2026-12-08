import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

const DB_CONTAINER = 'supabase_db_uqabai-agency';
const TEST_DB = 'test_claim_events_disposable';

interface LeadEventRow {
  id: string;
  lead_id: string | null;
  conversation_id: string | null;
  event_type: string;
  status: string;
  attempt_count: number;
  max_attempts: number;
  next_retry_at: string;
  locked_at: string | null;
  locked_by: string | null;
  lease_timeout_at: string | null;
  last_error: string | null;
  idempotency_key: string;
  created_at: string;
  updated_at: string;
}

/**
 * Execute arbitrary SQL in the isolated test database via psql.
 */
function runSql(sql: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', [
      'exec',
      '-i',
      DB_CONTAINER,
      'psql',
      '-U',
      'postgres',
      '-d',
      TEST_DB,
      '-v',
      'ON_ERROR_STOP=1',
      '-t',
      '-A',
    ]);
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d) => { stdout += d.toString(); });
    child.stderr?.on('data', (d) => { stderr += d.toString(); });
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`psql error (code ${code}): ${stderr || stdout}`));
      } else {
        resolve(stdout.trim());
      }
    });
    child.stdin?.write(sql);
    child.stdin?.end();
  });
}

/**
 * Run a SQL query and parse the result as JSON.
 */
async function queryJson<T = unknown>(sql: string): Promise<T> {
  const cleanSql = sql.trim().replace(/;+$/, '');
  const wrapped = `SELECT json_agg(t) FROM (${cleanSql}) t;`;
  const raw = await runSql(wrapped);
  if (!raw || raw === '') return [] as unknown as T;
  return JSON.parse(raw) as T;
}

/**
 * Open a stateful interactive psql session to hold transactions open.
 */
class PsqlSession {
  private child: ReturnType<typeof spawn>;
  private buffer: string = '';

  constructor() {
    this.child = spawn('docker', [
      'exec',
      '-i',
      DB_CONTAINER,
      'psql',
      '-U',
      'postgres',
      '-d',
      TEST_DB,
      '-v',
      'ON_ERROR_STOP=1',
      '-t',
      '-A',
    ]);
  }

  execute(cmd: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const sentinel = `---SENTINEL_${Math.random().toString(36).slice(2)}---`;
      let output = '';

      const onData = (data: Buffer) => {
        const text = data.toString();
        output += text;
        if (output.includes(sentinel)) {
          this.child.stdout?.off('data', onData);
          this.child.stderr?.off('data', onError);
          const parts = output.split(sentinel);
          resolve(parts[0].trim());
        }
      };

      const onError = (_data: Buffer) => {
        // psql outputs notices/errors here
      };

      this.child.stdout?.on('data', onData);
      this.child.stderr?.on('data', onError);

      this.child.stdin?.write(`${cmd}\n\\echo '${sentinel}'\n`);
    });
  }

  async close(): Promise<void> {
    try {
      this.child.stdin?.write('\\q\n');
      this.child.stdin?.end();
    } catch {
      // Ignore
    }
  }
}

/**
 * Clean table between test suites.
 */
async function truncateEvents(): Promise<void> {
  await runSql('TRUNCATE TABLE public.lead_events CASCADE;');
}

async function runAllSuites() {
  console.log('======================================================================');
  console.log('Milestone 9L: Real PostgreSQL Concurrency & Lease-Recovery Test Suite');
  console.log(`Database: ${TEST_DB} on container ${DB_CONTAINER}`);
  console.log('======================================================================\n');

  // Verify connection and PostgreSQL version
  const pgVer = await runSql('SELECT version();');
  console.log(`Target engine: ${pgVer.split('\n')[0]}\n`);

  // ─────────────────────────────────────────────────────────────────────────────
  // Suite 1: Concurrent Worker Claiming & Overlap (Phase 3)
  // ─────────────────────────────────────────────────────────────────────────────
  console.log('── Suite 1: Real Concurrent Worker Claiming (FOR UPDATE SKIP LOCKED) ──');
  await truncateEvents();

  // Insert 10 eligible events due now, plus 2 future events not due yet
  await runSql(`
    INSERT INTO public.lead_events (id, event_type, status, next_retry_at, idempotency_key, created_at)
    SELECT
      gen_random_uuid(),
      'lead.captured',
      'pending',
      NOW() - INTERVAL '1 minute',
      'key-eligible-' || s,
      NOW() - ((20 - s) || ' minutes')::INTERVAL
    FROM generate_series(1, 10) s;

    INSERT INTO public.lead_events (id, event_type, status, next_retry_at, idempotency_key, created_at)
    VALUES
      (gen_random_uuid(), 'lead.captured', 'pending', NOW() + INTERVAL '1 hour', 'key-future-1', NOW()),
      (gen_random_uuid(), 'lead.captured', 'pending', NOW() + INTERVAL '2 hours', 'key-future-2', NOW());
  `);

  // Launch two concurrent worker sessions calling claim_lead_events in parallel
  const [workerARes, workerBRes] = await Promise.all([
    queryJson<LeadEventRow[]>(`SELECT * FROM public.claim_lead_events('worker-A', 5, 60)`),
    queryJson<LeadEventRow[]>(`SELECT * FROM public.claim_lead_events('worker-B', 5, 60)`),
  ]);

  const idsA = new Set(workerARes.map((e) => e.id));
  const idsB = new Set(workerBRes.map((e) => e.id));

  // 1.1: Verify batch sizes
  assert.equal(workerARes.length, 5, 'Worker A should claim exactly 5 events');
  assert.equal(workerBRes.length, 5, 'Worker B should claim exactly 5 events');
  console.log('  ✓  Worker A claimed 5 events, Worker B claimed 5 events');

  // 1.2: Verify disjoint claim sets (no collisions)
  const intersection = [...idsA].filter((id) => idsB.has(id));
  assert.equal(intersection.length, 0, `Overlap detected between workers: ${intersection.join(', ')}`);
  console.log('  ✓  Zero overlapping claims between concurrent workers (disjoint sets verified)');

  // 1.3: Verify lock metadata and status
  for (const e of workerARes) {
    assert.equal(e.status, 'processing');
    assert.equal(e.locked_by, 'worker-A');
    assert.equal(e.attempt_count, 1);
    assert.ok(e.locked_at !== null, 'locked_at must be populated');
    assert.ok(e.lease_timeout_at !== null, 'lease_timeout_at must be populated');
  }
  for (const e of workerBRes) {
    assert.equal(e.status, 'processing');
    assert.equal(e.locked_by, 'worker-B');
    assert.equal(e.attempt_count, 1);
    assert.ok(e.locked_at !== null, 'locked_at must be populated');
    assert.ok(e.lease_timeout_at !== null, 'lease_timeout_at must be populated');
  }
  console.log('  ✓  Status is "processing" and lock metadata correctly assigned to respective workers');

  // 1.4: Verify future events were not claimed
  const unclaimed = await queryJson<LeadEventRow[]>(`
    SELECT * FROM public.lead_events WHERE status = 'pending'
  `);
  assert.equal(unclaimed.length, 2, 'Future events must remain in pending status');
  assert.ok(unclaimed.every((e) => e.idempotency_key.startsWith('key-future-')));
  console.log('  ✓  Future events (next_retry_at > NOW()) were strictly excluded from claiming');

  // ─────────────────────────────────────────────────────────────────────────────
  // Suite 2: Single-Item Contention & Non-Blocking Barrier (Phase 3)
  // ─────────────────────────────────────────────────────────────────────────────
  console.log('\n── Suite 2: Single-Item Contention & Non-Blocking Row Lock Barrier ──');
  await truncateEvents();

  // Insert exactly 1 eligible event
  await runSql(`
    INSERT INTO public.lead_events (id, event_type, status, next_retry_at, idempotency_key)
    VALUES (gen_random_uuid(), 'lead.captured', 'pending', NOW() - INTERVAL '10 seconds', 'single-item-key');
  `);

  // Race two workers for the single item
  const [race1, race2] = await Promise.all([
    queryJson<LeadEventRow[]>(`SELECT * FROM public.claim_lead_events('racer-1', 1, 60)`),
    queryJson<LeadEventRow[]>(`SELECT * FROM public.claim_lead_events('racer-2', 1, 60)`),
  ]);

  const totalClaimed = race1.length + race2.length;
  assert.equal(totalClaimed, 1, 'Exactly one worker must claim the single item');
  const winner = race1.length === 1 ? 'racer-1' : 'racer-2';
  const loser = race1.length === 1 ? 'racer-2' : 'racer-1';
  console.log(`  ✓  Single-item race resolved atomically: ${winner} won, ${loser} received empty batch`);

  // Non-blocking barrier test: Session A holds a transaction lock, Session B calls claim
  await truncateEvents();
  await runSql(`
    INSERT INTO public.lead_events (id, event_type, status, next_retry_at, idempotency_key, created_at)
    VALUES
      (gen_random_uuid(), 'lead.captured', 'pending', NOW() - INTERVAL '10s', 'barrier-1', NOW() - INTERVAL '2m'),
      (gen_random_uuid(), 'lead.captured', 'pending', NOW() - INTERVAL '10s', 'barrier-2', NOW() - INTERVAL '1m');
  `);

  const sessionA = new PsqlSession();
  try {
    // Session A begins transaction and locks barrier-1
    await sessionA.execute('BEGIN;');
    const rawClaimA = await sessionA.execute(`
      SELECT json_agg(t) FROM (SELECT * FROM public.claim_lead_events('session-A', 1, 60)) t;
    `);
    const claimA: LeadEventRow[] = JSON.parse(rawClaimA);
    assert.equal(claimA.length, 1);
    assert.equal(claimA[0].idempotency_key, 'barrier-1');

    // While Session A is still inside the uncommitted transaction, Session B queries
    // Session B must SKIP barrier-1 without blocking and return barrier-2 immediately
    const startMs = Date.now();
    const claimB = await queryJson<LeadEventRow[]>(`
      SELECT * FROM public.claim_lead_events('session-B', 1, 60);
    `);
    const elapsedMs = Date.now() - startMs;

    assert.equal(claimB.length, 1, 'Session B must skip locked row and claim next row');
    assert.equal(claimB[0].idempotency_key, 'barrier-2', 'Session B must claim barrier-2');
    assert.ok(elapsedMs < 3000, `Session B must not block (took ${elapsedMs}ms)`);
    console.log(`  ✓  Non-blocking SKIP LOCKED verified: Session B bypassed locked row in ${elapsedMs}ms without blocking`);

    await sessionA.execute('COMMIT;');
  } finally {
    await sessionA.close();
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Suite 3: Active Lease Protection (Phase 4)
  // ─────────────────────────────────────────────────────────────────────────────
  console.log('\n── Suite 3: Active Lease Protection ──');
  await truncateEvents();

  // Insert event with active unexpired lease (expires in 10 minutes)
  await runSql(`
    INSERT INTO public.lead_events (
      id, event_type, status, attempt_count, max_attempts,
      locked_at, locked_by, lease_timeout_at, next_retry_at, idempotency_key
    )
    VALUES (
      gen_random_uuid(), 'lead.captured', 'processing', 1, 3,
      NOW() - INTERVAL '10 seconds', 'original-worker', NOW() + INTERVAL '10 minutes',
      NOW() - INTERVAL '10 seconds', 'active-lease-key'
    );
  `);

  // Another worker calls claim
  const claimActive = await queryJson<LeadEventRow[]>(`
    SELECT * FROM public.claim_lead_events('intruder-worker', 10, 60);
  `);
  assert.equal(claimActive.length, 0, 'Event with active lease must not be claimed');

  // Verify event state is unchanged
  const [activeCheck] = await queryJson<LeadEventRow[]>(`
    SELECT * FROM public.lead_events WHERE idempotency_key = 'active-lease-key';
  `);
  assert.equal(activeCheck.status, 'processing');
  assert.equal(activeCheck.locked_by, 'original-worker');
  assert.equal(activeCheck.attempt_count, 1);
  console.log('  ✓  Active worker lease strictly protected: cannot be reclaimed while lease is unexpired');

  // ─────────────────────────────────────────────────────────────────────────────
  // Suite 4: Expired Lease Recovery & Attempt Bounding (Phase 4)
  // ─────────────────────────────────────────────────────────────────────────────
  console.log('\n── Suite 4: Expired Lease Recovery & Bounded Attempts ──');
  await truncateEvents();

  // Insert event whose worker lease expired 1 minute ago, attempts 1 of 3
  await runSql(`
    INSERT INTO public.lead_events (
      id, event_type, status, attempt_count, max_attempts,
      locked_at, locked_by, lease_timeout_at, next_retry_at, idempotency_key
    )
    VALUES (
      gen_random_uuid(), 'lead.captured', 'processing', 1, 3,
      NOW() - INTERVAL '2 minutes', 'dead-worker', NOW() - INTERVAL '1 minute',
      NOW() - INTERVAL '2 minutes', 'expired-lease-key'
    );
  `);

  // Worker recovers the abandoned lease
  const recoveryClaim = await queryJson<LeadEventRow[]>(`
    SELECT * FROM public.claim_lead_events('recovery-worker', 5, 60);
  `);
  assert.equal(recoveryClaim.length, 1, 'Abandoned lease must be recovered');
  const recovered = recoveryClaim[0];
  assert.equal(recovered.status, 'processing');
  assert.equal(recovered.locked_by, 'recovery-worker', 'Stale locked_by must be replaced by new worker');
  assert.equal(recovered.attempt_count, 2, 'attempt_count must be incremented from 1 to 2');
  assert.ok(new Date(recovered.lease_timeout_at!).getTime() > Date.now(), 'lease_timeout_at must be extended to future');
  console.log('  ✓  Abandoned lease recovered: lock metadata replaced, attempt_count incremented (1 -> 2)');

  // Immediate subsequent claim cannot double-claim the recovered event
  const doubleClaim = await queryJson<LeadEventRow[]>(`
    SELECT * FROM public.claim_lead_events('second-worker', 5, 60);
  `);
  assert.equal(doubleClaim.length, 0, 'Recovered event cannot be claimed again while lease is fresh');
  console.log('  ✓  Recovered event protected against double-claiming');

  // ─────────────────────────────────────────────────────────────────────────────
  // Suite 5: Dead-Letter Reaper for Exhausted Attempts (Phase 4)
  // ─────────────────────────────────────────────────────────────────────────────
  console.log('\n── Suite 5: Dead-Letter Reaper for Exhausted Attempts ──');
  await truncateEvents();

  // Insert event with expired lease where attempt_count has reached max_attempts (3 of 3)
  await runSql(`
    INSERT INTO public.lead_events (
      id, event_type, status, attempt_count, max_attempts,
      locked_at, locked_by, lease_timeout_at, next_retry_at, idempotency_key
    )
    VALUES (
      gen_random_uuid(), 'lead.captured', 'processing', 3, 3,
      NOW() - INTERVAL '5 minutes', 'exhausted-worker', NOW() - INTERVAL '1 minute',
      NOW() - INTERVAL '5 minutes', 'exhausted-event-key'
    );
  `);

  // Calling claim_lead_events triggers the dead-letter reaper in Phase 3
  const deadLetterClaim = await queryJson<LeadEventRow[]>(`
    SELECT * FROM public.claim_lead_events('reaper-trigger', 5, 60);
  `);
  assert.equal(deadLetterClaim.length, 0, 'Exhausted event must NOT be returned for claiming');

  // Inspect database row
  const [deadRow] = await queryJson<LeadEventRow[]>(`
    SELECT * FROM public.lead_events WHERE idempotency_key = 'exhausted-event-key';
  `);
  assert.equal(deadRow.status, 'dead_letter', 'Status must transition to dead_letter');
  assert.equal(deadRow.attempt_count, 3, 'attempt_count must remain at max');
  assert.equal(deadRow.locked_by, null, 'locked_by must be cleared to NULL');
  assert.equal(deadRow.locked_at, null, 'locked_at must be cleared to NULL');
  assert.equal(deadRow.lease_timeout_at, null, 'lease_timeout_at must be cleared to NULL');
  assert.ok(
    deadRow.last_error?.includes('Processing lease expired after reaching maximum attempts'),
    `last_error must record expiration reason (got: ${deadRow.last_error})`
  );
  console.log('  ✓  Exhausted event successfully transitioned to dead_letter with lock metadata cleared');

  // ─────────────────────────────────────────────────────────────────────────────
  // Suite 6: Concurrent Recovery of Multiple Expired Leases (Phase 4)
  // ─────────────────────────────────────────────────────────────────────────────
  console.log('\n── Suite 6: Concurrent Recovery of Multiple Expired Leases ──');
  await truncateEvents();

  // Insert 6 abandoned events with expired leases
  await runSql(`
    INSERT INTO public.lead_events (
      id, event_type, status, attempt_count, max_attempts,
      locked_at, locked_by, lease_timeout_at, next_retry_at, idempotency_key, created_at
    )
    SELECT
      gen_random_uuid(),
      'lead.captured',
      'processing',
      1,
      4,
      NOW() - INTERVAL '10 minutes',
      'stale-worker-' || s,
      NOW() - INTERVAL '5 minutes',
      NOW() - INTERVAL '10 minutes',
      'concurrent-expired-' || s,
      NOW() - ((20 - s) || ' minutes')::INTERVAL
    FROM generate_series(1, 6) s;
  `);

  // Two workers concurrently recover the expired batch
  const [recoverA, recoverB] = await Promise.all([
    queryJson<LeadEventRow[]>(`SELECT * FROM public.claim_lead_events('recovery-worker-A', 3, 60)`),
    queryJson<LeadEventRow[]>(`SELECT * FROM public.claim_lead_events('recovery-worker-B', 3, 60)`),
  ]);

  const recIdsA = new Set(recoverA.map((e) => e.id));
  const recIdsB = new Set(recoverB.map((e) => e.id));

  assert.equal(recoverA.length, 3, 'Worker A should recover 3 events');
  assert.equal(recoverB.length, 3, 'Worker B should recover 3 events');
  const recOverlap = [...recIdsA].filter((id) => recIdsB.has(id));
  assert.equal(recOverlap.length, 0, 'Zero overlap in concurrent lease recovery');

  for (const e of recoverA) {
    assert.equal(e.locked_by, 'recovery-worker-A');
    assert.equal(e.attempt_count, 2);
  }
  for (const e of recoverB) {
    assert.equal(e.locked_by, 'recovery-worker-B');
    assert.equal(e.attempt_count, 2);
  }
  console.log('  ✓  Concurrent lease recovery cleanly partitioned 6 expired events (3 to Worker A, 3 to Worker B)');

  // ─────────────────────────────────────────────────────────────────────────────
  // Suite 7: Database Role Permissions & Security Verification (Phase 5)
  // ─────────────────────────────────────────────────────────────────────────────
  console.log('\n── Suite 7: Security Verification & Privilege Boundaries ──');

  // 7.1: Function metadata & ownership
  const [meta] = await queryJson<Array<{
    proname: string;
    owner: string;
    prosecdef: boolean;
    proconfig: string[] | null;
  }>>(`
    SELECT
      p.proname,
      r.rolname as owner,
      p.prosecdef,
      p.proconfig
    FROM pg_proc p
    JOIN pg_roles r ON r.oid = p.proowner
    WHERE p.oid = 'public.claim_lead_events(text,int4,int4)'::regprocedure;
  `);
  assert.equal(meta.owner, 'lead_contact_executor', 'Function must be owned by lead_contact_executor');
  assert.equal(meta.prosecdef, true, 'Function must be SECURITY DEFINER');
  assert.deepEqual(meta.proconfig, ['search_path=pg_catalog, public'], 'search_path must be pinned');
  console.log('  ✓  Function ownership is lead_contact_executor, SECURITY DEFINER = true, search_path pinned');

  // 7.2: Execution privilege for service_role
  const svcPriv = await runSql(`
    SELECT has_function_privilege('service_role', 'public.claim_lead_events(text,int4,int4)', 'EXECUTE');
  `);
  assert.equal(svcPriv, 't', 'service_role must hold EXECUTE privilege');
  console.log('  ✓  service_role holds EXECUTE privilege on claim_lead_events');

  // 7.3: Execution privilege denied to anon, authenticated, public
  const anonPriv = await runSql(`
    SELECT has_function_privilege('anon', 'public.claim_lead_events(text,int4,int4)', 'EXECUTE');
  `);
  const authPriv = await runSql(`
    SELECT has_function_privilege('authenticated', 'public.claim_lead_events(text,int4,int4)', 'EXECUTE');
  `);
  const publicPriv = await runSql(`
    SELECT has_function_privilege('public', 'public.claim_lead_events(text,int4,int4)', 'EXECUTE');
  `);
  assert.equal(anonPriv, 'f', 'anon must NOT hold EXECUTE privilege');
  assert.equal(authPriv, 'f', 'authenticated must NOT hold EXECUTE privilege');
  assert.equal(publicPriv, 'f', 'PUBLIC must NOT hold EXECUTE privilege');
  console.log('  ✓  EXECUTE strictly revoked from anon, authenticated, and PUBLIC');

  // 7.4: Runtime role denial test
  let anonBlocked = false;
  try {
    await runSql(`
      SET ROLE anon;
      SELECT * FROM public.claim_lead_events('anon-worker', 1, 60);
    `);
  } catch (error: unknown) {
    anonBlocked = error instanceof Error && error.message.includes('permission denied');
  }
  assert.ok(anonBlocked, 'Runtime call as role anon must fail with permission denied');
  console.log('  ✓  Runtime permission check enforced: role "anon" blocked with SQLSTATE 42501');

  let authBlocked = false;
  try {
    await runSql(`
      SET ROLE authenticated;
      SELECT * FROM public.claim_lead_events('auth-worker', 1, 60);
    `);
  } catch (error: unknown) {
    authBlocked = error instanceof Error && error.message.includes('permission denied');
  }
  assert.ok(authBlocked, 'Runtime call as role authenticated must fail with permission denied');
  console.log('  ✓  Runtime permission check enforced: role "authenticated" blocked with SQLSTATE 42501');

  // 7.5: Table-level boundary: verify lead_contact_executor cannot update unrelated tables
  const propPriv = await runSql(`
    SELECT has_table_privilege('lead_contact_executor', 'public.properties', 'UPDATE');
  `);
  const agencyPriv = await runSql(`
    SELECT has_table_privilege('lead_contact_executor', 'public.agency_settings', 'UPDATE');
  `);
  assert.equal(propPriv, 'f', 'lead_contact_executor must not have UPDATE on properties');
  assert.equal(agencyPriv, 'f', 'lead_contact_executor must not have UPDATE on agency_settings');
  console.log('  ✓  Least-privilege isolation verified: lead_contact_executor cannot mutate properties or agency_settings');

  console.log('\n======================================================================');
  console.log('ALL 7 POSTGRESQL CONCURRENCY & LEASE-RECOVERY SUITES PASSED');
  console.log('======================================================================');
}

runAllSuites()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error('\n❌ Test suite failed:', err);
    process.exit(1);
  });
