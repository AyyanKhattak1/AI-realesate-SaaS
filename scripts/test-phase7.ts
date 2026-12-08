/* eslint-disable @typescript-eslint/ban-ts-comment */
import { randomBytes, randomUUID } from 'node:crypto';
// @ts-ignore Node strip-types resolves TypeScript source imports at runtime.
import { createLeadContactHandler } from '../src/lib/api/lead-contact-handler.ts';
// @ts-ignore Node strip-types resolves TypeScript source imports at runtime.
import { InMemoryIdempotencyManager } from '../src/modules/chat/idempotency.ts';
// @ts-ignore Node strip-types resolves TypeScript source imports at runtime.
import { createSessionToken } from '../src/lib/security/session.ts';
// @ts-ignore Node strip-types resolves TypeScript source imports at runtime.
import { ConversationContext } from '../src/modules/chat/conversation-context.ts';
// @ts-ignore Node strip-types resolves TypeScript source imports at runtime.
import { CONTACT_CONSENT_NOTICE_VERSION } from '../src/lib/consent.ts';
// @ts-ignore Node strip-types resolves TypeScript source imports at runtime.
import { ToolExecutor } from '../src/modules/chat/tool-executor.ts';
// @ts-ignore Node strip-types resolves TypeScript source imports at runtime.
import { TOOL_NAMES } from '../src/modules/chat/tool-registry.ts';
// @ts-ignore Node strip-types resolves TypeScript source imports at runtime.
import type { TenantContext } from '../src/types/tenant.ts';

let passed = 0;
const assert = (name: string, condition: boolean) => {
  if (!condition) throw new Error(`FAIL ${name}`);
  passed++;
  console.log(`PASS ${name}`);
};

const agencyId = randomUUID();
const sessionId = randomUUID();
const conversationId = randomUUID();
const origin = 'https://agency.example';
const context: TenantContext = {
  agency: {
    id: agencyId, slug: 'agency', name: 'Agency', verifiedDomains: ['agency.example'], status: 'active',
    rateLimitRpm: 60, monthlyMessageQuota: 1000, currentMonthMessageCount: 0, timezone: 'UTC',
  },
  resolvedAt: new Date(),
};
const signingConfig = { activeKid: 'test', keys: { test: randomBytes(32).toString('base64') } };
const token = createSessionToken({ sid: sessionId, cid: conversationId, aid: agencyId, ori: origin }, signingConfig);
let captures = 0;
let captureCalls = 0;
const capturedRequests: Record<string, unknown>[] = [];
const captureResults = new Map<string, { fingerprint: string; result: { captured: true } }>();
const resolver = { resolveTenant: async () => ({ success: true as const, context }) };
const leadService = {
  captureLead: async (_context: TenantContext, request: Record<string, unknown>) => {
    captureCalls++;
    const key = String(request.idempotencyKey);
    const fingerprint = JSON.stringify(request);
    const existing = captureResults.get(key);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new Error('Idempotency key reuse with a different contact request is prohibited.');
      }
      return existing.result;
    }

    const result = { captured: true as const };
    captureResults.set(key, { fingerprint, result });
    captures++;
    capturedRequests.push(request);
    return result;
  },
};
const handler = createLeadContactHandler({
  tenantResolver: resolver,
  leadService: leadService as never,
  idempotencyManager: new InMemoryIdempotencyManager(),
  originValidator: { validateOrigin: () => ({ isAllowed: true, checkedOrigin: origin }) },
  signingConfig,
  now: () => Date.now(),
  nodeEnv: 'test',
});

const send = (body: Record<string, unknown>, idempotencyKey = randomUUID()) => handler(new Request('https://app.example/api/lead/capture', {
  method: 'POST',
  headers: { origin, 'content-type': 'application/json', 'x-session-token': token, 'idempotency-key': idempotencyKey },
  body: JSON.stringify(body),
}));

const absentConsent = await send({ embedToken: 'public-embed', phone: '+971501234567' });
assert('missing explicit contact consent is rejected', absentConsent.status === 400 && captures === 0);
const invalidPhone = await send({ embedToken: 'public-embed', phone: '1', consentToContact: true });
assert('invalid contact data is rejected', invalidPhone.status === 400 && captures === 0);

const key = randomUUID();
const payload = {
  embedToken: 'public-embed', fullName: 'Visitor', email: 'visitor@example.com', phone: '+971501234567',
  preferredContactChannel: 'phone', consentToContact: true,
  noticeVersion: CONTACT_CONSENT_NOTICE_VERSION,
};
const accepted = await send(payload, key);
const acceptedBody = await accepted.json() as { data?: Record<string, unknown> };
assert('explicit consent and valid contact are accepted', accepted.status === 200 && acceptedBody.data?.captured === true);
assert('capture uses server-bound session and conversation IDs', capturedRequests[0]?.sessionId === sessionId && capturedRequests[0]?.conversationId === conversationId);
assert('visitor contact data is not returned to browser', !JSON.stringify(acceptedBody).includes('+971501234567'));
const replay = await send(payload, key);
const replayBody = await replay.json() as { data?: Record<string, unknown> };
assert('same idempotency key replays the original capture result', replay.status === 200 && replayBody.data?.captured === true);
assert('same idempotency key is submitted again but does not create a second capture', captureCalls === 2 && captures === 1);
const conflictingReplay = await send({ ...payload, email: 'different@example.com' }, key);
assert('conflicting reuse of a completed idempotency key is rejected', conflictingReplay.status === 409 && captureCalls === 2 && captures === 1);

const propertyId = randomUUID();
const slot = {
  id: randomUUID(), propertyId, startTime: '2026-12-01T10:00:00+03:00',
  endTime: '2026-12-01T11:00:00+03:00', timeZone: 'Asia/Dubai',
};
const qualifiedAndAvailableContext = () => {
  const history = new ConversationContext(agencyId, conversationId);
  history.addUserMessage('My preferences are for buying a villa.');
  history.addAssistantMessage('', [{ id: 'qualify-call', name: 'qualify_lead', arguments: { intent: 'buy' } }]);
  history.addToolResult('qualify-call', 'qualify_lead', {
    success: true, source: 'service', data: { leadId: randomUUID(), qualificationStatus: 'qualified' },
  });
  history.addUserMessage('Show viewing times.');
  history.addAssistantMessage('', [{ id: 'availability-call', name: 'find_viewing_slots', arguments: {} }]);
  history.addToolResult('availability-call', 'find_viewing_slots', {
    success: true, source: 'appointment_availability', data: { slots: [slot] },
  });
  return history;
};
let bookings = 0;
let currentSlots = [slot];
const services = {
  propertyService: { searchProperties: async () => ({ properties: [], total: 0, page: 1, limit: 5, totalPages: 0 }), getPropertyById: async () => null },
  leadService: { qualifyLead: async () => ({ leadId: randomUUID(), qualificationStatus: 'unqualified', isNewLead: true, savedCriteria: {} }), captureLead: async () => ({}), getLeadById: async () => ({ phone: '+971501234567', email: null }) },
  appointmentService: {
    findAvailableSlots: async () => currentSlots,
    bookViewing: async () => { bookings++; return { appointment: {}, message: 'booked' }; },
    rescheduleViewing: async () => { throw new Error('unused'); }, getActiveSchedules: async () => [], getAppointmentById: async () => null,
  },
};
const slotContext = qualifiedAndAvailableContext();
const validBook = await new ToolExecutor(services as never).execute(
  TOOL_NAMES.BOOK_VIEWING, { slotId: slot.id }, context, undefined,
  { sessionId, conversationId, conversationContext: slotContext, selectedViewingSlotId: slot.id, idempotencyKey: randomUUID() },
);
assert('timezone-preserving selected availability slot books only after fresh conflict check', validBook.success && bookings === 1);
currentSlots = [];
const staleBook = await new ToolExecutor(services as never).execute(
  TOOL_NAMES.BOOK_VIEWING, { slotId: slot.id }, context, undefined,
  { sessionId, conversationId, conversationContext: qualifiedAndAvailableContext(), selectedViewingSlotId: slot.id, idempotencyKey: randomUUID() },
);
assert('stale slot is rejected without another booking', !staleBook.success && bookings === 1);
const missingAvailability = await new ToolExecutor({
  ...services,
  appointmentService: { ...services.appointmentService, findAvailableSlots: async () => { throw new Error('internal service failure'); } },
} as never).execute(TOOL_NAMES.FIND_VIEWING_SLOTS, { startDate: '2026-12-01', endDate: '2026-12-02' }, context);
assert('unavailable slot service is reported without leaking internal errors', !missingAvailability.success && !JSON.stringify(missingAvailability).includes('internal service failure'));

const partialQualificationContext = new ConversationContext(agencyId, randomUUID());
partialQualificationContext.addUserMessage('I want to buy up to AED 500,000.');
partialQualificationContext.addAssistantMessage('', [{ id: 'prior-qualification', name: 'qualify_lead', arguments: { intent: 'buy' } }]);
partialQualificationContext.addToolResult('prior-qualification', 'qualify_lead', {
  success: true, source: 'service', data: { leadId: randomUUID(), savedCriteria: { intent: 'buy', budgetMax: 500000, currency: 'AED' } },
});
let incrementalRequest: Record<string, unknown> = {};
const incrementalExecutor = new ToolExecutor({
  ...services,
  leadService: {
    ...services.leadService,
    qualifyLead: async (_ctx: TenantContext, request: Record<string, unknown>) => {
      incrementalRequest = request;
      return { leadId: randomUUID(), qualificationStatus: 'unqualified', isNewLead: false, savedCriteria: request };
    },
  },
} as never);
await incrementalExecutor.execute(TOOL_NAMES.QUALIFY_LEAD, { targetLocations: ['Saadiyat'] }, context, undefined, {
  sessionId, conversationId: partialQualificationContext.conversationId, conversationContext: partialQualificationContext,
});
assert('multi-turn qualification merges only validated prior criteria without contact fields', incrementalRequest.budgetMax === 500000 && incrementalRequest.targetLocations instanceof Array && !('phone' in incrementalRequest));

console.log(`Phase 7 tests: ${passed} passed, 0 failed`);
