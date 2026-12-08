import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { TenantLeadEmailDispatcher } from '../src/modules/tenant/tenant-lead-email-dispatcher.ts';
import { notificationEmailSchema } from '../src/lib/validation/notification-email.ts';
import type { INotificationIntegration, NotificationMessagePayload, NotificationDeliveryResult } from '../src/types/providers.ts';
import type { ITenantDatabaseClient, TenantContext } from '../src/types/tenant.ts';

const agencyId = '11111111-1111-4111-8111-111111111111';
const otherAgencyId = '22222222-2222-4222-8222-222222222222';
const eventId = '33333333-3333-4333-8333-333333333333';
const event = {
  id: eventId, event_type: 'lead.email_notification_requested', status: 'processing',
  attempt_count: 1, max_attempts: 5, locked_by: 'email-lease-uuid',
  payload: { recipient: 'agency@example.test', sender: 'notices@example.test', subject: 'New enquiry', text: 'Phone: +1 555', render_version: 1 },
};
const emailCases = JSON.parse(await readFile(new URL('./fixtures/notification-email-validation-cases.json', import.meta.url), 'utf8')) as {
  valid: string[];
  invalid: string[];
};
const context = (id = agencyId) => ({ agency: { id, status: 'active' } }) as TenantContext;
let passed = 0;
const failures: string[] = [];
async function test(name: string, run: () => void | Promise<void>) {
  try { await run(); passed++; console.log(`PASS ${name}`); }
  catch (error) { failures.push(name); console.error(`FAIL ${name}: ${error instanceof Error ? error.message : 'unknown'}`); }
}
function setup(result: NotificationDeliveryResult, final = true, dbAgencyId = agencyId, claimEvents = [event]) {
  const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const sends: NotificationMessagePayload[] = [];
  const client = {
    agencyId: dbAgencyId,
    async rpc(name: string, args: Record<string, unknown>) {
      rpcCalls.push({ name, args });
      return name === 'claim_lead_email_events'
        ? { data: claimEvents, error: null }
        : { data: final, error: null };
    },
    from() { throw new Error('Unexpected table access'); },
  } as unknown as ITenantDatabaseClient;
  const notifications: INotificationIntegration = {
    channel: 'email',
    async sendNotification(payload) { sends.push(payload); return result; },
  };
  return { dispatcher: new TenantLeadEmailDispatcher({ client, notifications }), rpcCalls, sends };
}

await test('sends immutable snapshot with stable event-derived idempotency key', async () => {
  const s = setup({ status: 'sent', messageId: 'resend-id' });
  const result = await s.dispatcher.dispatch(context());
  assert.deepEqual(result, { claimed: 1, accepted: 1, retried: 0, deadLettered: 0, stale: 0 });
  assert.deepEqual(s.sends[0], {
    channel: 'email', sender: 'notices@example.test', recipient: 'agency@example.test',
    subject: 'New enquiry', content: 'Phone: +1 555', idempotencyKey: `lead-email/${eventId}`,
  });
  assert.deepEqual(s.rpcCalls.map((x) => x.name), ['claim_lead_email_events', 'finish_lead_email_event']);
  assert.equal(s.rpcCalls[1]?.args.p_lease_owner, event.locked_by);
});

await test('maps retryable and permanent provider failures to separate lifecycle outcomes', async () => {
  const retry = setup({ status: 'failed', error: { code: 'PROVIDER_TIMEOUT', message: 'timeout', retryable: true } });
  assert.equal((await retry.dispatcher.dispatch(context())).retried, 1);
  assert.equal(retry.rpcCalls[1]?.args.p_outcome, 'retryable_failure');
  const permanent = setup({ status: 'failed', error: { code: 'PROVIDER_REJECTED', message: 'rejected', retryable: false } });
  assert.equal((await permanent.dispatcher.dispatch(context())).deadLettered, 1);
  assert.equal(permanent.rpcCalls[1]?.args.p_outcome, 'permanent_failure');
});

await test('treats zero-row finalization as a stale lease', async () => {
  const s = setup({ status: 'sent', messageId: 'resend-id' }, false);
  const result = await s.dispatcher.dispatch(context());
  assert.equal(result.accepted, 0);
  assert.equal(result.stale, 1);
});

await test('invalid recipient snapshots are terminally finalized without sending or exposing recipient PII', async () => {
  for (const recipient of emailCases.invalid) {
    const badEvent = { ...event, payload: { ...event.payload, recipient } };
    const s = setup({ status: 'sent', messageId: 'unused' }, true, agencyId, [badEvent]);
    let logged = '';
    const originalWarn = console.warn;
    const originalError = console.error;
    console.warn = (...args: unknown[]) => { logged += args.join(' '); };
    console.error = (...args: unknown[]) => { logged += args.join(' '); };
    try {
      const result = await s.dispatcher.dispatch(context());
      assert.deepEqual(result, { claimed: 1, accepted: 0, retried: 0, deadLettered: 1, stale: 0 });
      assert.equal(s.sends.length, 0);
      assert.deepEqual(s.rpcCalls[1]?.args, {
        p_event_id: eventId, p_lease_owner: event.locked_by,
        p_outcome: 'permanent_failure', p_error_code: 'RECIPIENT_INVALID',
      });
      assert.equal(JSON.stringify(result).includes(recipient), false);
      assert.equal(JSON.stringify(s.rpcCalls[1]?.args).includes(recipient), false);
      assert.equal(logged.includes(recipient), false);
    } finally {
      console.warn = originalWarn;
      console.error = originalError;
    }
  }
});

await test('shared valid and invalid cases match the runtime recipient validator and PostgreSQL test matrix', async () => {
  assert.equal(z.string().email().safeParse('a@b.c').success, false);
  assert.equal(z.string().email().safeParse('a@-bad.example').success, false);
  assert.equal(z.string().email().safeParse('a@bad-.example').success, true);
  for (const address of emailCases.valid) assert.equal(notificationEmailSchema.safeParse(address).success, true, `expected valid: ${address}`);
  for (const address of emailCases.invalid) assert.equal(notificationEmailSchema.safeParse(address).success, false, `expected invalid: ${address}`);

  const postgresTest = await readFile(new URL('../supabase/tests/tenant_lead_email_recipient_validation.sql', import.meta.url), 'utf8');
  const migration = await readFile(new URL('../supabase/migrations/20261128000000_tenant_lead_email_outbox.sql', import.meta.url), 'utf8');
  const sqlPattern = migration.split('$re$')[1];
  assert.ok(sqlPattern, 'SQL validation helper pattern is present');
  const sqlPatternApproximation = new RegExp(sqlPattern);
  for (const address of [...emailCases.valid, ...emailCases.invalid]) {
    const sqlLiteral = address.replaceAll("'", "''");
    assert.ok(postgresTest.includes(`'${sqlLiteral}'`), `PostgreSQL integration case missing: ${address}`);
    const expectedValid = emailCases.valid.includes(address);
    assert.equal(notificationEmailSchema.safeParse(address).success, expectedValid, `runtime mismatch: ${address}`);
    // JavaScript approximates the PostgreSQL ARE expression; the SQL integration test
    // above evaluates the actual function later on a disposable PostgreSQL database.
    assert.equal(sqlPatternApproximation.test(address) && address.length <= 320, expectedValid, `SQL pattern approximation mismatch: ${address}`);
  }
  const oversizedAddress = `${'a'.repeat(310)}@example.test`;
  assert.equal(notificationEmailSchema.safeParse(oversizedAddress).success, false);
  assert.equal(sqlPatternApproximation.test(oversizedAddress) && oversizedAddress.length <= 320, false);
  assert.match(postgresTest, /repeat\('a', 310\) \|\| '@example\.test'/);
  assert.match(postgresTest, /public\.is_valid_notification_email\(v_case\.email\)/);
});

await test('a stale lease cannot finalize an invalid recipient event', async () => {
  const badEvent = { ...event, payload: { ...event.payload, recipient: 'a..b@example.test' } };
  const s = setup({ status: 'sent', messageId: 'unused' }, false, agencyId, [badEvent]);
  const result = await s.dispatcher.dispatch(context());
  assert.deepEqual(result, { claimed: 1, accepted: 0, retried: 0, deadLettered: 0, stale: 1 });
  assert.equal(s.sends.length, 0);
  assert.equal(s.rpcCalls[1]?.args.p_outcome, 'permanent_failure');
});

await test('rejects a database client belonging to another tenant before claiming', async () => {
  const s = setup({ status: 'sent', messageId: 'resend-id' }, true, otherAgencyId);
  await assert.rejects(s.dispatcher.dispatch(context()), /does not match resolved tenant/);
  assert.equal(s.rpcCalls.length, 0);
  assert.equal(s.sends.length, 0);
});

await test('migration filters claim and reaper and guards finalization by owner and active lease', async () => {
  const sql = await readFile(new URL('../supabase/migrations/20261128000000_tenant_lead_email_outbox.sql', import.meta.url), 'utf8');
  assert.match(sql, /event_type = 'lead\.email_notification_requested'[\s\S]+status IN/);
  assert.match(sql, /locked_by = p_lease_owner AND lease_timeout_at > v_now/);
  assert.match(sql, /ON CONFLICT \(idempotency_key\) DO NOTHING/);
  assert.match(sql, /RECIPIENT_NOT_CONFIGURED/);
  assert.match(sql, /RECIPIENT_INVALID/);
  assert.match(sql, /SETTINGS_NOT_CONFIGURED/);
  assert.match(sql, /SETTINGS_INVALID/);
  assert.match(sql, /FROM public\.agency_settings AS s[\s\S]+WHERE s\.is_singleton = TRUE/);
  assert.match(sql, /'recipient', v_recipient[\s\S]+'sender', btrim\(p_sender\)[\s\S]+'subject', p_subject[\s\S]+'text', p_text[\s\S]+'render_version', 1/);
  assert.match(sql, /v_event_status := 'dead_letter'/);
  assert.match(sql, /CREATE POLICY lead_contact_executor_reads_agency_settings[\s\S]+ON public\.agency_settings FOR SELECT TO lead_contact_executor/);
  assert.match(sql, /CREATE POLICY lead_contact_executor_manages_lead_events[\s\S]+ON public\.lead_events FOR ALL TO lead_contact_executor/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.capture_lead_with_contact_consent\([\s\S]+TO lead_contact_executor/);
  assert.match(sql, /p_sender/);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.is_valid_notification_email\(p_email TEXT\)/);
  assert.match(sql, /ELSIF NOT public\.is_valid_notification_email\(v_recipient\) THEN/);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.claim_lead_email_events[\s\S]+FROM PUBLIC, anon, authenticated/);
  assert.match(sql, /capture_lead_with_contact_consent\(/);
});

console.log(`\n${passed} passed; ${failures.length} failed`);
if (failures.length) process.exitCode = 1;
