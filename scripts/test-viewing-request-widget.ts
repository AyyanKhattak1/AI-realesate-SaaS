import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { ChatSessionController } from '../src/components/widget/hooks/chat-session-controller.ts';
import type { PropertySummary } from '../src/types/api.ts';
import { CONTACT_CONSENT_NOTICE_VERSION } from '../src/lib/consent.ts';
import { ConversationContext } from '../src/modules/chat/conversation-context.ts';
import { resolveFactualResponsePlan } from '../src/modules/chat/factual-response.ts';
import type { AgencySettings } from '../src/types/database.ts';

const agencyId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const sessionId = '11111111-1111-4111-8111-111111111111';
const propertyId = '90000000-0000-4000-8000-000000000102';
const browserPropertyId = '90000000-0000-4000-8000-000000000199';
const property: PropertySummary = {
  id: propertyId, isDemoSample: false, title: 'Greenwich House', price: 500000, currency: 'GBP',
  bedrooms: 3, bathrooms: 2, city: 'London', community: 'Greenwich', propertyType: 'townhouse',
  listingType: 'sale', primaryImageUrl: null, listingUrl: 'https://agency.example/greenwich',
};
const agency = { agency_name: 'Greenwich Realty', assistant_name: 'Ari', default_currency: 'GBP', timezone: 'Europe/London', operating_hours: {}, brand_color: '#123456', logo_url: null };

function createController(options: { offer?: boolean; multipleProperties?: boolean; captureFails?: boolean } = {}) {
  const requestBodies: Array<{ path: string; body: Record<string, unknown> }> = [];
  let captureFails = options.captureFails ?? false;
  let requestCount = 0;
  const controller = new ChatSessionController({
    embedToken: 'test-embed-token', sessionStorage: null,
    initializationSecretGenerator: () => 'A'.repeat(43),
    uuidGenerator: (() => { let index = 1; return () => `44444444-4444-4444-8444-${String(index++).padStart(12, '0')}`; })(),
    customFetch: (async (input, init) => {
      const path = String(input);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      requestBodies.push({ path, body });
      if (path.endsWith('/session/init')) return Response.json({ success: true, data: { sessionToken: 'signed-session-token', sessionId, conversationId: sessionId, agency } });
      if (path.endsWith('/lead/capture')) {
        requestCount++;
        if (captureFails) return Response.json({ success: false, error: { code: 'SERVICE_UNAVAILABLE', message: 'Please retry.' } }, { status: 503 });
        return Response.json({ success: true, data: { captured: true } });
      }
      if (path.endsWith('/chat')) {
        return Response.json({ success: true, data: {
          sessionId, structuredResponse: { version: 'chat_response@1', blocks: [] },
          message: options.offer === false ? 'Would you like help with anything else?' : options.multipleProperties
            ? 'I could not confirm viewing times. Would you like me to send a viewing request?'
            : 'I could not confirm viewing times. Would you like me to send a viewing request for Greenwich House?',
          suggestedProperties: options.multipleProperties ? [property, { ...property, id: '90000000-0000-4000-8000-000000000101', title: 'Another House' }] : [property],
        } });
      }
      throw new Error(`Unexpected request: ${path}`);
    }) as typeof fetch,
  });
  return { controller, requestBodies, setCaptureFails(value: boolean) { captureFails = value; }, get requestCount() { return requestCount; } };
}

let passed = 0;
async function test(name: string, run: () => void | Promise<void>): Promise<void> {
  await run(); passed++; process.stdout.write(`  ✓ ${name}\n`);
}

process.stdout.write('\nViewing request widget tests\n');

await test('clear affirmative to the viewing offer opens capture with the displayed property context', async () => {
  const f = createController();
  await f.controller.initSession();
  assert.equal(await f.controller.sendMessage('Can you arrange a viewing?'), true);
  assert.equal(await f.controller.sendMessage('Yes, please'), true);
  assert.deepEqual(f.controller.getState().viewingRequestProperty, { id: propertyId, title: 'Greenwich House' });
  assert.equal(f.requestBodies.filter((entry) => entry.path.endsWith('/chat')).length, 1, 'affirmation opens the form without creating a fabricated chat response');
  assert.equal(await f.controller.captureContact({
    purpose: 'viewing_request', propertySelector: propertyId,
    phone: '+44 7700 900000', consentToContact: true, noticeVersion: CONTACT_CONSENT_NOTICE_VERSION,
  }), true);
  const body = f.requestBodies.find((entry) => entry.path.endsWith('/lead/capture'))?.body;
  assert.equal(body?.['purpose'], 'viewing_request');
  assert.equal(body?.['propertySelector'], propertyId);
});

await test('generic capture remains backward compatible when purpose is omitted', async () => {
  const f = createController({ offer: false });
  await f.controller.initSession();
  assert.equal(await f.controller.captureContact({ phone: '+44 7700 900000', consentToContact: true, noticeVersion: CONTACT_CONSENT_NOTICE_VERSION }), true);
  const body = f.requestBodies.find((entry) => entry.path.endsWith('/lead/capture'))?.body;
  assert.equal('purpose' in (body ?? {}), false);
  assert.equal('propertySelector' in (body ?? {}), false);
});

await test('ambiguous affirmations do not open viewing capture', async () => {
  const unrelated = createController({ offer: false });
  await unrelated.controller.initSession();
  await unrelated.controller.sendMessage('Hello');
  assert.equal(await unrelated.controller.sendMessage('Yes'), true);
  assert.equal(unrelated.controller.getState().viewingRequestProperty, null);

  const multi = createController({ multipleProperties: true });
  await multi.controller.initSession();
  await multi.controller.sendMessage('Can you arrange a viewing?');
  assert.equal(await multi.controller.sendMessage('Sure'), false);
  assert.equal(multi.controller.getState().viewingRequestProperty, null);
});

await test('failed capture never displays a success state and form explains confirmed follow-up only after success', async () => {
  const failed = createController({ captureFails: true });
  await failed.controller.initSession();
  assert.equal(await failed.controller.captureContact({ phone: '+44 7700 900000', consentToContact: true, noticeVersion: CONTACT_CONSENT_NOTICE_VERSION }), false);
  assert.equal(failed.controller.getState().contactCaptureSucceeded, false);
  assert.match(failed.controller.getState().contactCaptureError ?? '', /retry/i);
  const form = await readFile(new URL('../src/components/widget/ContactCaptureForm.tsx', import.meta.url), 'utf8');
  const drawer = await readFile(new URL('../src/components/widget/ChatDrawer.tsx', import.meta.url), 'utf8');
  assert.match(drawer, /session\.viewingRequestProperty\?\.title/);
  assert.match(drawer, /contactFormOpen \|\| session\.viewingRequestProperty !== null/);
  assert.match(form, /The agency must confirm a time; the viewing is not booked yet/);
  assert.match(form, /Property: <strong>\{propertyTitle/);
});

await test('deterministic assistant offers a viewing request only with one verified property and never claims booking', () => {
  const conversation = new ConversationContext('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', sessionId);
  conversation.addUserMessage('Can you arrange a viewing?');
  conversation.addAssistantMessage('', [{ id: 'search-call', name: 'search_properties', arguments: {} }]);
  conversation.addToolResult('search-call', 'search_properties', {
    success: true, source: 'agency_catalog', data: { properties: [{
      id: propertyId, title: 'Greenwich House', description: null, listingType: 'sale', propertyType: 'townhouse',
      status: 'available', isDemoSample: false, price: 500000, currency: 'GBP', rentalFrequency: null,
      bedrooms: 3, bathrooms: 2, areaValue: null, areaUnit: null, city: 'London', community: 'Greenwich',
      subCommunity: null, address: null, amenities: [], listingUrl: 'https://agency.example/greenwich',
      lastVerifiedAt: null, freshness: 'unknown',
      evidence: { source: 'agency_catalog', agencyId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', retrievedAt: '2026-12-01T00:00:00.000Z' },
    }] },
  });
  assert.equal(conversation.getCurrentTurnVerifiedPropertyEvidence([propertyId]).length, 1, 'catalog fixture must pass ConversationContext evidence validation');
  const result = resolveFactualResponsePlan({
    rawPlan: { version: 'response_plan@1', speechAct: 'offer_next_step', nextStep: 'request_viewing', propertyIds: [propertyId] },
    context: conversation, agencyId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    agencySettings: {} as AgencySettings, availabilityEnabled: false,
  });
  assert.notEqual(result, null, 'one verified catalog property should authorize the viewing request offer');
  assert.match(result?.message ?? '', /couldn’t verify current viewing times.*Would you like me to send a viewing request for Greenwich House\?/i);
  assert.equal(result?.structuredResponse.blocks[0]?.type, 'property_cards');
  assert.equal(resolveFactualResponsePlan({
    rawPlan: { version: 'response_plan@1', speechAct: 'offer_next_step', nextStep: 'request_viewing', propertyIds: [browserPropertyId] },
    context: conversation, agencyId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    agencySettings: {} as AgencySettings, availabilityEnabled: false,
  }), null);
});

await test('persisted earlier-turn property evidence resolves viewing plans and rejection diagnostics stay non-sensitive', () => {
  const conversation = new ConversationContext('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', sessionId);
  conversation.addUserMessage('Show me Greenwich properties');
  conversation.addAssistantMessage('', [{ id: 'old-search', name: 'search_properties', arguments: {} }]);
  conversation.addToolResult('old-search', 'search_properties', { success: true, source: 'agency_catalog', data: { properties: [{
    id: propertyId, title: 'Greenwich terraced style', description: null, listingType: 'sale', propertyType: 'townhouse', status: 'available', isDemoSample: false,
    price: 675000, currency: 'GBP', rentalFrequency: null, bedrooms: 3, bathrooms: 2, areaValue: null, areaUnit: null, city: 'London', community: 'Greenwich', subCommunity: null, address: null, amenities: [], listingUrl: null, lastVerifiedAt: null, freshness: 'unknown',
    evidence: { source: 'agency_catalog', agencyId, retrievedAt: '2026-12-01T00:00:00.000Z' },
  }] } });
  conversation.addAssistantMessage('Here are the listings.');
  conversation.addUserMessage('The Greenwich terraced style priced at 675.');
  let rejection: { code: string; stage: string; verifiedPropertyEvidenceAvailable: boolean; referencedPropertyResolved: boolean } | undefined;
  const result = resolveFactualResponsePlan({ rawPlan: { version: 'response_plan@1', speechAct: 'offer_next_step', nextStep: 'request_viewing', propertyIds: [propertyId] }, context: conversation, agencyId, agencySettings: {} as AgencySettings, onReject: (value) => { rejection = value; } });
  assert.match(result?.message ?? '', /viewing request for Greenwich terraced style/i);
  assert.equal(result?.structuredResponse.blocks[0]?.type, 'property_cards');
  const missing = resolveFactualResponsePlan({ rawPlan: { version: 'response_plan@1', speechAct: 'offer_next_step', nextStep: 'request_viewing', propertyIds: [browserPropertyId] }, context: new ConversationContext(agencyId, sessionId), agencyId, agencySettings: {} as AgencySettings, onReject: (value) => { rejection = value; } });
  assert.equal(missing, null);
  assert.equal(rejection?.code, 'property_reference_unresolved');
  assert.equal(rejection?.stage, 'property_resolution');
  assert.equal(rejection?.verifiedPropertyEvidenceAvailable, false);
  assert.equal(rejection?.referencedPropertyResolved, false);
});

await test('static welcome, suggestions, and optional contact form use the existing secure capture flow', async () => {
  const widgetSource = await readFile(new URL('../src/components/widget/ChatWidget.tsx', import.meta.url), 'utf8');
  const drawerSource = await readFile(new URL('../src/components/widget/ChatDrawer.tsx', import.meta.url), 'utf8');
  const formSource = await readFile(new URL('../src/components/widget/ContactCaptureForm.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(widgetSource, /useGreeting\(/, 'opening the widget does not issue an AI greeting chat request');
  assert.match(drawerSource, /Loading agency details/);
  assert.doesNotMatch(drawerSource, /Welcome to \$\{presentation\?\.name \?\? agency\?\.agency_name \?\? 'your agency'/);
  assert.match(drawerSource, /Welcome to \$\{configuredAgencyName\}/);
  for (const suggestion of ['looking to buy a property', 'looking to rent a property', 'arrange a viewing']) assert(drawerSource.includes(suggestion));
  assert.match(drawerSource, /session\.sendMessage\(suggestion\)/);
  assert.match(drawerSource, /Leave your details/);
  assert.match(drawerSource, /setContactFormOpen\(true\)/);
  assert.match(drawerSource, /setContactFormOpen\(false\)/);
  assert.match(formSource, /Full name<input required/);
  assert.match(formSource, /Email address<input required type="email"/);
  assert.match(formSource, /Phone number <span>\(optional\)<\/span><input type="tel"/);
  assert.match(formSource, /consentToContact: true/);
  assert.match(formSource, /CONTACT_CONSENT_NOTICE_TEXT/);
  assert.match(formSource, /session\.captureContact\(/);
  assert.match(formSource, /session\.contactCaptureSucceeded/);
});

process.stdout.write(`Passed ${passed} viewing request widget tests.\n`);
