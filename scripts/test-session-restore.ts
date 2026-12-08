import assert from 'node:assert/strict';
import { createSessionRestoreHandler } from '../src/lib/api/session-restore-handler.ts';
import * as productionRestoreRoute from '../src/app/api/session/restore/route.ts';
import { createDefaultAgencySettings } from '../src/modules/chat/chat-service.ts';
import { ChatService } from '../src/modules/chat/chat-service.ts';
import { createAIEngine } from '../src/modules/chat/ai-engine.ts';
import { TurnMutex } from '../src/modules/chat/turn-mutex.ts';
import { InMemoryIdempotencyManager } from '../src/modules/chat/idempotency.ts';
import { createSessionToken } from '../src/lib/security/session.ts';
import { MockAIProvider } from '../src/providers/ai/mock-provider.ts';
import type { SessionSigningConfig } from '../src/lib/env.ts';
import type { IConversationStore } from '../src/types/chat.ts';
import type { ChatResponse } from '../src/types/api.ts';
import type { ToolExecutorServices } from '../src/modules/chat/tool-executor.ts';
import type { AIMessage } from '../src/types/providers.ts';
import type { TenantContext } from '../src/types/tenant.ts';

const origin = 'https://agency.example';
const embedToken = 'public-agency-embed-token';
const agencyId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const sessionId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const conversationId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const now = 1_800_000_000_000;
const signingConfig: SessionSigningConfig = { activeKid: 'test-key', keys: { 'test-key': `utf8:${'x'.repeat(32)}` } };
const context: TenantContext = {
  agency: {
    id: agencyId, slug: 'test-agency', name: 'Test Agency', verifiedDomains: ['agency.example'],
    status: 'active', rateLimitRpm: 60, monthlyMessageQuota: 100, currentMonthMessageCount: 0,
    timezone: 'Europe/Istanbul',
  },
  resolvedAt: new Date(now),
};
const token = createSessionToken({ sid: sessionId, cid: conversationId, aid: agencyId, ori: origin, now }, signingConfig);

let historyArgs: Array<[string, string]> = [];
let history: AIMessage[] = [];
let failHistory = false;
const store: IConversationStore = {
  async getHistory(aid, cid) {
    historyArgs.push([aid, cid]);
    if (failHistory) throw new Error('database internals must not leak');
    return history;
  },
  async appendTurn(_agencyId, _conversationId, messages) { history = [...history, ...messages]; },
  async reserveTurn() { return { state: 'reserved' }; },
  async findTurnByIdempotencyKey() { return null; },
  async releaseTurn() { return true; },
  async markTurnRecoveryRequired() {},
};

function handler(options: { time?: number } = {}) {
  return createSessionRestoreHandler({
    tenantResolver: { async resolveTenant() { return { success: true, context }; } },
    conversationStore: store,
    signingConfig,
    getAgencySettings: async () => createDefaultAgencySettings(context),
    now: () => options.time ?? now,
    nodeEnv: 'test',
  });
}

function request(body: unknown = { embedToken }, sessionToken = token, requestOrigin = origin): Request {
  return new Request('https://api.example/api/session/restore', {
    method: 'POST',
    headers: { Origin: requestOrigin, 'Content-Type': 'application/json', 'X-Session-Token': sessionToken },
    body: JSON.stringify(body),
  });
}

let passed = 0;
async function test(name: string, run: () => Promise<void>): Promise<void> {
  await run();
  passed++;
  console.log(`PASS ${name}`);
}

await test('restores only user and assistant messages for IDs from verified claims', async () => {
  historyArgs = [];
  history = [
    { role: 'user', content: 'Find homes.' },
    { role: 'tool', name: 'search_properties', content: 'internal tool result' },
    { role: 'assistant', content: 'Here are verified homes.' },
  ];
  const response = await handler()(request());
  const payload = await response.json() as { success: boolean; data: { sessionId: string; conversationId: string; messages: unknown[] } };
  assert.equal(response.status, 200);
  assert.deepEqual(historyArgs, [[agencyId, conversationId]]);
  assert.equal(payload.success, true);
  assert.equal(payload.data.sessionId, sessionId);
  assert.equal(payload.data.conversationId, conversationId);
  assert.deepEqual(payload.data.messages, [
    { role: 'user', content: 'Find homes.' },
    { role: 'assistant', content: 'Here are verified homes.', legacyResponse: true },
  ]);
  assert.equal(JSON.stringify(payload).includes('internal tool result'), false);
});

await test('restores only persisted structured response projections and keeps invalid projections legacy', async () => {
  history = [
    { role: 'user', content: 'Find homes.' },
    { role: 'assistant', content: 'I could verify some information.', metadata: { structuredResponse: { version: 'chat_response@1', blocks: [] } } },
    { role: 'user', content: 'What about these?' },
    { role: 'assistant', content: 'Those homes are currently available.', metadata: { structuredResponse: { version: 'chat_response@1', blocks: [{ type: 'property_cards', properties: [{ id: 'wrong' }] }] } } },
  ];
  const response = await handler()(request());
  const payload = await response.json() as { success: boolean; data: { messages: Array<Record<string, unknown>> } };
  assert.equal(response.status, 200);
  assert.deepEqual(payload.data.messages[1]?.structuredResponse, { version: 'chat_response@1', blocks: [] });
  assert.equal(payload.data.messages[3]?.legacyResponse, true);
  assert.equal(payload.data.messages[3]?.structuredResponse, undefined);
});

await test('a subsequent ChatService turn receives the restored server-side conversation history', async () => {
  history = [
    { role: 'user', content: 'Find homes near the park.' },
    { role: 'assistant', content: 'I found verified listings near the park.' },
  ];
  const provider = new MockAIProvider().enqueue({ role: 'assistant', content: 'The listings are close to the park.', finishReason: 'stop' });
  const unavailable = async (): Promise<never> => { throw new Error('An unused tool service was invoked.'); };
  const services: ToolExecutorServices = {
    propertyService: { searchProperties: unavailable, getPropertyById: unavailable },
    leadService: { qualifyLead: unavailable, captureLead: unavailable, getLeadById: unavailable },
    appointmentService: {
      findAvailableSlots: unavailable, bookViewing: unavailable, rescheduleViewing: unavailable,
      getActiveSchedules: unavailable, getAppointmentById: unavailable,
    },
  };
  const chatService = new ChatService({
    requireAgencySettings: false,
    aiEngine: createAIEngine(provider, services),
    conversationStore: store,
    turnMutex: new TurnMutex(),
    idempotencyManager: new InMemoryIdempotencyManager<ChatResponse>(),
  });
  await chatService.processChat(context, { embedToken, sessionId, message: 'Are those close to the park?' }, {
    conversationId, idempotencyKey: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  });
  const modelMessages = provider.calls[0]?.messages ?? [];
  assert.equal(modelMessages.some((message) => message.content === 'Find homes near the park.'), true);
  assert.equal(modelMessages.some((message) => message.content === 'I found verified listings near the park.'), true);
  assert.equal(modelMessages.at(-1)?.content, 'Are those close to the park?');
});

await test('rejects client-supplied conversation identifiers before accessing history', async () => {
  historyArgs = [];
  const response = await handler()(request({ embedToken, conversationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' }));
  assert.equal(response.status, 400);
  assert.deepEqual(historyArgs, []);
});

await test('rejects tampered and expired tokens', async () => {
  const tampered = await handler()(request(undefined, `${token.slice(0, -1)}x`));
  assert.equal(tampered.status, 401);
  const expired = await handler({ time: now + 3 * 60 * 60 * 1000 })(request());
  assert.equal(expired.status, 401);
});

await test('rejects origin mismatch before returning conversation history', async () => {
  historyArgs = [];
  const response = await handler()(request({ embedToken }, token, 'https://attacker.example'));
  assert.equal(response.status, 403);
  assert.deepEqual(historyArgs, []);
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), null);
});

await test('database failure returns a generic response without exposing internal errors', async () => {
  failHistory = true;
  try {
    const response = await handler()(request());
    assert.equal(response.status, 503);
    const body = await response.text();
    assert.equal(body.includes('database internals'), false);
  } finally {
    failHistory = false;
  }
});

await test('production route still fails closed until tenant routing is configured', async () => {
  const response = await productionRestoreRoute.POST(request());
  assert.equal(response.status, 503);
});

await test('quota status is disclosed only after session identity is verified', async () => {
  historyArgs = [];
  const quotaHandler = createSessionRestoreHandler({
    tenantResolver: { async resolveTenant() {
      return { success: false, code: 'QUOTA_EXCEEDED', message: 'quota', agencyId, verifiedDomains: ['agency.example'] };
    } },
    conversationStore: store,
    signingConfig,
    now: () => now,
    nodeEnv: 'test',
  });
  const invalid = await quotaHandler(request(undefined, `${token.slice(0, -1)}x`));
  assert.equal(invalid.status, 401);
  assert.equal(historyArgs.length, 0);
  const valid = await quotaHandler(request());
  assert.equal(valid.status, 429);
  assert.equal(historyArgs.length, 0);
});

console.log(`Session restoration tests: ${passed}/9 passed.`);
