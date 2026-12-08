import assert from 'node:assert/strict';
import type { DemoAgencyDatabaseConfig } from '../src/lib/env.ts';
import { AppError } from '../src/lib/security/errors.ts';
import { MockAIProvider } from '../src/providers/ai/mock-provider.ts';
import { ChatService, createAIEngine, InMemoryIdempotencyManager, TurnMutex } from '../src/modules/chat/index.ts';
import { ConversationStoreError, SupabaseConversationStore } from '../src/modules/demo/supabase-conversation-store.ts';
import type { ChatResponse } from '../src/types/api.ts';
import type { TenantContext } from '../src/types/tenant.ts';
import { DEMO_AGENCY_ID } from '../src/modules/demo/demo-agency-identity.ts';

const CONFIG: DemoAgencyDatabaseConfig = {
  supabaseUrl: 'https://demo-project.supabase.co',
  serviceRoleKey: 'sb_secret_test-only-secret',
};
const AGENCY = DEMO_AGENCY_ID;
const CONVERSATION = '33333333-3333-4333-8333-333333333333';
const KEY = '55555555-5555-4555-8555-555555555555';
const FINGERPRINT = 'a'.repeat(64);
const NOW = '2026-11-11T10:00:00.000Z';

function turn(overrides: Record<string, unknown> = {}) {
  return {
    id: '77777777-7777-4777-8777-777777777777',
    conversation_id: CONVERSATION,
    idempotency_key: KEY,
    request_fingerprint: FINGERPRINT,
    status: 'in_flight',
    response: null,
    recovery_reason: null,
    reserved_at: NOW,
    completed_at: null,
    ...overrides,
  };
}

function messageRow(role: 'user' | 'assistant' | 'system' | 'tool', content: string, ordinal: number, changes: Record<string, unknown> = {}) {
  return {
    id: `88888888-8888-4888-8888-${String(ordinal + 1).padStart(12, '0')}`,
    conversation_id: CONVERSATION,
    role,
    content,
    tool_calls: null,
    tool_call_id: null,
    metadata: {},
    created_at: new Date(Date.parse(NOW) + ordinal).toISOString(),
    turn_id: turn().id,
    turn_ordinal: ordinal,
    ...changes,
  };
}

class MockRpcBackend {
  readonly calls: Array<{ operation: string; method: string; body?: Record<string, unknown>; apikey: string | null; authorization: string | null }> = [];
  readonly reservationClaims: boolean[] = [];
  currentTurn: ReturnType<typeof turn> | null = null;
  rows: ReturnType<typeof messageRow>[] = [];
  fault: 'none' | 'network' | 'timeout' | 'http' | 'invalid_json' | 'malformed_reservation' | 'malformed_completion' | 'duplicate_turn' | 'uncertain_complete' = 'none';
  holdInitialClaim = false;
  private initialTurnLookups = 0;
  private releaseInitialLookups: (() => void) | undefined;
  private readonly initialLookupsReady = new Promise<void>((resolve) => { this.releaseInitialLookups = resolve; });
  private heldClaimResolve: (() => void) | undefined;
  private competitorSeenResolve: (() => void) | undefined;
  private readonly competitorSeen = new Promise<void>((resolve) => { this.competitorSeenResolve = resolve; });
  private readonly firstClaim = new Promise<void>((resolve) => { this.heldClaimResolve = resolve; });

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const operation = url.pathname.split('/').at(-1) ?? '';
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    const headers = new Headers(init?.headers);
    this.calls.push({ operation, method, body, apikey: headers.get('apikey'), authorization: headers.get('authorization') });
    if (this.fault === 'network') throw new Error('synthetic connection reset');
    if (this.fault === 'timeout') return await new Promise<Response>(() => undefined);
    if (this.fault === 'http') return Response.json({ code: 'XX000', message: 'internal failure' }, { status: 500 });
    if (this.fault === 'invalid_json') return new Response('{invalid', { status: 200 });

    if (operation === 'conversation_turns' && method === 'GET') {
      if (this.holdInitialClaim && this.initialTurnLookups < 2) {
        this.initialTurnLookups++;
        if (this.initialTurnLookups === 2) this.releaseInitialLookups?.();
        await this.initialLookupsReady;
      }
      const data = this.currentTurn ? [this.currentTurn] : [];
      return Response.json(this.fault === 'duplicate_turn' ? [...data, ...data] : data);
    }
    if (operation === 'messages' && method === 'GET') {
      const turnId = url.searchParams.get('turn_id')?.slice(3);
      const data = turnId ? this.rows.filter((row) => row.turn_id === turnId) : this.rows;
      return Response.json(data);
    }
    if (operation === 'reserve_conversation_turn_v2') {
      assert.ok(body);
      if (this.currentTurn && this.currentTurn.request_fingerprint !== body.p_request_fingerprint) {
        return Response.json({ code: 'P0001', message: 'Idempotency key reused with a different conversation request' }, { status: 400 });
      }
      const claimed = this.currentTurn === null;
      if (!this.currentTurn) this.currentTurn = turn({ request_fingerprint: body.p_request_fingerprint, idempotency_key: body.p_idempotency_key });
      if (claimed && this.holdInitialClaim) {
        await this.competitorSeen;
        await this.firstClaim;
      } else if (!claimed) {
        this.competitorSeenResolve?.();
        this.heldClaimResolve?.();
      }
      const value = { reservation_claimed: claimed, turn: this.currentTurn };
      this.reservationClaims.push(claimed);
      return Response.json(this.fault === 'malformed_reservation' ? { reservation_claimed: claimed } : value);
    }
    if (operation === 'complete_conversation_turn') {
      assert.ok(body);
      assert.ok(this.currentTurn);
      const messages = body.p_messages as Array<Record<string, unknown>>;
      this.rows = messages.map((row, index) => messageRow(row.role as 'user' | 'assistant' | 'system' | 'tool', String(row.content), index, {
        tool_calls: row.toolCalls ?? null,
        tool_call_id: row.toolCallId ?? null,
        metadata: row.metadata ?? {},
      }));
      this.currentTurn = turn({
        status: 'completed', response: body.p_response, completed_at: NOW,
        request_fingerprint: body.p_request_fingerprint,
        idempotency_key: body.p_idempotency_key,
      });
      if (this.fault === 'uncertain_complete') throw new Error('synthetic response loss after commit');
      if (this.fault === 'malformed_completion') return Response.json({ status: 'completed' });
      return Response.json(this.currentTurn);
    }
    if (operation === 'release_conversation_turn') {
      const released = this.currentTurn?.status === 'in_flight';
      if (released) this.currentTurn = null;
      return Response.json(released);
    }
    if (operation === 'mark_conversation_turn_recovery_required') {
      if (!this.currentTurn || this.currentTurn.status === 'completed') return Response.json(false);
      this.currentTurn = turn({ status: 'recovery_required', recovery_reason: body?.p_recovery_reason });
      return Response.json(true);
    }
    return Response.json({ code: 'PGRST202', message: 'unexpected endpoint' }, { status: 404 });
  };
}

function store(backend: MockRpcBackend, timeoutMs = 100): SupabaseConversationStore {
  return new SupabaseConversationStore(CONFIG, backend.fetch, { timeoutMs });
}

function completedBackend(
  response: Record<string, unknown> = { sessionId: CONVERSATION, message: 'Persisted answer.' },
  rows: ReturnType<typeof messageRow>[] = [
    messageRow('user', 'Persisted question.', 0),
    messageRow('assistant', 'Persisted answer.', 1),
  ],
): MockRpcBackend {
  const backend = new MockRpcBackend();
  backend.currentTurn = turn({ status: 'completed', response, completed_at: NOW });
  backend.rows = rows;
  return backend;
}

async function rejectsKind(label: string, promise: Promise<unknown>, kind: ConversationStoreError['kind']): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof ConversationStoreError && error.kind === kind, label);
}

let passed = 0;
async function test(label: string, run: () => Promise<void>): Promise<void> {
  await run();
  passed++;
  console.log(`PASS ${label}`);
}

await test('claims a new reservation and reports a duplicate in-flight reservation', async () => {
  const backend = new MockRpcBackend();
  const client = store(backend);
  assert.deepEqual(await client.reserveTurn(AGENCY, CONVERSATION, KEY, FINGERPRINT), { state: 'reserved' });
  assert.deepEqual(await client.reserveTurn(AGENCY, CONVERSATION, KEY, FINGERPRINT), { state: 'in_flight' });
  assert.equal(backend.calls.filter((call) => call.operation === 'reserve_conversation_turn_v2').length, 2);
  const rpc = backend.calls.find((call) => call.operation === 'reserve_conversation_turn_v2');
  assert.deepEqual(Object.keys(rpc?.body ?? {}).sort(), ['p_conversation_id', 'p_idempotency_key', 'p_request_fingerprint']);
  assert.equal(rpc?.apikey, CONFIG.serviceRoleKey);
  assert.equal(rpc?.authorization, null, 'new-format secret keys are not sent as bearer tokens');
});

await test('maps completed replay and persists/maps user and assistant messages through RPC', async () => {
  const backend = new MockRpcBackend();
  const client = store(backend);
  await client.reserveTurn(AGENCY, CONVERSATION, KEY, FINGERPRINT);
  const response: ChatResponse = { sessionId: CONVERSATION, message: 'A grounded answer.', leadCaptured: false };
  await client.appendTurn(AGENCY, CONVERSATION, [
    { role: 'user', content: 'Find an apartment.' },
    { role: 'assistant', content: response.message },
  ], { idempotencyKey: KEY, requestFingerprint: FINGERPRINT, response });
  const replay = await client.reserveTurn(AGENCY, CONVERSATION, KEY, FINGERPRINT);
  assert.equal(replay.state, 'completed');
  if (replay.state !== 'completed') throw new Error('Expected completed replay.');
  assert.deepEqual(replay.turn.messages.map((message) => [message.role, message.content]), [
    ['user', 'Find an apartment.'], ['assistant', response.message],
  ]);
  assert.equal(replay.turn.response?.message, response.message);
  assert.equal(backend.calls.some((call) => call.operation === 'messages' && call.method === 'POST'), false);
  assert.equal(backend.calls.some((call) => call.operation === 'complete_conversation_turn'), true);
});

await test('round-trips validated structured response metadata for an assistant message', async () => {
  const backend = new MockRpcBackend();
  const client = store(backend);
  const structuredResponse = { version: 'chat_response@1' as const, blocks: [] as import('../src/types/chat-response.ts').StructuredChatResponse['blocks'] };
  await client.reserveTurn(AGENCY, CONVERSATION, KEY, FINGERPRINT);
  const response: ChatResponse = { sessionId: CONVERSATION, message: 'Hello!', structuredResponse };
  await client.appendTurn(AGENCY, CONVERSATION, [
    { role: 'user', content: 'Hello.' },
    { role: 'assistant', content: response.message, metadata: { structuredResponse } },
  ], { idempotencyKey: KEY, requestFingerprint: FINGERPRINT, response });
  const history = await client.getHistory(AGENCY, CONVERSATION);
  assert.deepEqual(history[1]?.metadata?.structuredResponse, structuredResponse);
});

await test('rejects a malformed completion RPC result after a possible commit', async () => {
  const backend = new MockRpcBackend();
  const client = store(backend);
  await client.reserveTurn(AGENCY, CONVERSATION, KEY, FINGERPRINT);
  backend.fault = 'malformed_completion';
  await rejectsKind('malformed completion row', client.appendTurn(AGENCY, CONVERSATION, [
    { role: 'user', content: 'Question' }, { role: 'assistant', content: 'Answer' },
  ], { idempotencyKey: KEY, requestFingerprint: FINGERPRINT, response: { sessionId: CONVERSATION, message: 'Answer' } }), 'protocol');
  assert.equal(backend.calls.filter((call) => call.operation === 'complete_conversation_turn').length, 1);
});

await test('round-trips tool calls and tool names through the existing messages columns', async () => {
  const backend = new MockRpcBackend();
  const client = store(backend);
  await client.reserveTurn(AGENCY, CONVERSATION, KEY, FINGERPRINT);
  const messages = [
    { role: 'user' as const, content: 'Search for an apartment.' },
    { role: 'assistant' as const, content: '', toolCalls: [{ id: 'call-1', name: 'search_properties', arguments: { city: 'Istanbul' } }] },
    { role: 'tool' as const, content: '{"properties":[]}', toolCallId: 'call-1', name: 'search_properties' },
    { role: 'assistant' as const, content: 'No matching demo listings were found.' },
  ];
  const response: ChatResponse = { sessionId: CONVERSATION, message: messages[3].content };
  await client.appendTurn(AGENCY, CONVERSATION, messages, { idempotencyKey: KEY, requestFingerprint: FINGERPRINT, response });
  const history = await client.getHistory(AGENCY, CONVERSATION);
  assert.equal(history[1].toolCalls?.[0]?.name, 'search_properties');
  assert.equal(history[2].toolCallId, 'call-1');
  assert.equal(history[2].name, 'search_properties');
});

await test('returns fingerprint mismatch for the migration-defined conflict and does not mutate', async () => {
  const backend = new MockRpcBackend();
  const client = store(backend);
  await client.reserveTurn(AGENCY, CONVERSATION, KEY, FINGERPRINT);
  const before = JSON.stringify(backend.currentTurn);
  assert.deepEqual(await client.reserveTurn(AGENCY, CONVERSATION, KEY, 'b'.repeat(64)), { state: 'mismatch' });
  assert.equal(JSON.stringify(backend.currentTurn), before);
});

await test('rejects wrong agency, malformed identities and mismatched returned identities before use', async () => {
  const backend = new MockRpcBackend();
  const client = store(backend);
  await rejectsKind('agency mismatch', client.getHistory('another-agency', CONVERSATION), 'identity');
  await rejectsKind('invalid UUID', client.reserveTurn(AGENCY, 'not-a-uuid', KEY, FINGERPRINT), 'invalid_input');
  backend.currentTurn = turn({ conversation_id: '99999999-9999-4999-8999-999999999999' });
  await rejectsKind('mismatched database identity', client.findTurnByIdempotencyKey(AGENCY, CONVERSATION, KEY), 'protocol');
  assert.equal(backend.calls.filter((call) => call.operation === 'reserve_conversation_turn_v2').length, 0);
});

await test('rejects malformed RPC payloads and duplicate turn rows', async () => {
  const malformed = new MockRpcBackend();
  malformed.fault = 'malformed_reservation';
  await rejectsKind('malformed reservation', store(malformed).reserveTurn(AGENCY, CONVERSATION, KEY, FINGERPRINT), 'protocol');
  const duplicate = new MockRpcBackend();
  duplicate.currentTurn = turn();
  duplicate.fault = 'duplicate_turn';
  await rejectsKind('duplicate rows', store(duplicate).findTurnByIdempotencyKey(AGENCY, CONVERSATION, KEY), 'protocol');
});

await test('rejects completed replay responses with empty or whitespace-only messages', async () => {
  for (const message of ['', '   ']) {
    const backend = completedBackend({ sessionId: CONVERSATION, message });
    await rejectsKind(`empty response message ${JSON.stringify(message)}`,
      store(backend).findTurnByIdempotencyKey(AGENCY, CONVERSATION, KEY), 'protocol');
  }
});

await test('rejects a completed response that disagrees with the final persisted assistant message', async () => {
  const backend = completedBackend({ sessionId: CONVERSATION, message: 'Different response.' });
  await rejectsKind('response/message mismatch',
    store(backend).findTurnByIdempotencyKey(AGENCY, CONVERSATION, KEY), 'protocol');
});

await test('rejects replay messages from the wrong conversation or turn', async () => {
  const wrongConversation = completedBackend(undefined, [
    messageRow('user', 'Persisted question.', 0, { conversation_id: '99999999-9999-4999-8999-999999999999' }),
    messageRow('assistant', 'Persisted answer.', 1),
  ]);
  await rejectsKind('wrong conversation id',
    store(wrongConversation).findTurnByIdempotencyKey(AGENCY, CONVERSATION, KEY), 'protocol');

  const wrongTurn = completedBackend(undefined, [
    messageRow('user', 'Persisted question.', 0, { turn_id: '99999999-9999-4999-8999-999999999999' }),
    messageRow('assistant', 'Persisted answer.', 1),
  ]);
  await rejectsKind('wrong turn id',
    store(wrongTurn).findTurnByIdempotencyKey(AGENCY, CONVERSATION, KEY), 'protocol');
});

await test('rejects missing, duplicated, and out-of-order completed replay messages', async () => {
  const missing = completedBackend(undefined, [messageRow('user', 'Only one message.', 0)]);
  await rejectsKind('missing final message',
    store(missing).findTurnByIdempotencyKey(AGENCY, CONVERSATION, KEY), 'protocol');

  const duplicate = completedBackend(undefined, [
    messageRow('user', 'Persisted question.', 0),
    messageRow('assistant', 'Persisted answer.', 1, { id: '88888888-8888-4888-8888-000000000001' }),
  ]);
  await rejectsKind('duplicated message id',
    store(duplicate).findTurnByIdempotencyKey(AGENCY, CONVERSATION, KEY), 'protocol');

  const outOfOrder = completedBackend(undefined, [
    messageRow('assistant', 'Persisted answer.', 1),
    messageRow('user', 'Persisted question.', 0),
  ]);
  await rejectsKind('out-of-order ordinals',
    store(outOfOrder).findTurnByIdempotencyKey(AGENCY, CONVERSATION, KEY), 'protocol');
});

await test('fails safely on network, timeout, HTTP, and invalid JSON responses', async () => {
  const cases: Array<{ fault: MockRpcBackend['fault']; kind: ConversationStoreError['kind'] }> = [
    { fault: 'network', kind: 'network' }, { fault: 'timeout', kind: 'timeout' },
    { fault: 'http', kind: 'http' }, { fault: 'invalid_json', kind: 'protocol' },
  ];
  for (const item of cases) {
    const backend = new MockRpcBackend();
    backend.fault = item.fault;
    await rejectsKind(item.fault, store(backend, 10).reserveTurn(AGENCY, CONVERSATION, KEY, FINGERPRINT), item.kind);
  }
});

await test('release and recovery use their RPCs and strictly validate booleans', async () => {
  const backend = new MockRpcBackend();
  const client = store(backend);
  await client.reserveTurn(AGENCY, CONVERSATION, KEY, FINGERPRINT);
  assert.equal(await client.releaseTurn(AGENCY, CONVERSATION, KEY, FINGERPRINT), true);
  assert.equal(await client.reserveTurn(AGENCY, CONVERSATION, KEY, FINGERPRINT).then((result) => result.state), 'reserved');
  await client.markTurnRecoveryRequired(AGENCY, CONVERSATION, KEY, FINGERPRINT, 'External result uncertain');
  const state = await client.findTurnByIdempotencyKey(AGENCY, CONVERSATION, KEY);
  assert.equal(state?.status, 'recovery_required');
  assert.equal(state?.recoveryReason, 'External result uncertain');
  assert.deepEqual(backend.calls.filter((call) => call.method === 'POST').map((call) => call.operation), [
    'reserve_conversation_turn_v2', 'release_conversation_turn', 'reserve_conversation_turn_v2',
    'mark_conversation_turn_recovery_required',
  ]);
});

await test('does not retry any mutation after an uncertain RPC outcome', async () => {
  const backend = new MockRpcBackend();
  backend.fault = 'network';
  const client = store(backend);
  await rejectsKind('uncertain reservation', client.reserveTurn(AGENCY, CONVERSATION, KEY, FINGERPRINT), 'network');
  assert.equal(backend.calls.filter((call) => call.operation === 'reserve_conversation_turn_v2').length, 1);
});

function demoContext(): TenantContext {
  return {
    agency: {
      id: AGENCY, slug: 'uqabai-demo-agency', name: 'UqabAI Demo Agency', verifiedDomains: [], status: 'active',
      rateLimitRpm: 60, monthlyMessageQuota: 0, currentMonthMessageCount: 0, timezone: 'Europe/Istanbul',
    },
    resolvedAt: new Date(NOW),
  };
}

function mockServices() {
  return {
    propertyService: {
      searchProperties: async () => ({ properties: [], total: 0, page: 1, limit: 10, totalPages: 0 }),
      getPropertyById: async () => null,
    },
    leadService: {
      qualifyLead: async () => ({ leadId: 'lead', qualificationStatus: 'unqualified' as const, isNewLead: false, savedCriteria: {} }),
      captureLead: async () => { throw new Error('unused'); },
      getLeadById: async () => null,
    },
    appointmentService: {
      findAvailableSlots: async () => [],
      bookViewing: async () => { throw new Error('unused'); },
      rescheduleViewing: async () => { throw new Error('unused'); },
      confirmViewing: async () => { throw new Error('unused'); },
      cancelViewing: async () => { throw new Error('unused'); },
      getActiveSchedules: async () => [],
      getAppointmentById: async () => null,
    },
  };
}

function chatService(backend: MockRpcBackend, provider: MockAIProvider): ChatService {
  return new ChatService({
    requireAgencySettings: false,
    aiEngine: createAIEngine(provider, mockServices()),
    conversationStore: store(backend),
    turnMutex: new TurnMutex(),
    idempotencyManager: new InMemoryIdempotencyManager<ChatResponse>(),
  });
}

await test('ChatService timing logs use opaque IDs, fixed fields, and redact request data', async () => {
  const backend = new MockRpcBackend();
  const provider = new MockAIProvider().enqueue({ role: 'assistant', content: 'Safe reply.', finishReason: 'stop' });
  const service = chatService(backend, provider);
  const originalInfo = console.info;
  const records: Array<{ label: unknown; fields: unknown }> = [];
  console.info = (...args: unknown[]) => { records.push({ label: args[0], fields: args[1] }); };
  try {
    await service.processChat(demoContext(), { embedToken: 'visitor-token-secret', sessionId: CONVERSATION, message: 'PRIVATE VISITOR MESSAGE private@example.test' }, {
      conversationId: CONVERSATION, idempotencyKey: KEY,
    });
  } finally { console.info = originalInfo; }
  const allowedStages = new Set(['idempotency_initial_lookup', 'mutex_wait', 'idempotency_post_mutex_lookup', 'turn_reservation', 'conversation_history', 'ai_engine', 'conversation_persistence', 'idempotency_completion', 'chat_service_total']);
  const allowedOutcomes = new Set(['success', 'operation_failed', 'CONFLICT']);
  assert(records.length > 0);
  for (const record of records) {
    assert.equal(record.label, '[chat-service] timing');
    const fields = record.fields as Record<string, unknown>;
    assert.deepEqual(Object.keys(fields).sort(), ['elapsedMs', 'outcome', 'requestId', 'stage']);
    assert.match(String(fields.requestId), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    assert(allowedStages.has(String(fields.stage)));
    assert(allowedOutcomes.has(String(fields.outcome)));
    assert.equal(typeof fields.elapsedMs, 'number');
  }
  assert(records.some((record) => (record.fields as Record<string, unknown>).stage === 'mutex_wait'));
  const output = JSON.stringify(records);
  for (const secret of ['PRIVATE VISITOR MESSAGE', 'private@example.test', 'visitor-token-secret', CONVERSATION, KEY, 'sb_secret_test-only-secret']) assert(!output.includes(secret));
});

await test('ChatService logs safe failed stages and continues when its timing logger throws', async () => {
  const failedBackend = new MockRpcBackend();
  failedBackend.fault = 'network';
  const failureRecords: Array<Record<string, unknown>> = [];
  const originalInfo = console.info;
  console.info = (...args: unknown[]) => { if (args[1] && typeof args[1] === 'object') failureRecords.push(args[1] as Record<string, unknown>); };
  try {
    await assert.rejects(chatService(failedBackend, new MockAIProvider()).processChat(demoContext(), {
      embedToken: 'demo', sessionId: CONVERSATION, message: 'private failure message',
    }, { conversationId: CONVERSATION, idempotencyKey: KEY }));
  } finally { console.info = originalInfo; }
  assert(failureRecords.some((record) => record.stage === 'idempotency_initial_lookup' && record.outcome === 'operation_failed'));
  const throwingBackend = new MockRpcBackend();
  const provider = new MockAIProvider().enqueue({ role: 'assistant', content: 'Still completed.', finishReason: 'stop' });
  console.info = () => { throw new Error('diagnostic sink unavailable'); };
  try {
    const response = await chatService(throwingBackend, provider).processChat(demoContext(), {
      embedToken: 'demo', sessionId: CONVERSATION, message: 'safe test message',
    }, { conversationId: CONVERSATION, idempotencyKey: KEY });
    assert.equal(response.message, 'I couldn’t verify that information right now. Please try again or ask me to check the agency catalog.');
  } finally { console.info = originalInfo; }
});

await test('two ChatService/store instances produce one claim and one conflict; loser skips the AI provider', async () => {
  const backend = new MockRpcBackend();
  backend.holdInitialClaim = true;
  const winnerProvider = new MockAIProvider().enqueue({ role: 'assistant', content: 'One response.', finishReason: 'stop' });
  const loserProvider = new MockAIProvider().enqueue({ role: 'assistant', content: 'Must not run.', finishReason: 'stop' });
  const request = { embedToken: 'demo-identifier', sessionId: CONVERSATION, message: 'Hello' };
  const options = { conversationId: CONVERSATION, idempotencyKey: KEY };
  const first = chatService(backend, winnerProvider).processChat(demoContext(), request, options);
  const second = chatService(backend, loserProvider).processChat(demoContext(), request, options);
  const results = await Promise.allSettled([first, second]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  const failure = results.find((result) => result.status === 'rejected');
  assert.ok(failure?.status === 'rejected' && failure.reason instanceof AppError && failure.reason.statusCode === 409);
  const claims = backend.calls.filter((call) => call.operation === 'reserve_conversation_turn_v2');
  assert.equal(claims.length, 2);
  assert.deepEqual([...backend.reservationClaims].sort(), [false, true]);
  assert.equal(winnerProvider.calls.length + loserProvider.calls.length, 1, 'loser never reaches provider');
  const failedIndex = results.findIndex((result) => result.status === 'rejected');
  const providers = [winnerProvider, loserProvider];
  assert.equal(providers[failedIndex].calls.length, 0, 'request rejected by reservation never invokes its AI provider');
  assert.equal(providers[1 - failedIndex].calls.length, 1, 'only the request that claimed the reservation invokes AI');
});

await test('uncertain completion never returns success and a committed replay does not rerun the provider', async () => {
  const backend = new MockRpcBackend();
  const provider = new MockAIProvider().enqueue({ role: 'assistant', content: 'Persisted once.', finishReason: 'stop' });
  backend.fault = 'uncertain_complete';
  const service = chatService(backend, provider);
  const request = { embedToken: 'demo-identifier', sessionId: CONVERSATION, message: 'Please answer' };
  const options = { conversationId: CONVERSATION, idempotencyKey: KEY };
  await assert.rejects(service.processChat(demoContext(), request, options), (error: unknown) => error instanceof AppError && error.statusCode >= 500);
  assert.equal(provider.calls.length, 1);
  backend.fault = 'none';
  const replay = await chatService(backend, new MockAIProvider()).processChat(demoContext(), request, options);
  assert.equal(replay.message, 'I couldn’t verify that information right now. Please try again or ask me to check the agency catalog.');
  assert.equal(provider.calls.length, 1, 'durable completed replay bypasses a second AI execution');
  assert.equal(backend.calls.filter((call) => call.operation === 'complete_conversation_turn').length, 1);
});

console.log(`\n${passed} demo conversation store tests passed.`);
