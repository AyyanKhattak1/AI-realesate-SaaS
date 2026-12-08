import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import type { ApiResponseSuccess, ChatResponse, SessionInitResponse } from '../src/types/api.ts';
import { createPropertyCardModels } from '../src/components/widget/property-card-model.ts';
import { formatViewingSlotLabel } from '../src/components/widget/viewing-slot-format.ts';
import { createDemoFetch, demoAgency, demoFetch, demoProperties, demoViewingSlots } from '../src/app/demo-api.ts';
import { ChatSessionController } from '../src/components/widget/hooks/chat-session-controller.ts';
import type { SessionTokenStorage } from '../src/components/widget/types.ts';

const sessionResponse = await demoFetch('/api/session/init', { method: 'POST' });
const sessionEnvelope = await sessionResponse.json() as ApiResponseSuccess<SessionInitResponse>;
assert.equal(sessionResponse.status, 200);
assert.equal(sessionEnvelope.data.agency.agency_name, demoAgency.agency_name);
assert.equal(demoAgency.default_currency, 'GBP');
assert.equal(demoAgency.timezone, 'Europe/London');
assert(demoProperties.every((property) => property.currency === 'GBP' && property.city === 'London' && property.isDemoSample));
assert.deepEqual(demoProperties.map(({ title, price, community }) => [title, price, community]), [
  ['DEMO SAMPLE — Camden Garden Flat', 725000, 'Camden'],
  ['DEMO SAMPLE — Greenwich Terraced-Style Home', 675000, 'Greenwich'],
  ['DEMO SAMPLE — Hackney City Flat', 2200, 'Hackney'],
]);
assert(demoViewingSlots.every((slot) => slot.timeZone === demoAgency.timezone));
assert.equal(formatViewingSlotLabel(demoViewingSlots[0], 'en-GB'), '15/12/2026, 10:00–11:00 (Europe/London)');

const londonSeed = await readFile(new URL('../supabase/seeds/demo_agency.sql', import.meta.url), 'utf8');
for (const listing of ['Camden Garden Flat', 'Greenwich Terraced-Style Home', 'Hackney City Flat']) {
  assert(londonSeed.includes(listing), `SQL seed includes preview listing: ${listing}`);
}
assert.match(londonSeed, /timezone, default_currency[\s\S]*?'Europe\/London', 'GBP'/);
assert.match(londonSeed, /operating_hours, qualification_criteria[\s\S]*?qualification_criteria=EXCLUDED\.qualification_criteria/);

// London daylight-saving dates must format using each absolute instant in the slot timezone.
const springTransition = formatViewingSlotLabel({
  id: 'spring', propertyId: null, startTime: '2027-03-28T00:30:00.000Z', endTime: '2027-03-28T01:30:00.000Z', timeZone: demoAgency.timezone,
}, 'en-GB');
assert.equal(springTransition, '28/03/2027, 0:30–2:30 (Europe/London)');
const autumnTransition = formatViewingSlotLabel({
  id: 'autumn', propertyId: null, startTime: '2027-10-31T00:30:00.000Z', endTime: '2027-10-31T02:30:00.000Z', timeZone: demoAgency.timezone,
}, 'en-GB');
assert.equal(autumnTransition, '31/10/2027, 1:30–2:30 (Europe/London)');

const browserLocale = Intl.DateTimeFormat().resolvedOptions().locale;
const productionSlot = { ...demoViewingSlots[0], timeZone: 'Europe/Istanbul' };
const defaultLocaleLabel = formatViewingSlotLabel(productionSlot);
const productionDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: productionSlot.timeZone }).format(new Date(productionSlot.startTime));
assert(defaultLocaleLabel.startsWith(`${productionDate},`), `without a demo locale formatting remains runtime-locale driven (${browserLocale})`);

async function demoChat(message: string): Promise<{ response: Response; data: ChatResponse }> {
  const response = await demoFetch('/api/chat', {
    method: 'POST',
    body: JSON.stringify({ embedToken: 'local_preview_token', message }),
  });
  const envelope = await response.json() as ApiResponseSuccess<ChatResponse>;
  return { response, data: envelope.data };
}

const results = await demoChat('show homes');
assert.equal(results.data.suggestedProperties?.length, 3);
assert.deepEqual(createPropertyCardModels(results.data.suggestedProperties, demoAgency.default_currency)
  .map((property) => property.id), demoProperties.map((property) => property.id));

const empty = await demoChat('empty results');
assert.deepEqual(empty.data.suggestedProperties, []);
assert.deepEqual(createPropertyCardModels(empty.data.suggestedProperties), []);

const malformed = await demoChat('malformed records');
assert.equal(createPropertyCardModels(malformed.data.suggestedProperties, demoAgency.default_currency).length, 1);

const failure = await demoFetch('/api/chat', {
  method: 'POST',
  body: JSON.stringify({ message: 'fail' }),
});

const isolatedA = createDemoFetch();
const isolatedB = createDemoFetch();
await isolatedA('/api/chat', { method: 'POST', body: JSON.stringify({ message: 'I want to buy an apartment' }) });
await isolatedA('/api/lead/capture', { method: 'POST', body: JSON.stringify({ consentToContact: true, phone: '+971501234567' }) });
const foreignAttempt = await isolatedB('/api/chat', {
  method: 'POST', body: JSON.stringify({ message: 'Please book this viewing', selectedViewingSlotId: demoViewingSlots[0].id }),
});
const foreignAttemptBody = await foreignAttempt.json() as { data?: { appointmentConfirmed?: boolean } };
assert(foreignAttemptBody.data?.appointmentConfirmed !== true, 'demo qualification/contact state is isolated per widget session');
const failureBody = await failure.json() as { success: false; error: { code: string } };
assert.equal(failure.status, 503);
assert.equal(failureBody.success, false);
assert.equal(failureBody.error.code, 'SERVICE_UNAVAILABLE');

const localCalls: string[] = [];
const localMock = createDemoFetch();
const localFetcher: typeof fetch = async (input, init) => {
  const url = String(input);
  localCalls.push(url);
  assert(!url.includes('/api/demo/'), 'local preview must not call live demo routes');
  return localMock(input, init);
};
const liveStorageValues = new Map<string, string>([['uqabai:session-token:v1:%2Fapi%2Fdemo:uqabai-demo-agency', 'live-signed-token']]);
let storageReads = 0;
let storageWrites = 0;
const liveSessionStorage: SessionTokenStorage = {
  getItem: (key) => { storageReads++; return liveStorageValues.get(key) ?? null; },
  setItem: (key, value) => { storageWrites++; liveStorageValues.set(key, value); },
  removeItem: (key) => { liveStorageValues.delete(key); },
};
const localController = new ChatSessionController({
  embedToken: 'local_preview_token', apiRoutePrefix: '/api', customFetch: localFetcher, sessionStorage: null,
});
await localController.initSession();
assert.equal(localController.getState().status, 'ready', 'local initialization succeeds through injected mock');
assert(localCalls.includes('/api/session/init'), 'local init uses local endpoint through mock');
assert.equal(storageReads, 0, 'local mode does not read live session storage');
assert.equal(storageWrites, 0, 'local mode does not write live session storage');
assert.equal(await localController.sendMessage('show homes'), true, 'local chat succeeds through injected mock');
assert(localCalls.includes('/api/chat'), 'local chat uses local endpoint through mock');
assert(localCalls.every((url) => url.startsWith('/api/')), 'local preview routes all requests through local fetcher');
assert(localCalls.every((url) => !url.startsWith('/api/demo/')), 'local mode makes no /api/demo requests');

const remountCalls: string[] = [];
const remountFetcher: typeof fetch = async (input, init) => {
  remountCalls.push(String(input));
  return localMock(input, init);
};
const remountedLocal = new ChatSessionController({
  embedToken: 'local_preview_token', apiRoutePrefix: '/api', customFetch: remountFetcher, sessionStorage: null,
});
await remountedLocal.initSession();
assert.equal(remountedLocal.getState().status, 'ready', 'page remount initializes a new local session');
assert.deepEqual(remountCalls, ['/api/session/init'], 'remount does not restore through live storage');
const liveRouteCalls: string[] = [];
const liveController = new ChatSessionController({
  embedToken: 'uqabai-demo-agency', apiRoutePrefix: '/api/demo', sessionStorage: liveSessionStorage,
  customFetch: async (input) => {
    liveRouteCalls.push(String(input));
    return Response.json({ success: false, error: { code: 'UNAUTHORIZED', message: 'expired' } }, { status: 401 });
  },
});
await liveController.initSession();
assert.deepEqual(liveRouteCalls, ['/api/demo/session/restore', '/api/demo/session/init'], 'live mode restores then initializes on its own backend');
assert(storageReads > 0, 'live mode continues using session storage');

const consentPreview = createDemoFetch();
const consentController = new ChatSessionController({ embedToken: 'local_preview_token', customFetch: consentPreview, sessionStorage: null });
await consentController.initSession();
const captured = await consentController.captureContact({ phone: '+971501234567', preferredContactChannel: 'phone', consentToContact: true, noticeVersion: 'v1' });
assert.equal(captured, true, 'consented local lead capture still succeeds');

console.log('Property demo integration tests passed: local/live isolation and consent assertions included');
