import assert from 'node:assert/strict';
import type { DemoAgencyDatabaseConfig } from '../src/lib/env.ts';
import { CONTACT_CONSENT_NOTICE_VERSION, CONTACT_CONSENT_PURPOSE } from '../src/lib/consent.ts';
import { SupabaseLeadService } from '../src/modules/demo/supabase-lead-service.ts';
import { DEMO_AGENCY_EMBED_TOKEN, DEMO_AGENCY_ID } from '../src/modules/demo/demo-agency-identity.ts';
import { ConversationContext } from '../src/modules/chat/conversation-context.ts';
import { ToolExecutor } from '../src/modules/chat/tool-executor.ts';
import { TOOL_NAMES } from '../src/modules/chat/tool-registry.ts';
import type { TenantContext } from '../src/types/tenant.ts';

const config: DemoAgencyDatabaseConfig = {
  supabaseUrl: 'https://demo-project.supabase.co',
  serviceRoleKey: 'sb_secret_test-only-placeholder',
};
const sessionId = '11111111-1111-4111-8111-111111111111';
const conversationId = '22222222-2222-4222-8222-222222222222';
const leadId = '33333333-3333-4333-8333-333333333333';
const idempotencyKey = '44444444-4444-4444-8444-444444444444';
const timestamp = '2026-11-13T10:00:00.000Z';
const context: TenantContext = {
  agency: {
    id: DEMO_AGENCY_ID, slug: 'demo', name: 'Demo Agency', verifiedDomains: ['demo.example'], status: 'active',
    rateLimitRpm: 60, monthlyMessageQuota: 0, currentMonthMessageCount: 0, timezone: 'Europe/Istanbul',
  },
  resolvedAt: new Date(timestamp),
};
const leadRow = {
  id: leadId, full_name: 'Visitor', email: 'visitor@example.test', phone: '+90 555 555 5555',
  preferred_contact_channel: 'phone', intent: null, budget_min: null, budget_max: null, currency: null,
  target_locations: [], target_property_types: [], bedrooms_preference: null, timeline: null, financing_status: null,
  qualification_status: 'in_progress', qualification_score: 0, qualification_notes: null,
  external_crm_lead_id: null, last_synced_to_crm_at: null, created_at: timestamp, updated_at: timestamp,
};

let passed = 0;
function check(name: string, assertion: () => void): void {
  assertion();
  passed++;
  console.log(`PASS ${name}`);
}

const calls: Array<{ url: URL; method: string; headers: Headers; body?: Record<string, unknown> }> = [];
let rpcCount = 0;
const fetcher: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  const headers = new Headers(init?.headers);
  const method = init?.method ?? 'GET';
  const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
  calls.push({ url, method, headers, body });
  if (url.pathname.endsWith('/rpc/capture_lead_with_contact_consent')) {
    rpcCount++;
    return Response.json([{ lead_id: leadId, is_new_lead: true, replayed: rpcCount > 1 }]);
  }
  if (url.pathname.endsWith('/conversations') && method === 'PATCH') {
    return Response.json([{ id: conversationId, session_id: sessionId, status: 'handed_over' }]);
  }
  if (url.pathname.endsWith('/leads') && method === 'GET') return Response.json([leadRow]);
  return Response.json({ message: 'not found' }, { status: 404 });
};

const service = new SupabaseLeadService(config, fetcher, { enqueueEvent: async () => ({ success: true }) });
const request = {
  embedToken: DEMO_AGENCY_EMBED_TOKEN,
  sessionId,
  conversationId,
  idempotencyKey,
  contactConsent: {
    action: 'granted' as const,
    purpose: CONTACT_CONSENT_PURPOSE,
    noticeVersion: CONTACT_CONSENT_NOTICE_VERSION,
    capturedBy: 'visitor' as const,
  },
  phone: '+90 555 555 5555',
  fullName: 'Visitor',
  email: 'visitor@example.test',
  preferredContactChannel: 'phone' as const,
};

const captured = await service.captureLead(context, request);
check('valid explicit-consent capture returns the persisted lead record', () => {
  assert.equal(captured.lead.id, leadId);
  assert.equal(captured.qualificationStatus, 'in_progress');
  assert.equal(captured.isNewLead, true);
});
check('capture RPC receives verified conversation/session and the same idempotency key', () => {
  assert.equal(calls[0].url.pathname, '/rest/v1/rpc/capture_lead_with_contact_consent');
  assert.deepEqual(calls[0].body, {
    p_idempotency_key: idempotencyKey,
    p_session_id: sessionId,
    p_conversation_id: conversationId,
    p_notice_version: CONTACT_CONSENT_NOTICE_VERSION,
    p_phone: request.phone,
    p_contact_channel: 'phone',
    p_full_name: 'Visitor',
    p_email: 'visitor@example.test',
  });
  assert.equal(calls[0].headers.get('apikey'), config.serviceRoleKey);
});
check('successful capture records the explicit human handoff on the matching conversation', () => {
  assert.equal(calls[1].method, 'PATCH');
  assert.equal(calls[1].url.searchParams.get('id'), `eq.${conversationId}`);
  assert.equal(calls[1].url.searchParams.get('session_id'), `eq.${sessionId}`);
  assert.deepEqual(calls[1].body, { status: 'handed_over' });
  assert.equal(calls[1].headers.get('Prefer'), 'return=representation');
});
check('service-role secret is not echoed in request payloads', () => {
  assert.ok(calls.every((call) => JSON.stringify(call.body ?? {}).includes(config.serviceRoleKey) === false));
});
const replayedCapture = await service.captureLead(context, request);
check('retry forwards the same idempotency key and reuses the database result', () => {
  assert.equal(replayedCapture.lead.id, leadId);
  assert.equal(calls[3].body?.p_idempotency_key, idempotencyKey);
  assert.equal(rpcCount, 2);
});

const noConsentCalls: string[] = [];
const noConsentService = new SupabaseLeadService(config, async (input) => {
  noConsentCalls.push(String(input));
  return Response.json([]);
});
await assert.rejects(() => noConsentService.captureLead(context, {
  ...request,
  contactConsent: { ...request.contactConsent, noticeVersion: 'unapproved' },
}));
check('invalid consent version is rejected before any database request', () => assert.equal(noConsentCalls.length, 0));

await assert.rejects(() => service.captureLead({ ...context, agency: { ...context.agency, id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } }, request));
check('mismatched agency context fails before database access', () => assert.equal(calls.length, 6));

const failedHandoffService = new SupabaseLeadService(config, async (input, init) => {
  const url = new URL(String(input));
  if (url.pathname.endsWith('/rpc/capture_lead_with_contact_consent')) {
    return Response.json([{ lead_id: leadId, is_new_lead: true, replayed: false }]);
  }
  if (init?.method === 'PATCH') return Response.json({ code: 'XX000' }, { status: 500 });
  return Response.json([leadRow]);
}, { enqueueEvent: async () => ({ success: true }) });
await assert.rejects(() => failedHandoffService.captureLead(context, request), /could not confirm/);
check('failed handoff persistence never reports capture success', () => assert.ok(true));

const interruptedCalls: string[] = [];
const interruptedService = new SupabaseLeadService(config, async (input) => {
  interruptedCalls.push(String(input));
  throw new Error('synthetic network interruption');
});
await assert.rejects(() => interruptedService.captureLead(context, request), /could not confirm/);
check('uncertain RPC outcome is not automatically retried', () => assert.equal(interruptedCalls.length, 1));

const contextHistory = new ConversationContext(DEMO_AGENCY_ID, conversationId);
contextHistory.addUserMessage('I want to buy an apartment in Kadikoy with three bedrooms.');
let leadQualificationCalls = 0;
const executor = new ToolExecutor({
  propertyService: { searchProperties: async () => ({ properties: [], total: 0, page: 1, limit: 20, totalPages: 0 }), getPropertyById: async () => null },
  leadService: {
    qualifyLead: async () => { leadQualificationCalls++; throw new Error('must not be called in conversation mode'); },
    captureLead: async () => { throw new Error('not called'); },
    getLeadById: async () => null,
  },
  appointmentService: {} as never,
  qualificationMode: 'conversation_history',
});
const qualification = await executor.execute(TOOL_NAMES.QUALIFY_LEAD, {
  intent: 'buy', targetLocations: ['Kadikoy'], targetPropertyTypes: ['apartment'], bedroomsPreference: 3,
}, context, undefined, {
  sessionId, conversationId, conversationContext: contextHistory,
});
contextHistory.addAssistantMessage('', [{ id: 'tool-call-1', name: 'qualify_lead', arguments: {} }]);
contextHistory.addToolResult('tool-call-1', 'qualify_lead', qualification);
const restoredQualificationContext = new ConversationContext(DEMO_AGENCY_ID, conversationId);
restoredQualificationContext.loadHistory(contextHistory.getMessages());
restoredQualificationContext.addUserMessage('My budget is 2,000,000 TRY.');
const nextQualification = await executor.execute(TOOL_NAMES.QUALIFY_LEAD, {
  budgetMax: 2_000_000, currency: 'TRY',
}, context, undefined, {
  sessionId, conversationId, conversationContext: restoredQualificationContext,
});
restoredQualificationContext.addAssistantMessage('', [{ id: 'tool-call-2', name: 'qualify_lead', arguments: {} }]);
restoredQualificationContext.addToolResult('tool-call-2', 'qualify_lead', nextQualification);
check('qualification is retained as a structured conversation result without contact data or a fake lead ID', () => {
  assert.equal(qualification.success, true);
  assert.equal(leadQualificationCalls, 0);
  assert.deepEqual(restoredQualificationContext.getLatestQualificationCriteria(), {
    intent: 'buy', budgetMax: 2_000_000, currency: 'TRY',
    targetLocations: ['Kadikoy'], targetPropertyTypes: ['apartment'], bedroomsPreference: 3,
  });
  assert.equal(restoredQualificationContext.getLatestQualifiedLeadId(), null);
});

console.log(`\n${passed} demo lead/handoff checks passed.`);
