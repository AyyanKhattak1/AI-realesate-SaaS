import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  TenantLeadConsentService,
  SupabaseTenantLeadConsentRepository,
  type ITenantLeadConsentRepository,
  type TenantLeadCaptureCommand,
  type TenantLeadCaptureRecord,
} from '../src/modules/tenant/tenant-lead-consent-service.ts';
import type { TenantViewingPropertyContextResolver } from '../src/modules/tenant/tenant-viewing-property-context-resolver.ts';
import type { TenantSessionService } from '../src/modules/tenant/tenant-session-service.ts';
import type { ITenantConnectionFactory, ITenantDatabaseClient, TenantContext } from '../src/types/tenant.ts';
import type { ViewingPropertyContextResult } from '../src/modules/tenant/tenant-viewing-property-context-resolver.ts';
import { CONTACT_CONSENT_NOTICE_VERSION, CONTACT_CONSENT_PURPOSE } from '../src/lib/consent.ts';

const agencyId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const sessionId = '11111111-1111-4111-8111-111111111111';
const conversationId = '22222222-2222-4222-8222-222222222222';
const propertyId = '90000000-0000-4000-8000-000000000102';
const browserPropertyId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const leadId = '33333333-3333-4333-8333-333333333333';
const origin = 'https://agency.example';
const token = 'signed-session-token-fixture';
const key = '44444444-4444-4444-8444-444444444444';
const context: TenantContext = {
  agency: { id: agencyId, slug: 'agency', name: 'Agency', verifiedDomains: ['agency.example'], status: 'active', rateLimitRpm: 20, monthlyMessageQuota: 100, currentMonthMessageCount: 0, timezone: 'UTC' },
  resolvedAt: new Date('2026-12-01T00:00:00.000Z'),
};

const verified = {
  id: propertyId, title: 'Greenwich House', description: null, listingType: 'sale' as const,
  propertyType: 'townhouse' as const, status: 'available' as const, isDemoSample: false,
  price: null, currency: null, rentalFrequency: null, bedrooms: 3, bathrooms: 2,
  areaValue: null, areaUnit: null, city: 'London', community: 'Greenwich', subCommunity: null,
  address: null, amenities: [], listingUrl: null, lastVerifiedAt: null, freshness: 'unknown' as const,
  evidence: { source: 'agency_catalog' as const, agencyId, retrievedAt: '2026-12-01T00:00:00.000Z' },
};

function resolved(result: ViewingPropertyContextResult = {
  outcome: 'resolved', agencyId, sessionId, conversationId, property: verified,
}): Pick<TenantViewingPropertyContextResolver, 'resolve'> {
  return { async resolve() { return result; } };
}

class Repository implements ITenantLeadConsentRepository {
  commands: TenantLeadCaptureCommand[] = [];
  fail = false;
  async capture(_client: ITenantDatabaseClient, command: TenantLeadCaptureCommand): Promise<TenantLeadCaptureRecord> {
    this.commands.push(command);
    if (this.fail) throw new Error('database failure containing private data');
    return { leadId, isNewLead: true, replayed: false };
  }
}

function fixture(options: {
  clientAgencyId?: string;
  repository?: Repository;
  validation?: 'valid' | 'invalid';
  resolverResult?: ViewingPropertyContextResult;
} = {}) {
  const client = { agencyId: options.clientAgencyId ?? agencyId } as ITenantDatabaseClient;
  let sessionCalls = 0;
  const sessions = {
    async validate() {
      sessionCalls++;
      if (options.validation === 'invalid') return { outcome: 'invalid_session' as const };
      return { outcome: 'valid' as const, payload: { v: 1, kid: 'test', aud: 'uqab:widget:chat', pur: 'session', sid: sessionId, cid: conversationId, aid: agencyId, ori: origin, sat: 1, iat: 1, exp: 2 } };
    },
  } as unknown as Pick<TenantSessionService, 'validate'>;
  const connectionFactory: ITenantConnectionFactory = { async getDatabaseClient() { return client; } };
  const repository = options.repository ?? new Repository();
  let resolverCalls = 0;
  const viewingPropertyResolver = {
    async resolve(_context: TenantContext, receivedOrigin: string, receivedToken: string, selector?: string) {
      resolverCalls++;
      assert.equal(receivedOrigin, origin);
      assert.equal(receivedToken, token);
      if (selector !== undefined) assert.equal(selector, browserPropertyId);
      return options.resolverResult ?? { outcome: 'resolved' as const, agencyId, sessionId, conversationId, property: verified };
    },
  };
  const service = new TenantLeadConsentService({
    connectionFactory, sessions, repository, viewingPropertyResolver,
    getNotificationSender: () => 'notify@example.test',
  });
  return { service, repository, get sessionCalls() { return sessionCalls; }, get resolverCalls() { return resolverCalls; } };
}

function input(overrides: Record<string, unknown> = {}) {
  return {
    origin, sessionToken: token, idempotencyKey: key,
    contact: { phone: '+44 7700 900000', email: 'visitor@example.test' },
    consent: { affirmative: true, purpose: CONTACT_CONSENT_PURPOSE, noticeVersion: CONTACT_CONSENT_NOTICE_VERSION },
    ...overrides,
  };
}

let passed = 0;
async function test(name: string, run: () => void | Promise<void>): Promise<void> {
  await run(); passed++; process.stdout.write(`  ✓ ${name}\n`);
}

process.stdout.write('\nTenant viewing lead capture tests\n');

await test('generic capture defaults to general enquiry and keeps the existing consent/outbox command', async () => {
  const f = fixture();
  const result = await f.service.capture(context, input());
  assert.deepEqual(result, { outcome: 'captured', leadId, isNewLead: true, replayed: false });
  assert.equal(f.resolverCalls, 0);
  assert.equal(f.sessionCalls, 1);
  assert.equal(f.repository.commands[0]?.purpose, 'general_enquiry');
  assert.equal(f.repository.commands[0]?.propertyId, null);
  assert.equal(f.repository.commands[0]?.notificationSubject, 'A new property enquiry');
});

await test('viewing capture invokes the Stage 1 resolver and persists its verified property rather than the browser selector', async () => {
  const f = fixture();
  const result = await f.service.capture(context, input({ purpose: 'viewing_request', propertySelector: browserPropertyId }));
  assert.equal(result.outcome, 'captured');
  assert.equal(f.resolverCalls, 1);
  assert.equal(f.repository.commands[0]?.sessionId, sessionId);
  assert.equal(f.repository.commands[0]?.conversationId, conversationId);
  assert.equal(f.repository.commands[0]?.purpose, 'viewing_request');
  assert.equal(f.repository.commands[0]?.propertyId, propertyId);
  assert.match(f.repository.commands[0]?.notificationText ?? '', /Property: Greenwich House/);
});

await test('viewing capture rejects invalid sessions, missing evidence, and ambiguous evidence', async () => {
  const invalid = fixture({ resolverResult: { outcome: 'invalid_session' } });
  assert.deepEqual(await invalid.service.capture(context, input({ purpose: 'viewing_request' })), { outcome: 'invalid_session' });
  assert.equal(invalid.repository.commands.length, 0);
  for (const outcome of ['property_missing', 'property_ambiguous'] as const) {
    const f = fixture({ resolverResult: { outcome } });
    assert.deepEqual(await f.service.capture(context, input({ purpose: 'viewing_request' })), { outcome });
    assert.equal(f.repository.commands.length, 0);
  }
});

await test('cross-tenant resolver identity and database client mismatches fail closed', async () => {
  const crossTenant = fixture({ resolverResult: { outcome: 'resolved', agencyId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', sessionId, conversationId, property: verified } });
  assert.deepEqual(await crossTenant.service.capture(context, input({ purpose: 'viewing_request' })), { outcome: 'invalid_session' });
  assert.equal(crossTenant.repository.commands.length, 0);
  const wrongClient = fixture({ clientAgencyId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' });
  assert.deepEqual(await wrongClient.service.capture(context, input()), { outcome: 'unavailable' });
  assert.equal(wrongClient.repository.commands.length, 0);
});

await test('consent validation still rejects before session, resolver, or storage operations', async () => {
  const f = fixture();
  assert.deepEqual(await f.service.capture(context, input({ purpose: 'viewing_request', consent: { affirmative: false, purpose: CONTACT_CONSENT_PURPOSE, noticeVersion: CONTACT_CONSENT_NOTICE_VERSION } })), { outcome: 'invalid_consent' });
  assert.equal(f.sessionCalls, 0);
  assert.equal(f.resolverCalls, 0);
  assert.equal(f.repository.commands.length, 0);
});

await test('database failure never returns capture success', async () => {
  const repository = new Repository(); repository.fail = true;
  const f = fixture({ repository });
  assert.deepEqual(await f.service.capture(context, input({ purpose: 'viewing_request' })), { outcome: 'unavailable' });
});

await test('atomic repository RPC carries capture purpose and verified property while retaining both outbox writes', async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const client = { agencyId, rpc: async (name: string, args: Record<string, unknown>) => { calls.push({ name, args }); return { data: [{ lead_id: leadId, is_new_lead: true, replayed: false }], error: null }; } } as unknown as ITenantDatabaseClient;
  const repository = new SupabaseTenantLeadConsentRepository();
  await repository.capture(client, {
    idempotencyKey: key, sessionId, conversationId, purpose: 'viewing_request', propertyId,
    noticeVersion: CONTACT_CONSENT_NOTICE_VERSION, phone: '+44 7700 900000', fullName: null, email: null,
    contactChannel: 'any', notificationSender: 'notify@example.test', notificationSubject: 'A new viewing request', notificationText: 'Viewing request for Greenwich House.',
  });
  assert.equal(calls[0]?.name, 'capture_lead_with_contact_consent_and_email_event');
  assert.equal(calls[0]?.args['p_capture_purpose'], 'viewing_request');
  assert.equal(calls[0]?.args['p_property_id'], propertyId);
  const sql = await readFile(new URL('../supabase/migrations/20261226000000_viewing_request_lead_capture.sql', import.meta.url), 'utf8');
  assert.match(sql, /'viewing_request' AND p_property_id IS NULL/);
  assert.match(sql, /capture_purpose = p_capture_purpose, property_id = p_property_id/);
  assert.equal((sql.match(/INSERT INTO public\.lead_events/g) ?? []).length, 2);
  assert.match(sql, /'lead\.captured'/);
  assert.match(sql, /'lead\.email_notification_requested'/);
});

process.stdout.write(`Passed ${passed} tenant viewing lead capture tests.\n`);
