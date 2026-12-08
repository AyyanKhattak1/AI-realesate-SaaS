import assert from 'node:assert/strict';
import type { Lead } from '../src/types/database.ts';
import type { LeadCaptureRequest, LeadCaptureResponse } from '../src/types/api.ts';
import type { LeadContactCaptureResponse } from '../src/types/leads.ts';
import type { ILeadService } from '../src/types/services.ts';
import type { ITenantResolver, TenantContext } from '../src/types/tenant.ts';
import type { SessionSigningConfig } from '../src/lib/env.ts';
import { createLeadContactHandler } from '../src/lib/api/lead-contact-handler.ts';
import { leadContactCaptureRequestSchema } from '../src/lib/validation/api.ts';
import {
  CONTACT_CONSENT_NOTICE_TEXT,
  CONTACT_CONSENT_NOTICE_VERSION,
} from '../src/lib/consent.ts';
import { createSessionToken } from '../src/lib/security/session.ts';
import { InMemoryIdempotencyManager } from '../src/modules/chat/idempotency.ts';

const agencyId = '11111111-1111-4111-8111-111111111111';
const conversationId = '33333333-3333-4333-8333-333333333333';
const signingConfig: SessionSigningConfig = {
  activeKid: 'test-key',
  keys: { 'test-key': '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' },
};
const now = 1_800_000_000_000;
const origin = 'https://agency.example';
const sessionToken = createSessionToken({
  sid: 'session-gate1',
  cid: conversationId,
  aid: agencyId,
  ori: origin,
  now,
}, signingConfig);

const context: TenantContext = {
  agency: {
    id: agencyId,
    slug: 'test-agency',
    name: 'Test Agency',
    verifiedDomains: ['agency.example'],
    status: 'active',
    rateLimitRpm: 60,
    monthlyMessageQuota: 5000,
    currentMonthMessageCount: 0,
    timezone: 'UTC',
  },
  resolvedAt: new Date(now),
};

const resolver: ITenantResolver = {
  resolveTenant: async () => ({ success: true, context }),
};

const lead: Lead = {
  id: '55555555-5555-4555-8555-555555555555',
  full_name: 'Test Visitor',
  email: 'visitor@example.test',
  phone: '+971501234567',
  preferred_contact_channel: 'whatsapp',
  intent: null,
  budget_min: null,
  budget_max: null,
  currency: null,
  target_locations: [],
  target_property_types: [],
  bedrooms_preference: null,
  timeline: null,
  financing_status: null,
  qualification_status: 'in_progress',
  qualification_score: 0,
  qualification_notes: null,
  external_crm_lead_id: null,
  last_synced_to_crm_at: null,
  created_at: new Date(now).toISOString(),
  updated_at: new Date(now).toISOString(),
};

const persistedRequests: LeadCaptureRequest[] = [];
const leadService: ILeadService = {
  qualifyLead: async () => ({
    leadId: lead.id,
    qualificationStatus: 'in_progress',
    isNewLead: false,
    savedCriteria: {},
  }),
  captureLead: async (_context, request): Promise<LeadCaptureResponse> => {
    persistedRequests.push(request);
    return { lead, qualificationStatus: 'in_progress', isNewLead: true };
  },
  getLeadById: async () => lead,
};

const handler = createLeadContactHandler({
  tenantResolver: resolver,
  leadService,
  idempotencyManager: new InMemoryIdempotencyManager<LeadContactCaptureResponse>(),
  signingConfig,
  now: () => now,
  nodeEnv: 'test',
});

const basePayload = {
  embedToken: 'public-embed-token-123',
  fullName: 'Test Visitor',
  email: 'visitor@example.test',
  phone: '+971501234567',
  preferredContactChannel: 'whatsapp',
  consentToContact: true,
  noticeVersion: CONTACT_CONSENT_NOTICE_VERSION,
};
const idempotencyKey = '44444444-4444-4444-8444-444444444444';

function request(payload: Record<string, unknown>, key = idempotencyKey): Request {
  return new Request('https://app.example/api/lead/capture', {
    method: 'POST',
    headers: {
      origin,
      'content-type': 'application/json',
      'x-session-token': sessionToken,
      'idempotency-key': key,
    },
    body: JSON.stringify(payload),
  });
}

async function main(): Promise<void> {
  const firstResponse = await handler(request(basePayload));
  assert.equal(firstResponse.status, 200);
  assert.deepEqual(persistedRequests[0].contactConsent, {
    action: 'granted',
    purpose: 'property_enquiry_follow_up',
    noticeVersion: CONTACT_CONSENT_NOTICE_VERSION,
    capturedBy: 'visitor',
  });
  assert.equal(persistedRequests[0].idempotencyKey, idempotencyKey);
  assert.equal(persistedRequests[0].phone, basePayload.phone);

  const retryResponse = await handler(request(basePayload));
  assert.equal(retryResponse.status, 200);
  assert.equal(persistedRequests.length, 2);
  assert.equal(persistedRequests[1].idempotencyKey, idempotencyKey);

  const mismatchedRetry = await handler(request({ ...basePayload, phone: '+971501234568' }));
  assert.equal(mismatchedRetry.status, 409);
  assert.equal(persistedRequests.length, 2);

  const invalidVersion = await handler(request({
    ...basePayload,
    noticeVersion: 'unregistered-notice',
  }, '66666666-6666-4666-8666-666666666666'));
  assert.equal(invalidVersion.status, 400);
  assert.equal(persistedRequests.length, 2);

  const missingVersion: Record<string, unknown> = { ...basePayload };
  delete missingVersion.noticeVersion;
  const missingNoticeResponse = await handler(request(
    missingVersion,
    '77777777-7777-4777-8777-777777777777'
  ));
  assert.equal(missingNoticeResponse.status, 400);

  assert.equal(leadContactCaptureRequestSchema.safeParse(basePayload).success, true);
  assert.equal(
    leadContactCaptureRequestSchema.safeParse({ ...basePayload, noticeVersion: undefined }).success,
    false
  );
  assert.equal(
    CONTACT_CONSENT_NOTICE_TEXT,
    'I agree that the agency may use these details to respond to my property enquiry.'
  );

  console.log('Gate 1 application tests passed (contact contract, notice validation, and idempotency propagation).');
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
