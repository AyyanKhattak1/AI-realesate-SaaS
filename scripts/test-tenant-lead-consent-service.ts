import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { CONTACT_CONSENT_NOTICE_TEXT, CONTACT_CONSENT_NOTICE_VERSION, CONTACT_CONSENT_PURPOSE } from '../src/lib/consent.ts';
import {
  SupabaseTenantLeadConsentRepository, TenantLeadConsentService,
  type ITenantLeadConsentRepository, type TenantLeadCaptureCommand, type TenantLeadCaptureRecord,
} from '../src/modules/tenant/tenant-lead-consent-service.ts';
import type { TenantSessionValidationResult, TenantSessionService } from '../src/modules/tenant/tenant-session-service.ts';
import type { ITenantConnectionFactory, ITenantDatabaseClient, TenantContext } from '../src/types/tenant.ts';

const agencyId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const otherAgencyId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const sessionId = '11111111-1111-4111-8111-111111111111';
const conversationId = '22222222-2222-4222-8222-222222222222';
const leadId = '33333333-3333-4333-8333-333333333333';
const key = '44444444-4444-4444-8444-444444444444';
const origin = 'https://agency.example';
const token = 'signed-session-token-fixture';

function context(id = agencyId): TenantContext {
  return { agency: { id, slug: 'agency', name: 'Agency', verifiedDomains: ['agency.example'], status: 'active', rateLimitRpm: 30, monthlyMessageQuota: 100, currentMonthMessageCount: 0, timezone: 'UTC' }, resolvedAt: new Date('2026-01-01T00:00:00.000Z') };
}
const payload = { v: 1 as const, kid: 'fixture', aud: 'uqab:widget:chat' as const, pur: 'session' as const, sid: sessionId, cid: conversationId, aid: agencyId, ori: origin, sat: 1_800_000_000_000, iat: 1_800_000_000_000, exp: 1_800_007_200_000 };

function validSession(): TenantSessionValidationResult { return { outcome: 'valid', payload }; }
function sessionValidator(result: TenantSessionValidationResult = validSession()) {
  const calls: unknown[][] = [];
  const sessions = { async validate(...args: unknown[]) { calls.push(args); return result; } } as unknown as Pick<TenantSessionService, 'validate'>;
  return { sessions, calls };
}

class MemoryRepository implements ITenantLeadConsentRepository {
  captures: TenantLeadCaptureCommand[] = [];
  leads = new Map<string, { fingerprint: string; result: TenantLeadCaptureRecord }>();
  consents = new Set<string>();
  crmEvents = new Map<string, Record<string, unknown>>();
  emailEvents = new Map<string, Record<string, unknown>>();
  failCapture = false;
  failCrmInsert = false;
  failEmailInsert = false;
  malformedCapture = false;
  async capture(_client: ITenantDatabaseClient, command: TenantLeadCaptureCommand): Promise<TenantLeadCaptureRecord> {
    this.captures.push(command);
    if (this.failCapture) throw new Error('synthetic database secret');
    if (this.malformedCapture) return { leadId: 'bad', isNewLead: true, replayed: false };
    const fingerprint = JSON.stringify({
      idempotencyKey: command.idempotencyKey, sessionId: command.sessionId,
      conversationId: command.conversationId, noticeVersion: command.noticeVersion,
      phone: command.phone, fullName: command.fullName, email: command.email,
      contactChannel: command.contactChannel,
    });
    const existing = this.leads.get(command.idempotencyKey);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new Error('synthetic idempotency conflict with PII');
      return { ...existing.result, replayed: true };
    }
    const result = { leadId, isNewLead: true, replayed: false };
    const crmKey = `crm-sync-${command.idempotencyKey}`;
    const emailKey = `lead-email-${command.idempotencyKey}`;
    const crmPayload = {
      lead_id: leadId, phone: command.phone, full_name: command.fullName,
      email: command.email, preferred_contact_channel: command.contactChannel,
      notice_version: command.noticeVersion,
    };
    const emailPayload = {
      recipient: 'agency@example.test', sender: command.notificationSender,
      subject: command.notificationSubject, text: command.notificationText, render_version: 1,
    };
    if (this.failCrmInsert) throw new Error('synthetic CRM event insert failure');
    if (this.failEmailInsert) throw new Error('synthetic email event insert failure');

    // The mock commits only after each simulated transaction write succeeds.
    this.leads.set(command.idempotencyKey, { fingerprint, result });
    this.consents.add(command.idempotencyKey);
    this.crmEvents.set(crmKey, {
      lead_id: leadId, conversation_id: command.conversationId, event_type: 'lead.captured',
      payload: crmPayload, status: 'pending', attempt_count: 0, max_attempts: 5, idempotency_key: crmKey,
    });
    this.emailEvents.set(emailKey, {
      lead_id: leadId, conversation_id: command.conversationId, event_type: 'lead.email_notification_requested',
      payload: emailPayload, status: 'pending', attempt_count: 0, max_attempts: 5, idempotency_key: emailKey,
    });
    return result;
  }
}

function fixture(options: { session?: TenantSessionValidationResult; clientAgencyId?: string; repository?: ITenantLeadConsentRepository; notificationSender?: string } = {}) {
  const calls: string[] = [];
  const client = { agencyId: options.clientAgencyId ?? agencyId, from() { throw new Error('unused'); }, rpc() { throw new Error('unused'); } } as unknown as ITenantDatabaseClient;
  const connectionFactory: ITenantConnectionFactory = { async getDatabaseClient() { calls.push('client'); return client; } };
  const validator = sessionValidator(options.session);
  const repository = options.repository ?? new MemoryRepository();
  return { service: new TenantLeadConsentService({ connectionFactory, sessions: validator.sessions, repository, getNotificationSender: () => options.notificationSender ?? 'notify@example.test' }), client, calls, validator, repository };
}

function command(overrides: Record<string, unknown> = {}) {
  return {
    origin, sessionToken: token, idempotencyKey: key,
    contact: { phone: '+1 555 123 4567', fullName: 'A Visitor', email: 'visitor@example.test', preferredContactChannel: 'email' },
    consent: { affirmative: true, purpose: CONTACT_CONSENT_PURPOSE, noticeVersion: CONTACT_CONSENT_NOTICE_VERSION },
    ...overrides,
  };
}

let passed = 0;
async function test(name: string, run: () => void | Promise<void>) { await run(); passed++; process.stdout.write(`  ✓ ${name}\n`); }

process.stdout.write('\nTenant lead and consent service tests\n');

await test('persists lead, consent, CRM event, and email event after affirmative current consent', async () => {
  const f = fixture();
  const result = await f.service.capture(context(), command());
  assert.deepEqual(result, { outcome: 'captured', leadId, isNewLead: true, replayed: false });
  assert.deepEqual(f.calls, ['client']);
  assert.deepEqual(f.validator.calls[0], [context(), origin, token, 'lead_contact']);
  const repo = f.repository as MemoryRepository;
  assert.deepEqual(repo.captures[0], {
    idempotencyKey: key, sessionId, conversationId, noticeVersion: CONTACT_CONSENT_NOTICE_VERSION,
    purpose: 'general_enquiry', propertyId: null,
    phone: '+1 555 123 4567', fullName: 'A Visitor', email: 'visitor@example.test', contactChannel: 'email',
    notificationSender: 'notify@example.test', notificationSubject: 'A new property enquiry',
    notificationText: 'A visitor requested contact from your UqabAI assistant.\n\nName: A Visitor\nPhone: +1 555 123 4567\nEmail: visitor@example.test\nPreferred contact: email',
  });
  assert.equal(repo.consents.size, 1);
  assert.deepEqual([...repo.crmEvents.values()][0], {
    lead_id: leadId, conversation_id: conversationId, event_type: 'lead.captured',
    payload: {
      lead_id: leadId, phone: '+1 555 123 4567', full_name: 'A Visitor',
      email: 'visitor@example.test', preferred_contact_channel: 'email',
      notice_version: CONTACT_CONSENT_NOTICE_VERSION,
    },
    status: 'pending', attempt_count: 0, max_attempts: 5, idempotency_key: `crm-sync-${key}`,
  });
  assert.equal([...repo.emailEvents.values()][0]?.['idempotency_key'], `lead-email-${key}`);
});

await test('rejects missing, false, malformed, wrong-purpose, and outdated consent before database access', async () => {
  const cases: unknown[] = [
    { ...command(), consent: undefined },
    command({ consent: { affirmative: false, purpose: CONTACT_CONSENT_PURPOSE, noticeVersion: CONTACT_CONSENT_NOTICE_VERSION } }),
    command({ consent: { affirmative: 'yes', purpose: CONTACT_CONSENT_PURPOSE, noticeVersion: CONTACT_CONSENT_NOTICE_VERSION } }),
    command({ consent: { affirmative: true, purpose: 'marketing', noticeVersion: CONTACT_CONSENT_NOTICE_VERSION } }),
    command({ consent: { affirmative: true, purpose: CONTACT_CONSENT_PURPOSE, noticeVersion: 'old-notice' } }),
  ];
  for (const input of cases) {
    const f = fixture();
    const result = await f.service.capture(context(), input);
    assert.notEqual(result.outcome, 'captured');
    assert.deepEqual(f.calls, []);
  }
});

await test('rejects malformed and oversized contact fields before session or storage work', async () => {
  const cases = [
    command({ contact: { phone: '123' } }),
    command({ contact: { phone: '+1 555 123 4567', email: 'invalid' } }),
    command({ contact: { phone: '+1 555 123 4567', fullName: 'x'.repeat(201) } }),
    command({ contact: { phone: '+1 555 123 4567', email: `${'x'.repeat(250)}@example.test` } }),
    command({ contact: { phone: '+1 555 123 4567'.repeat(4) } }),
    command({ unknown: 'agency id' }),
  ];
  for (const input of cases) {
    const f = fixture();
    assert.deepEqual(await f.service.capture(context(), input), { outcome: 'invalid_request' });
    assert.deepEqual(f.validator.calls, []);
  }
});

await test('rejects notification sender addresses outside the shared email contract before storage', async () => {
  for (const notificationSender of ['a@b.c', 'a@-bad.example', 'a@bad-.example']) {
    const f = fixture({ notificationSender });
    assert.deepEqual(await f.service.capture(context(), command()), { outcome: 'unavailable' });
    assert.deepEqual(f.calls, []);
    assert.equal((f.repository as MemoryRepository).leads.size, 0);
  }
});

await test('fails closed for invalid, expired, revoked, cross-agency, and cross-origin session outcomes', async () => {
  const denied: TenantSessionValidationResult[] = [
    { outcome: 'invalid_session' }, { outcome: 'origin_unauthorized' },
    { outcome: 'rate_limited' }, { outcome: 'unavailable' },
    { outcome: 'invalid_request' },
  ];
  for (const session of denied) {
    const f = fixture({ session });
    const outcome = await f.service.capture(context(), command());
    assert.notEqual(outcome.outcome, 'captured');
    assert.deepEqual(f.calls, []);
  }
  const mismatched = fixture();
  assert.deepEqual(await mismatched.service.capture(context(otherAgencyId), command()), { outcome: 'invalid_session' });
  assert.deepEqual(mismatched.calls, []);
});

await test('same-key retries do not duplicate lead, consent, CRM, or email events', async () => {
  const f = fixture();
  const first = await f.service.capture(context(), command());
  const second = await f.service.capture(context(), command());
  assert.equal(first.outcome, 'captured');
  assert.deepEqual(second, { outcome: 'captured', leadId, isNewLead: true, replayed: true });
  assert.equal((f.repository as MemoryRepository).leads.size, 1);
  assert.equal((f.repository as MemoryRepository).consents.size, 1);
  assert.equal((f.repository as MemoryRepository).crmEvents.size, 1);
  assert.equal((f.repository as MemoryRepository).emailEvents.size, 1);
  const changed = await f.service.capture(context(), command({ contact: { phone: '+1 555 000 0000' } }));
  assert.deepEqual(changed, { outcome: 'unavailable' });
  assert.equal((f.repository as MemoryRepository).leads.size, 1);
});

await test('invalid sessions do not enter the capture transaction and transaction errors fail closed', async () => {
  const invalid = fixture({ session: { outcome: 'invalid_session' } });
  await invalid.service.capture(context(), command());
  assert.equal((invalid.repository as MemoryRepository).leads.size, 0);
  assert.equal((invalid.repository as MemoryRepository).crmEvents.size, 0);
  const failedCapture = new MemoryRepository(); failedCapture.failCapture = true;
  const failed = fixture({ repository: failedCapture });
  assert.deepEqual(await failed.service.capture(context(), command()), { outcome: 'unavailable' });
});

await test('CRM event insertion failure rolls back lead, consent, and both outbox events', async () => {
  const repo = new MemoryRepository(); repo.failCrmInsert = true;
  const f = fixture({ repository: repo });
  assert.deepEqual(await f.service.capture(context(), command()), { outcome: 'unavailable' });
  assert.equal(repo.leads.size, 0);
  assert.equal(repo.consents.size, 0);
  assert.equal(repo.crmEvents.size, 0);
  assert.equal(repo.emailEvents.size, 0);
});

await test('email event insertion failure rolls back lead, consent, and CRM event', async () => {
  const repo = new MemoryRepository(); repo.failEmailInsert = true;
  const f = fixture({ repository: repo });
  assert.deepEqual(await f.service.capture(context(), command()), { outcome: 'unavailable' });
  assert.equal(repo.leads.size, 0);
  assert.equal(repo.consents.size, 0);
  assert.equal(repo.crmEvents.size, 0);
  assert.equal(repo.emailEvents.size, 0);
});

await test('rejects tenant client mismatch and malformed capture results safely', async () => {
  const wrong = fixture({ clientAgencyId: otherAgencyId });
  assert.deepEqual(await wrong.service.capture(context(), command()), { outcome: 'unavailable' });
  const malformedRepository = new MemoryRepository(); malformedRepository.malformedCapture = true;
  const malformed = fixture({ repository: malformedRepository });
  assert.deepEqual(await malformed.service.capture(context(), command()), { outcome: 'unavailable' });
});

await test('PostgREST repository calls only the atomic dual-outbox capture RPC', async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const client = {
    agencyId,
    rpc: async (name: string, args: Record<string, unknown>) => { calls.push({ name, args }); return { data: [{ lead_id: leadId, is_new_lead: true, replayed: false }], error: null }; },
    from() { throw new Error('Capture must not enqueue outbox events separately'); },
  } as unknown as ITenantDatabaseClient;
  const repository = new SupabaseTenantLeadConsentRepository();
  const captureCommand: TenantLeadCaptureCommand = { idempotencyKey: key, sessionId, conversationId, noticeVersion: CONTACT_CONSENT_NOTICE_VERSION, phone: '+1 555 123 4567', fullName: null, email: null, contactChannel: 'any', notificationSender: 'notify@example.test', notificationSubject: 'A new property enquiry', notificationText: 'A visitor requested contact.' };
  assert.deepEqual(await repository.capture(client, captureCommand), { leadId, isNewLead: true, replayed: false });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.name, 'capture_lead_with_contact_consent_and_email_event');
  assert.deepEqual(calls[0]?.args, {
    p_idempotency_key: key, p_session_id: sessionId, p_conversation_id: conversationId,
    p_notice_version: CONTACT_CONSENT_NOTICE_VERSION, p_phone: '+1 555 123 4567',
    p_contact_channel: 'any', p_full_name: null, p_email: null,
    p_sender: 'notify@example.test', p_subject: 'A new property enquiry', p_text: 'A visitor requested contact.',
    p_capture_purpose: 'general_enquiry', p_property_id: null,
  });
});

await test('storage errors and malformed RPC/outbox responses never reveal PII or raw database details', async () => {
  const rpcClient = (data: unknown, error: unknown | null): ITenantDatabaseClient => ({
    agencyId,
    async rpc() { return { data, error }; },
    from() { throw new Error('Capture must not enqueue outbox events separately'); },
  } as unknown as ITenantDatabaseClient);
  const repository = new SupabaseTenantLeadConsentRepository();
  const captureCommand: TenantLeadCaptureCommand = { idempotencyKey: key, sessionId, conversationId, noticeVersion: CONTACT_CONSENT_NOTICE_VERSION, phone: '+1 555 123 4567', fullName: null, email: 'visitor@example.test', contactChannel: 'any', notificationSender: 'notify@example.test', notificationSubject: 'A new property enquiry', notificationText: 'A visitor requested contact.' };
  for (const [data, error] of [[[], null], [[{ lead_id: leadId, is_new_lead: true, replayed: 'no' }], null], [null, new Error('secret db visitor@example.test')]] as const) {
    await assert.rejects(repository.capture(rpcClient(data, error), captureCommand), (caught: unknown) => {
      assert(caught instanceof Error);
      assert.equal(caught.message.includes('visitor@example.test'), false);
      assert.equal(caught.message.includes('secret db'), false);
      return true;
    });
  }
});

await test('existing SQL defines atomic consent, immutable notice wording, and idempotent outbox contract', async () => {
  const consentSql = await readFile(new URL('../supabase/migrations/20261107000000_atomic_contact_consent.sql', import.meta.url), 'utf8');
  const outboxSql = await readFile(new URL('../supabase/migrations/20261031000000_initial_agency_schema.sql', import.meta.url), 'utf8');
  const emailSql = await readFile(new URL('../supabase/migrations/20261128000000_tenant_lead_email_outbox.sql', import.meta.url), 'utf8');
  const viewingSql = await readFile(new URL('../supabase/migrations/20261226000000_viewing_request_lead_capture.sql', import.meta.url), 'utf8');
  const captureStart = emailSql.indexOf('CREATE OR REPLACE FUNCTION public.capture_lead_with_contact_consent_and_email_event');
  const captureEnd = emailSql.indexOf('REVOKE ALL ON FUNCTION public.capture_lead_with_contact_consent_and_email_event');
  const captureFunction = emailSql.slice(captureStart, captureEnd);
  assert(consentSql.includes(CONTACT_CONSENT_NOTICE_TEXT));
  assert.match(consentSql, /CREATE TABLE public\.lead_contact_consent_notices/);
  assert.match(consentSql, /CREATE TABLE public\.lead_contact_mutation_requests/);
  assert.match(consentSql, /CREATE FUNCTION public\.capture_lead_with_contact_consent/);
  assert.match(consentSql, /ON CONFLICT \(idempotency_key\) DO NOTHING/);
  assert.match(consentSql, /INSERT INTO public\.lead_contact_consent_events/);
  assert.match(consentSql, /GRANT EXECUTE ON FUNCTION public\.capture_lead_with_contact_consent[\s\S]+TO service_role/);
  assert.match(outboxSql, /CREATE TABLE lead_events[\s\S]+idempotency_key TEXT UNIQUE NOT NULL/);
  assert.equal((emailSql.match(/INSERT INTO public\.lead_events/g) ?? []).length, 2);
  assert.match(emailSql, /'lead\.captured', v_crm_payload[\s\S]+v_crm_event_key/);
  assert.match(emailSql, /'crm-sync-' \|\| p_idempotency_key::TEXT/);
  assert.match(emailSql, /'lead-email-' \|\| p_idempotency_key::TEXT/);
  assert.match(emailSql, /'preferred_contact_channel', p_contact_channel[\s\S]+'notice_version', p_notice_version/);
  assert.ok(captureFunction.indexOf("'lead.captured'") < captureFunction.indexOf("'lead.email_notification_requested'"));
  assert.ok(captureFunction.indexOf("'lead.email_notification_requested'") < captureFunction.indexOf('RETURN QUERY'));
  assert.equal((captureFunction.match(/ON CONFLICT \(idempotency_key\) DO NOTHING/g) ?? []).length, 2);
  assert.doesNotMatch(captureFunction, /EXCEPTION\s+WHEN/i);
  assert.match(viewingSql, /capture_purpose TEXT NOT NULL DEFAULT 'general_enquiry'/);
  assert.match(viewingSql, /property_id UUID REFERENCES public\.properties\(id\) ON DELETE RESTRICT/);
  assert.match(viewingSql, /p_capture_purpose = 'viewing_request' AND p_property_id IS NULL/);
  assert.match(viewingSql, /'lead\.email_notification_requested'/);
});

process.stdout.write(`Passed ${passed} tests.\n`);
