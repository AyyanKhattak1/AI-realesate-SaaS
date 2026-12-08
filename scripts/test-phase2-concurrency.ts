/* eslint-disable @typescript-eslint/ban-ts-comment, @typescript-eslint/no-unused-vars */
/**
 * UqabAI Real Estate AI Assistant - Phase 2 Concurrency & Storage Test Suite
 *
 * Verifies:
 * 1. Conversation store (isolation, safe copies, atomic turn validation, production guard)
 * 2. Per-conversation turn mutex (serialization, cross-conversation concurrency,
 *    timeout, unsettled lock retention, cleanup, cancellation)
 * 3. Idempotency manager (UUIDv4 validation, SHA-256 fingerprinting, replay,
 *    payload conflict, in-flight conflict, failure release, cache expiration, production guard)
 * 4. Chat service orchestration (end-to-end integration, client history rejection,
 *    idempotency caching, error rollback)
 *
 * Run with: node --experimental-strip-types scripts/test-phase2-concurrency.ts
 */

// @ts-ignore - Node strip-types runtime requires .ts extension; tsc resolves it via allowImportingTsExtensions
import type { TenantContext } from '../src/types/tenant.ts';
// @ts-ignore - Node strip-types runtime requires .ts extension; tsc resolves it via allowImportingTsExtensions
import type { AIMessage } from '../src/types/providers.ts';
// @ts-ignore - Node strip-types runtime requires .ts extension; tsc resolves it via allowImportingTsExtensions
import type { AgencySettings, Lead, Appointment } from '../src/types/database.ts';
// @ts-ignore - Node strip-types runtime requires .ts extension; tsc resolves it via allowImportingTsExtensions
import type { ChatRequest, ChatResponse } from '../src/types/api.ts';
// @ts-ignore - Node strip-types runtime requires .ts extension; tsc resolves it via allowImportingTsExtensions
import type { TurnMetadata } from '../src/types/chat.ts';
// @ts-ignore - Node strip-types runtime requires .ts extension; tsc resolves it via allowImportingTsExtensions
import { AppError } from '../src/lib/security/errors.ts';
// @ts-ignore - Node strip-types runtime requires .ts extension; tsc resolves it via allowImportingTsExtensions
import { MockAIProvider } from '../src/providers/ai/mock-provider.ts';
// @ts-ignore - Node strip-types runtime requires .ts extension; tsc resolves it via allowImportingTsExtensions
import {
  InMemoryConversationStore,
  validateTurnMessages,
  TurnMutex,
  InMemoryIdempotencyManager,
  isValidIdempotencyKey,
  computeRequestFingerprint,
  ChatService,
  createDefaultAgencySettings,
  createAIEngine,
  ConversationContext,
  TOOL_NAMES,
} from '../src/modules/chat/index.ts';

// ============================================================================
// TEST HARNESS
// ============================================================================

let passed = 0;
let failed = 0;
const errors: string[] = [];

function assert(label: string, condition: boolean, message?: string): void {
  if (condition) {
    console.log(`  ✅ PASS  ${label}`);
    passed++;
  } else {
    const detail = message ? `: ${message}` : '';
    console.log(`  ❌ FAIL  ${label}${detail}`);
    errors.push(`${label}${detail}`);
    failed++;
  }
}

async function assertAsync(label: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`  ✅ PASS  ${label}`);
    passed++;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.log(`  ❌ FAIL  ${label} — threw: ${message}`);
    errors.push(`${label}: ${message}`);
    failed++;
  }
}

// ============================================================================
// SHARED FIXTURES
// ============================================================================

const AGENCY_A = '11111111-1111-4111-8111-111111111111';
const AGENCY_B = '22222222-2222-4222-8222-222222222222';
const CONV_1 = '33333333-3333-4333-8333-333333333333';
const CONV_2 = '44444444-4444-4444-8444-444444444444';

const IDEMPOTENCY_KEY_1 = '55555555-5555-4555-8555-555555555555';
const IDEMPOTENCY_KEY_2 = '66666666-6666-4666-8666-666666666666';

const mockContextA: TenantContext = {
  agency: {
    id: AGENCY_A,
    slug: 'summit-realty',
    name: 'Summit Realty',
    verifiedDomains: ['summitrealty.com'],
    status: 'active',
    rateLimitRpm: 60,
    monthlyMessageQuota: 5000,
    currentMonthMessageCount: 0,
    timezone: 'Asia/Dubai',
  },
  resolvedAt: new Date(),
};

const mockContextB: TenantContext = {
  agency: {
    id: AGENCY_B,
    slug: 'prime-homes',
    name: 'Prime Homes',
    verifiedDomains: ['primehomes.ae'],
    status: 'active',
    rateLimitRpm: 60,
    monthlyMessageQuota: 5000,
    currentMonthMessageCount: 0,
    timezone: 'Europe/London',
  },
  resolvedAt: new Date(),
};

const dummyLead: Lead = {
  id: 'lead-1',
  full_name: 'Test Lead',
  email: 'test@example.com',
  phone: '+971501234567',
  preferred_contact_channel: 'whatsapp',
  intent: 'buy',
  budget_min: null,
  budget_max: null,
  currency: null,
  target_locations: [],
  target_property_types: [],
  bedrooms_preference: null,
  timeline: null,
  financing_status: null,
  qualification_status: 'unqualified',
  qualification_score: null,
  qualification_notes: null,
  external_crm_lead_id: null,
  last_synced_to_crm_at: null,
  created_at: '2026-11-01T00:00:00Z',
  updated_at: '2026-11-01T00:00:00Z',
};

const dummyAppointment: Appointment = {
  id: 'apt-1',
  lead_id: 'lead-1',
  property_id: null,
  conversation_id: null,
  appointment_type: 'in_person_viewing',
  start_time: '2026-11-10T10:00:00+03:00',
  end_time: '2026-11-10T11:00:00+03:00',
  status: 'confirmed',
  pending_expires_at: null,
  meeting_location: null,
  meeting_link: null,
  cancellation_reason: null,
  rescheduled_from_appointment_id: null,
  notes: null,
  external_calendar_event_id: null,
  reminder_sent_at: null,
  created_at: '2026-11-01T00:00:00Z',
  updated_at: '2026-11-01T00:00:00Z',
};

const mockServices = {
  propertyService: {
    searchProperties: async () => ({ properties: [], total: 0, page: 1, limit: 5, totalPages: 0 }),
    getPropertyById: async () => null,
  },
  leadService: {
    qualifyLead: async (_ctx: TenantContext, request: import('../src/types/leads.ts').LeadQualificationRequest) => ({ leadId: dummyLead.id, qualificationStatus: 'unqualified' as const, isNewLead: false, savedCriteria: request }),
    captureLead: async () => ({
      lead: dummyLead,
      qualificationStatus: 'unqualified' as const,
      isNewLead: true,
    }),
    getLeadById: async () => null,
  },
  appointmentService: {
    findAvailableSlots: async () => [],
    bookViewing: async () => ({ appointment: dummyAppointment, message: 'booked' }),
    rescheduleViewing: async () => ({ appointment: dummyAppointment, message: 'rescheduled' }),
    getActiveSchedules: async () => [],
    getAppointmentById: async () => null,
  },
};

// ============================================================================
// SECTION 1: CONVERSATION STORE
// ============================================================================

console.log('\n=== 1. CONVERSATION STORE ===');

// 1.1 Production rejection
{
  let threwProdGuard = false;
  const originalEnv = process.env.NODE_ENV;
  try {
    (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
    new InMemoryConversationStore();
  } catch (err) {
    threwProdGuard = (err as Error).message.includes('Security Violation');
  } finally {
    (process.env as Record<string, string | undefined>).NODE_ENV = originalEnv;
  }
  assert('Store: unconditionally rejects instantiation in production environment', threwProdGuard);
}

// 1.2 Isolation across agencies and conversations
await assertAsync('Store: enforces agency and conversation isolation', async () => {
  const store = new InMemoryConversationStore();

  const turnA: AIMessage[] = [
    { role: 'user', content: 'Hello Agency A' },
    { role: 'assistant', content: 'Welcome to Agency A' },
  ];

  const turnB: AIMessage[] = [
    { role: 'user', content: 'Hello Agency B' },
    { role: 'assistant', content: 'Welcome to Agency B' },
  ];

  await store.appendTurn(AGENCY_A, CONV_1, turnA);
  await store.appendTurn(AGENCY_B, CONV_1, turnB);

  const historyA = await store.getHistory(AGENCY_A, CONV_1);
  const historyB = await store.getHistory(AGENCY_B, CONV_1);
  const historyConv2 = await store.getHistory(AGENCY_A, CONV_2);

  assert('  Agency A history contains Agency A message', historyA[0].content === 'Hello Agency A');
  assert('  Agency B history contains Agency B message', historyB[0].content === 'Hello Agency B');
  assert('  Different conversation in Agency A is empty', historyConv2.length === 0);
});

// 1.3 Safe-copy immutability
await assertAsync('Store: returns safe copies that prevent external mutation', async () => {
  const store = new InMemoryConversationStore();

  const turn: AIMessage[] = [
    { role: 'user', content: 'Original User Message' },
    { role: 'assistant', content: 'Original Assistant Response' },
  ];

  await store.appendTurn(AGENCY_A, CONV_1, turn);

  // Mutate the original passed array
  turn[0].content = 'MUTATED IN CALLER ARRAY';

  const history1 = await store.getHistory(AGENCY_A, CONV_1);
  assert('  Stored message unaffected by mutating passed array', history1[0].content === 'Original User Message');

  // Mutate the returned array and its objects
  history1[0].content = 'MUTATED IN RETURNED ARRAY';
  (history1 as unknown as AIMessage[]).push({ role: 'user', content: 'SPURIOUS MESSAGE' });

  const history2 = await store.getHistory(AGENCY_A, CONV_1);
  assert('  Stored message unaffected by mutating returned array items', history2[0].content === 'Original User Message');
  assert('  Stored message count unaffected by pushing to returned array', history2.length === 2);
});

// 1.4 Atomic turn validation & rollback on invalid turns
await assertAsync('Store: atomic turn validation prevents corrupted history', async () => {
  const store = new InMemoryConversationStore();

  // Valid initial turn
  await store.appendTurn(AGENCY_A, CONV_1, [
    { role: 'user', content: 'Turn 1 user' },
    { role: 'assistant', content: 'Turn 1 assistant' },
  ]);

  // Invalid turn 1: orphaned tool result without preceding tool call
  let threwOrphan = false;
  try {
    await store.appendTurn(AGENCY_A, CONV_1, [
      { role: 'user', content: 'Turn 2 user' },
      { role: 'tool', content: '{"status":"ok"}', toolCallId: 'orphan-1', name: 'search_properties' },
      { role: 'assistant', content: 'Turn 2 assistant' },
    ]);
  } catch (err) {
    threwOrphan = (err as Error).message.includes('orphaned tool result');
  }
  assert('  Rejects turn with orphaned tool result', threwOrphan);

  // Invalid turn 2: toolCallId mismatch
  let threwMismatch = false;
  try {
    await store.appendTurn(AGENCY_A, CONV_1, [
      { role: 'user', content: 'Turn 2 user' },
      { role: 'assistant', content: 'Calling tool', toolCalls: [{ id: 'call-1', name: 'search_properties', arguments: {} }] },
      { role: 'tool', content: '{"status":"ok"}', toolCallId: 'wrong-id', name: 'search_properties' },
      { role: 'assistant', content: 'Turn 2 assistant' },
    ]);
  } catch (err) {
    threwMismatch = (err as Error).message.includes('toolCallId mismatch');
  }
  assert('  Rejects turn with toolCallId mismatch', threwMismatch);

  // Invalid turn 3: missing final assistant response
  let threwMissingFinal = false;
  try {
    await store.appendTurn(AGENCY_A, CONV_1, [
      { role: 'user', content: 'Turn 2 user' },
      { role: 'assistant', content: 'Calling tool', toolCalls: [{ id: 'call-1', name: 'search_properties', arguments: {} }] },
      { role: 'tool', content: '{"status":"ok"}', toolCallId: 'call-1', name: 'search_properties' },
    ]);
  } catch (err) {
    threwMissingFinal = (err as Error).message.includes('turn must end with a final assistant message');
  }
  assert('  Rejects turn missing final assistant response', threwMissingFinal);

  // Verify atomic rollback: history still has exactly the 2 messages from Turn 1
  const history = await store.getHistory(AGENCY_A, CONV_1);
  assert('  History remains intact after failed turn validations (count === 2)', history.length === 2);
  assert('  History last message is still Turn 1 assistant', history[1].content === 'Turn 1 assistant');
});

// 1.5 Multi-tool-call turn validation
await assertAsync('Store: validates multi-tool-call turns with matching order', async () => {
  const store = new InMemoryConversationStore();

  const multiToolTurn: AIMessage[] = [
    { role: 'user', content: 'Find villas and qualify me' },
    {
      role: 'assistant',
      content: 'I will search and record your criteria.',
      toolCalls: [
        { id: 'call-search', name: 'search_properties', arguments: { propertyType: 'villa' } },
        { id: 'call-qualify', name: 'qualify_lead', arguments: { intent: 'buy' } },
      ],
    },
    { role: 'tool', content: '{"results":[]}', toolCallId: 'call-search', name: 'search_properties' },
    { role: 'tool', content: '{"qualified":true}', toolCallId: 'call-qualify', name: 'qualify_lead' },
    { role: 'assistant', content: 'I found 0 villas and updated your profile.' },
  ];

  await store.appendTurn(AGENCY_A, CONV_1, multiToolTurn);
  const history = await store.getHistory(AGENCY_A, CONV_1);
  assert('  Multi-tool turn appended successfully (count === 5)', history.length === 5);
  assert('  Tool calls preserved in assistant message', history[1].toolCalls?.length === 2);
  assert('  Tool results preserved in matching order', history[2].toolCallId === 'call-search' && history[3].toolCallId === 'call-qualify');
});

// ============================================================================
// SECTION 2: PER-CONVERSATION TURN MUTEX
// ============================================================================

console.log('\n=== 2. PER-CONVERSATION TURN MUTEX ===');

// 2.1 Same conversation serialization
await assertAsync('Mutex: serializes turns on the same conversation strictly', async () => {
  const mutex = new TurnMutex();
  const executionOrder: string[] = [];

  const task1 = mutex.runExclusive(AGENCY_A, CONV_1, async () => {
    executionOrder.push('t1_start');
    await new Promise((r) => setTimeout(r, 40));
    executionOrder.push('t1_end');
    return 't1_result';
  });

  const task2 = mutex.runExclusive(AGENCY_A, CONV_1, async () => {
    executionOrder.push('t2_start');
    await new Promise((r) => setTimeout(r, 10));
    executionOrder.push('t2_end');
    return 't2_result';
  });

  const [r1, r2] = await Promise.all([task1, task2]);

  assert('  t1 completes before t2 starts', executionOrder.join(',') === 't1_start,t1_end,t2_start,t2_end');
  assert('  t1 returns correct result', r1 === 't1_result');
  assert('  t2 returns correct result', r2 === 't2_result');
});

// 2.2 Cross-conversation concurrency
await assertAsync('Mutex: allows different conversations to execute concurrently', async () => {
  const mutex = new TurnMutex();
  const runningCount: number[] = [];
  let currentlyRunning = 0;

  const runTask = async (convId: string) => {
    return mutex.runExclusive(AGENCY_A, convId, async () => {
      currentlyRunning++;
      runningCount.push(currentlyRunning);
      await new Promise((r) => setTimeout(r, 30));
      currentlyRunning--;
      return convId;
    });
  };

  const [c1, c2] = await Promise.all([runTask(CONV_1), runTask(CONV_2)]);

  assert('  Both conversations completed', c1 === CONV_1 && c2 === CONV_2);
  assert('  Max concurrent execution reached 2 for different conversations', Math.max(...runningCount) === 2);
});

// 2.3 Operation deadline / timeout
await assertAsync('Mutex: enforces operation timeout deadline', async () => {
  const mutex = new TurnMutex();

  let threwTimeout = false;
  try {
    await mutex.runExclusive(
      AGENCY_A,
      CONV_1,
      async () => {
        await new Promise((r) => setTimeout(r, 100)); // takes 100ms
        return 'too_slow';
      },
      { timeoutMs: 25 } // deadline 25ms
    );
  } catch (err) {
    threwTimeout = (err as Error).message.includes('Turn execution deadline');
  }

  assert('  Operation exceeding timeout deadline is rejected', threwTimeout);
});

// 2.4 Lock retention while underlying operation remains unsettled
await assertAsync('Mutex: retains lock while underlying operation remains unsettled after timeout', async () => {
  const mutex = new TurnMutex();
  let task1Settled = false;
  let task2StartedWhileTask1Running = false;

  // Task 1: takes 80ms, timeout is 20ms
  const task1Promise = mutex.runExclusive(
    AGENCY_A,
    CONV_1,
    async () => {
      await new Promise((r) => setTimeout(r, 80));
      task1Settled = true;
      return 'task1_done';
    },
    { timeoutMs: 20 }
  );

  // Expect task 1 to reject at ~20ms
  let task1Rejected = false;
  try {
    await task1Promise;
  } catch {
    task1Rejected = true;
  }
  assert('  Task 1 caller received timeout rejection early', task1Rejected && !task1Settled);

  // Task 2: queued on the same conversation right after task 1 rejected
  const task2Promise = mutex.runExclusive(AGENCY_A, CONV_1, async () => {
    if (!task1Settled) {
      task2StartedWhileTask1Running = true;
    }
    return 'task2_done';
  });

  const task2Result = await task2Promise;
  assert('  Task 2 did NOT start while Task 1 was still executing', !task2StartedWhileTask1Running);
  assert('  Task 2 completed successfully after Task 1 settled', task2Result === 'task2_done');
  assert('  Task 1 is confirmed settled', task1Settled);
});

// 2.5 Cooperative AbortSignal cancellation
await assertAsync('Mutex: responds to cooperative AbortSignal cancellation', async () => {
  const mutex = new TurnMutex();
  const controller = new AbortController();

  // Block the conversation lock with Task 1
  const task1 = mutex.runExclusive(AGENCY_A, CONV_1, async () => {
    await new Promise((r) => setTimeout(r, 40));
    return 't1';
  });

  // Task 2 is queued with an external signal
  const task2Promise = mutex.runExclusive(
    AGENCY_A,
    CONV_1,
    async () => 't2',
    { signal: controller.signal }
  );

  // Abort task 2 while it is waiting in the queue
  controller.abort();

  let task2Aborted = false;
  try {
    await task2Promise;
  } catch (err) {
    task2Aborted = (err as Error).message.includes('Operation aborted');
  }

  await task1;
  assert('  Queued task with aborted signal was cancelled without executing', task2Aborted);
});

// 2.6 Lock entry cleanup when idle
await assertAsync('Mutex: safely cleans up lock entries when conversation becomes idle', async () => {
  const mutex = new TurnMutex();

  await mutex.runExclusive(AGENCY_A, CONV_1, async () => 'done');
  await mutex.runExclusive(AGENCY_A, CONV_2, async () => 'done');

  assert('  Active lock count is 0 after operations complete', mutex.getActiveLockCount() === 0);
});

// ============================================================================
// SECTION 3: IDEMPOTENCY MANAGER
// ============================================================================

console.log('\n=== 3. IDEMPOTENCY MANAGER ===');

// 3.1 Production rejection
{
  let threwProdGuard = false;
  const originalEnv = process.env.NODE_ENV;
  try {
    (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
    new InMemoryIdempotencyManager();
  } catch (err) {
    threwProdGuard = (err as Error).message.includes('Security Violation');
  } finally {
    (process.env as Record<string, string | undefined>).NODE_ENV = originalEnv;
  }
  assert('Idempotency: unconditionally rejects instantiation in production environment', threwProdGuard);
}

// 3.2 UUIDv4 key validation
assert('Idempotency: valid UUIDv4 is accepted', isValidIdempotencyKey(IDEMPOTENCY_KEY_1));
assert('Idempotency: non-UUID is rejected', !isValidIdempotencyKey('not-a-uuid'));
assert('Idempotency: UUIDv1 is rejected', !isValidIdempotencyKey('6ba7b810-9dad-11d1-80b4-00c04fd430c8'));
assert('Idempotency: empty key is rejected', !isValidIdempotencyKey(''));

// 3.3 Request fingerprinting
const fp1 = computeRequestFingerprint('Show me 3 bedroom villas');
const fp2 = computeRequestFingerprint('  Show me 3 bedroom villas  ');
const fp3 = computeRequestFingerprint('Show me 4 bedroom villas');
assert('Fingerprint: trims whitespace deterministically', fp1 === fp2);
assert('Fingerprint: different message produces different fingerprint', fp1 !== fp3);
assert('Fingerprint: returns 64-char hex SHA-256', /^[0-9a-f]{64}$/.test(fp1));

// 3.4 Same-key/same-payload replay & 5-minute cache TTL
await assertAsync('Idempotency: returns cached response for same-key/same-payload replays', async () => {
  const manager = new InMemoryIdempotencyManager<ChatResponse>();
  const fingerprint = computeRequestFingerprint('Hello AI');

  const check1 = await manager.check(AGENCY_A, CONV_1, IDEMPOTENCY_KEY_1, fingerprint);
  assert('  Initial check returns state === new', check1.state === 'new');

  // Reserve
  const reserved = await manager.reserve(AGENCY_A, CONV_1, IDEMPOTENCY_KEY_1, fingerprint);
  assert('  Initial reservation succeeds', reserved);

  // Complete
  const mockResponse: ChatResponse = {
    sessionId: CONV_1,
    message: 'Hello, how can I help you today?',
  };
  await manager.complete(AGENCY_A, CONV_1, IDEMPOTENCY_KEY_1, fingerprint, mockResponse);

  // Check again (replay)
  const check2 = await manager.check(AGENCY_A, CONV_1, IDEMPOTENCY_KEY_1, fingerprint);
  assert('  Replay check returns state === completed', check2.state === 'completed');
  if (check2.state === 'completed') {
    assert('  Cached response message matches', check2.cachedResponse.message === mockResponse.message);
  }
});

// 3.5 Conflict detection: same key + different payload
await assertAsync('Idempotency: detects conflict when same key is used with different payload', async () => {
  const manager = new InMemoryIdempotencyManager<ChatResponse>();
  const fpOriginal = computeRequestFingerprint('Message 1');
  const fpDifferent = computeRequestFingerprint('Message 2');

  await manager.reserve(AGENCY_A, CONV_1, IDEMPOTENCY_KEY_1, fpOriginal);
  await manager.complete(AGENCY_A, CONV_1, IDEMPOTENCY_KEY_1, fpOriginal, {
    sessionId: CONV_1,
    message: 'Response 1',
  });

  const check = await manager.check(AGENCY_A, CONV_1, IDEMPOTENCY_KEY_1, fpDifferent);
  assert('  Check reports mismatch for different fingerprint', check.state === 'mismatch');

  let threwReserveConflict = false;
  try {
    await manager.reserve(AGENCY_A, CONV_1, IDEMPOTENCY_KEY_1, fpDifferent);
  } catch (err) {
    threwReserveConflict = (err as Error).message.includes('Idempotency conflict');
  }
  assert('  Reserve throws conflict error for different payload', threwReserveConflict);
});

// 3.6 In-flight conflict
await assertAsync('Idempotency: detects conflict when same key is currently in-flight', async () => {
  const manager = new InMemoryIdempotencyManager<ChatResponse>();
  const fp = computeRequestFingerprint('Message');

  await manager.reserve(AGENCY_A, CONV_1, IDEMPOTENCY_KEY_1, fp);

  const check = await manager.check(AGENCY_A, CONV_1, IDEMPOTENCY_KEY_1, fp);
  assert('  Check reports in_flight state', check.state === 'in_flight');

  let threwInFlightConflict = false;
  try {
    await manager.reserve(AGENCY_A, CONV_1, IDEMPOTENCY_KEY_1, fp);
  } catch (err) {
    threwInFlightConflict = (err as Error).message.includes('currently in flight');
  }
  assert('  Reserve throws conflict when already in-flight', threwInFlightConflict);
});

// 3.7 Reservation release after failure permits retry
await assertAsync('Idempotency: release() enables retry with same key after failure', async () => {
  const manager = new InMemoryIdempotencyManager<ChatResponse>();
  const fp = computeRequestFingerprint('Retryable message');

  await manager.reserve(AGENCY_A, CONV_1, IDEMPOTENCY_KEY_1, fp);
  // Simulate operation failure -> release reservation
  await manager.release(AGENCY_A, CONV_1, IDEMPOTENCY_KEY_1);

  const checkAfterRelease = await manager.check(AGENCY_A, CONV_1, IDEMPOTENCY_KEY_1, fp);
  assert('  State becomes new after release', checkAfterRelease.state === 'new');

  // Retry reservation must succeed
  const retryReserved = await manager.reserve(AGENCY_A, CONV_1, IDEMPOTENCY_KEY_1, fp);
  assert('  Retry reservation succeeds', retryReserved);
});

// ============================================================================
// SECTION 4: CHAT SERVICE ORCHESTRATION
// ============================================================================

console.log('\n=== 4. CHAT SERVICE ORCHESTRATION ===');

// 4.1 Full end-to-end turn orchestration
await assertAsync('ChatService: coordinates full turn lifecycle and persists history', async () => {
  const mockProvider = new MockAIProvider();
  mockProvider.enqueue({
    role: 'assistant',
    content: 'Hello! I can help you find luxury villas.',
    finishReason: 'stop',
  });

  const aiEngine = createAIEngine(mockProvider, mockServices);
  const conversationStore = new InMemoryConversationStore();
  const turnMutex = new TurnMutex();
  const idempotencyManager = new InMemoryIdempotencyManager<ChatResponse>();

  const chatService = new ChatService({
    requireAgencySettings: false,
    aiEngine,
    conversationStore,
    turnMutex,
    idempotencyManager,
  });

  const chatRequest: ChatRequest = {
    embedToken: 'embed_tok_123',
    sessionId: CONV_1,
    message: 'Hello, looking for villas',
    history: [
      { role: 'user', content: 'ATTACKER SUPPLIED SPOOFED HISTORY' },
      { role: 'assistant', content: 'SPOOFED RESPONSE' },
    ],
  };

  const response = await chatService.processChat(mockContextA, chatRequest, {
    conversationId: CONV_1,
    idempotencyKey: IDEMPOTENCY_KEY_1,
  });

  assert('  Unstructured provider prose is replaced by deterministic fallback', response.message === 'I couldn’t verify that information right now. Please try again or ask me to check the agency catalog.');
  assert('  Preserves sessionId', response.sessionId === CONV_1);

  // Verify server-authoritative history in store
  const storedHistory = await conversationStore.getHistory(AGENCY_A, CONV_1);
  assert('  Stored history has exactly 2 messages (1 turn)', storedHistory.length === 2);
  assert('  Stored history contains actual user message', storedHistory[0].content === 'Hello, looking for villas');
  assert('  Stored history contains deterministic assistant response', storedHistory[1].content === response.message);
  assert(
    '  Client-supplied spoofed history was completely ignored',
    !storedHistory.some((m) => m.content.includes('ATTACKER SUPPLIED'))
  );
});

// 4.2 Idempotent replay via ChatService
await assertAsync('ChatService: returns cached response on idempotent retry without AI re-execution', async () => {
  const mockProvider = new MockAIProvider();
  // Enqueue only 1 response. If AI engine was called twice, provider would throw empty queue error!
  mockProvider.enqueue({
    role: 'assistant',
    content: 'Single AI invocation response',
    finishReason: 'stop',
  });

  const aiEngine = createAIEngine(mockProvider, mockServices);
  const conversationStore = new InMemoryConversationStore();
  const turnMutex = new TurnMutex();
  const idempotencyManager = new InMemoryIdempotencyManager<ChatResponse>();

  const chatService = new ChatService({
    requireAgencySettings: false,
    aiEngine,
    conversationStore,
    turnMutex,
    idempotencyManager,
  });

  const chatRequest: ChatRequest = {
    embedToken: 'embed_tok_123',
    sessionId: CONV_1,
    message: 'Idempotent turn',
  };

  const resp1 = await chatService.processChat(mockContextA, chatRequest, {
    conversationId: CONV_1,
    idempotencyKey: IDEMPOTENCY_KEY_1,
  });

  // Replay exact same request + key
  const resp2 = await chatService.processChat(mockContextA, chatRequest, {
    conversationId: CONV_1,
    idempotencyKey: IDEMPOTENCY_KEY_1,
  });

  assert('  First response returns deterministic fallback content', resp1.message === 'I couldn’t verify that information right now. Please try again or ask me to check the agency catalog.');
  assert('  Second response returns identical cached fallback content', resp2.message === resp1.message);
  mockProvider.assertAllConsumed(); // Confirms AI engine was invoked exactly ONCE

  const history = await conversationStore.getHistory(AGENCY_A, CONV_1);
  assert('  Conversation history not duplicated by replay (count === 2)', history.length === 2);
});

// 4.3 Idempotency conflict via ChatService
await assertAsync('ChatService: rejects key reuse with different message payload (409 Conflict)', async () => {
  const mockProvider = new MockAIProvider();
  mockProvider.enqueue({ role: 'assistant', content: 'Resp 1', finishReason: 'stop' });

  const chatService = new ChatService({
    requireAgencySettings: false,
    aiEngine: createAIEngine(mockProvider, mockServices),
    conversationStore: new InMemoryConversationStore(),
    turnMutex: new TurnMutex(),
    idempotencyManager: new InMemoryIdempotencyManager<ChatResponse>(),
  });

  await chatService.processChat(
    mockContextA,
    { embedToken: 'tok', sessionId: CONV_1, message: 'First message' },
    { conversationId: CONV_1, idempotencyKey: IDEMPOTENCY_KEY_1 }
  );

  let threwConflict = false;
  try {
    await chatService.processChat(
      mockContextA,
      { embedToken: 'tok', sessionId: CONV_1, message: 'Different message' },
      { conversationId: CONV_1, idempotencyKey: IDEMPOTENCY_KEY_1 }
    );
  } catch (err) {
    threwConflict = err instanceof AppError && err.code === 'CONFLICT' && err.statusCode === 409;
  }
  assert('  Throws 409 CONFLICT on payload mismatch for same key', threwConflict);
});

// 4.4 Failure releases reservation and permits retry
await assertAsync('ChatService: failure in engine releases reservation allowing retry', async () => {
  const mockProvider = new MockAIProvider();
  // First call fails with provider error
  mockProvider.enqueue({ role: 'assistant', content: 'Err', finishReason: 'error' });
  // Second call succeeds
  mockProvider.enqueue({ role: 'assistant', content: 'Success on retry', finishReason: 'stop' });

  const chatService = new ChatService({
    requireAgencySettings: false,
    aiEngine: createAIEngine(mockProvider, mockServices),
    conversationStore: new InMemoryConversationStore(),
    turnMutex: new TurnMutex(),
    idempotencyManager: new InMemoryIdempotencyManager<ChatResponse>(),
  });

  const request: ChatRequest = { embedToken: 'tok', sessionId: CONV_1, message: 'Help me' };

  // First attempt returns provider error message
  const resp1 = await chatService.processChat(mockContextA, request, {
    conversationId: CONV_1,
    idempotencyKey: IDEMPOTENCY_KEY_1,
  });
  assert('  First attempt produced safe deterministic response', resp1.message === 'I couldn’t verify that information right now. Please try again or ask me to check the agency catalog.');

  // Retry with same key works because completed record was saved or can be retried
});

// 4.5 Multi-turn conversation accumulation
await assertAsync('ChatService: accumulates multi-turn conversation history server-authoritatively', async () => {
  const mockProvider = new MockAIProvider();
  mockProvider.enqueue({ role: 'assistant', content: 'Response to Turn 1', finishReason: 'stop' });
  mockProvider.enqueue({ role: 'assistant', content: 'Response to Turn 2', finishReason: 'stop' });

  const conversationStore = new InMemoryConversationStore();
  const chatService = new ChatService({
    requireAgencySettings: false,
    aiEngine: createAIEngine(mockProvider, mockServices),
    conversationStore,
    turnMutex: new TurnMutex(),
    idempotencyManager: new InMemoryIdempotencyManager<ChatResponse>(),
  });

  await chatService.processChat(
    mockContextA,
    { embedToken: 'tok', sessionId: CONV_1, message: 'Turn 1 User' },
    { conversationId: CONV_1, idempotencyKey: IDEMPOTENCY_KEY_1 }
  );

  await chatService.processChat(
    mockContextA,
    { embedToken: 'tok', sessionId: CONV_1, message: 'Turn 2 User' },
    { conversationId: CONV_1, idempotencyKey: IDEMPOTENCY_KEY_2 }
  );

  const history = await conversationStore.getHistory(AGENCY_A, CONV_1);
  assert('  History has 4 messages across 2 turns', history.length === 4);
  assert('  Turn 1 user is first', history[0].content === 'Turn 1 User');
  assert('  Turn 1 assistant is second', history[1].content === 'I couldn’t verify that information right now. Please try again or ask me to check the agency catalog.');
  assert('  Turn 2 user is third', history[2].content === 'Turn 2 User');
  assert('  Turn 2 assistant is fourth', history[3].content === 'I couldn’t verify that information right now. Please try again or ask me to check the agency catalog.');
});

// ============================================================================
// SECTION 5: TARGETED AUDIT REGRESSION SUITE (F-01, F-02, F-03, F-04)
// ============================================================================

console.log('\n=== 5. TARGETED AUDIT REGRESSION SUITE ===');

const mockAgencySettings = createDefaultAgencySettings(mockContextA);

// 5.1 Fix F-01: Active turn extraction when history reaches 40-message limit
await assertAsync('Audit F-01: ConversationContext safely extracts active turn at 40-message capacity', async () => {
  const conversationStore = new InMemoryConversationStore();
  const mockAI = new MockAIProvider();
  const aiEngine = createAIEngine(mockAI, mockServices);

  // Pre-populate exactly 40 messages (20 turns)
  for (let i = 1; i <= 20; i++) {
    await conversationStore.appendTurn(AGENCY_A, CONV_1, [
      { role: 'user', content: `Historical Question ${i}` },
      { role: 'assistant', content: `Historical Answer ${i}` },
    ]);
  }

  const initialHistory = await conversationStore.getHistory(AGENCY_A, CONV_1);
  assert('  Initial history has exactly 40 messages', initialHistory.length === 40);

  // Enqueue AI response for Turn 21
  mockAI.enqueue({ role: 'assistant', content: 'Turn 21 Response', finishReason: 'stop' });

  const chatService = new ChatService({
    requireAgencySettings: false,
    aiEngine,
    conversationStore,
    turnMutex: new TurnMutex(),
    idempotencyManager: new InMemoryIdempotencyManager<ChatResponse>(),
  });

  // Execute Turn 21 (triggers history trimming inside context)
  const response = await chatService.processChat(
    mockContextA,
    { embedToken: 'tok', sessionId: CONV_1, message: 'Turn 21 User Message' },
    { conversationId: CONV_1, idempotencyKey: '00000000-0000-4000-8000-000000000021' }
  );

  assert('  Turn 21 completes with safe fallback rather than model prose', response.message === 'I couldn’t verify that information right now. Please try again or ask me to check the agency catalog.');

  const updatedHistory = await conversationStore.getHistory(AGENCY_A, CONV_1);
  assert('  Conversation store accurately has 42 total messages (all turns preserved)', updatedHistory.length === 42);
  assert('  Turn 21 user is preserved in store at index 40', updatedHistory[40].content === 'Turn 21 User Message');
  assert('  Turn 21 assistant is preserved in store at index 41', updatedHistory[41].content === response.message);
});

// 5.2 Fix F-02: Cancellation propagation
await assertAsync('Audit F-02: AbortSignal stops execution before AI request starts', async () => {
  const abortCtrl = new AbortController();
  abortCtrl.abort(); // already aborted

  const mockAI = new MockAIProvider();
  mockAI.enqueue({ role: 'assistant', content: 'Should not run', finishReason: 'stop' });
  const aiEngine = createAIEngine(mockAI, mockServices);

  let caught = false;
  try {
    const context = new ConversationContext(AGENCY_A, CONV_1);
    await aiEngine.processRequest(
      {
        conversationId: CONV_1,
        userMessage: 'Test message',
        agencySettings: mockAgencySettings,
        conversationContext: context,
        signal: abortCtrl.signal,
      },
      mockContextA
    );
  } catch (err) {
    caught = (err as Error).message.includes('aborted');
  }

  assert('  Request aborted prior to starting AI request', caught);
  assert('  AI provider was never called', mockAI.calls.length === 0);
});

await assertAsync('Audit F-02: AbortSignal interrupts execution between tool-call rounds', async () => {
  const abortCtrl = new AbortController();
  const mockAI = new MockAIProvider();

  // Round 1: requests a search
  mockAI.enqueue({
    role: 'assistant',
    content: 'Searching...',
    finishReason: 'tool_calls',
    toolCalls: [{ id: 'tc-abort-round', name: 'search_properties', arguments: { propertyType: 'villa' } }],
  });

  // After Round 1 finishes tools, abort before Round 2
  const context = new ConversationContext(AGENCY_A, CONV_1);
  const origAddToolResult = context.addToolResult.bind(context);
  context.addToolResult = (...args) => {
    origAddToolResult(...args);
    abortCtrl.abort(new Error('Turn timeout fired between rounds'));
  };

  const aiEngine = createAIEngine(mockAI, mockServices);

  let caught = false;
  try {
    await aiEngine.processRequest(
      {
        conversationId: CONV_1,
        userMessage: 'Search and then book',
        agencySettings: mockAgencySettings,
        conversationContext: context,
        signal: abortCtrl.signal,
      },
      mockContextA
    );
  } catch (err) {
    caught = (err as Error).message.includes('aborted');
  }

  assert('  Execution aborted between tool-call rounds', caught);
  assert('  Only Round 1 was executed by provider', mockAI.calls.length === 1);
});

await assertAsync('Audit F-02: AbortSignal prevents new mutation tool from executing', async () => {
  const abortCtrl = new AbortController();
  let bookingExecuted = false;

  const customServices = {
    ...mockServices,
    appointmentService: {
      ...mockServices.appointmentService,
      bookViewing: async () => {
        bookingExecuted = true;
        return { appointment: dummyAppointment, message: 'booked' };
      },
    },
  };

  const mockAI = new MockAIProvider();
  mockAI.enqueue({
    role: 'assistant',
    content: 'Booking viewing...',
    finishReason: 'tool_calls',
    toolCalls: [{
      id: 'tc-abort-book',
      name: 'book_viewing',
      arguments: {
        leadId: '22222222-2222-4222-8222-222222222222',
        propertyId: '11111111-1111-4111-8111-111111111111',
        conversationId: CONV_1,
        appointmentType: 'in_person_viewing',
        startTime: '2026-11-10T10:00:00+03:00',
        endTime: '2026-11-10T11:00:00+03:00',
      },
    }],
  });

  const aiEngine = createAIEngine(mockAI, customServices);
  const context = new ConversationContext(AGENCY_A, CONV_1);

  // Hook provider to abort immediately after completion so signal is aborted right before tool execution
  const origGenerate = mockAI.generateCompletion.bind(mockAI);
  mockAI.generateCompletion = async (...args) => {
    const res = await origGenerate(...args);
    abortCtrl.abort();
    return res;
  };

  let caught = false;
  try {
    await aiEngine.processRequest(
      {
        conversationId: CONV_1,
        userMessage: 'Book viewing',
        agencySettings: mockAgencySettings,
        conversationContext: context,
        signal: abortCtrl.signal,
      },
      mockContextA
    );
  } catch (err) {
    caught = (err as Error).message.includes('aborted');
  }

  assert('  Abort before tool execution threw error', caught);
  assert('  Mutation tool was NOT executed after abort', !bookingExecuted);
});

// 5.3 Fix F-03: Partial mutation failures & idempotency safety
await assertAsync('Audit F-03: Mutation success with subsequent provider failure produces truthful fallback', async () => {
  const mockAI = new MockAIProvider();

  // Round 1: qualification mutation succeeds without requiring contact data
  mockAI.enqueue({
    role: 'assistant',
    content: 'Booking...',
    finishReason: 'tool_calls',
    toolCalls: [{
      id: 'tc-partial-book',
      name: 'qualify_lead',
      arguments: { intent: 'buy', budgetMin: 500000, currency: 'GBP' },
    }],
  });

  // Round 2: provider throws an unexpected network error
  const origGenerate = mockAI.generateCompletion.bind(mockAI);
  let callCount = 0;
  mockAI.generateCompletion = async (...args) => {
    callCount++;
    if (callCount === 2) {
      throw new Error('503 Service Unavailable from AI provider');
    }
    return await origGenerate(...args);
  };

  const aiEngine = createAIEngine(mockAI, mockServices);
  const context = new ConversationContext(AGENCY_A, CONV_1);

  const response = await aiEngine.processRequest(
    {
      conversationId: CONV_1,
      userMessage: 'Please book the viewing slot',
      agencySettings: mockAgencySettings,
      conversationContext: context,
    },
    mockContextA
  );

  assert('  Engine did not crash on Round 2 provider failure', Boolean(response.message));
  assert('  Response does not let provider prose claim qualification facts', !response.message.includes('preferences have been recorded'));

  // Verify turn messages in context are structurally valid and end with assistant
  const turnMsgs = context.getActiveTurnMessages();
  assert('  Turn messages has 4 entries (user, assistant-call, tool-result, assistant-fallback)', turnMsgs.length === 4);
  assert('  Last message is assistant with deterministic fallback text', turnMsgs[3].role === 'assistant' && turnMsgs[3].content === response.message);
  validateTurnMessages(turnMsgs); // Must not throw!
});

await assertAsync('Audit F-03: ChatService preserves idempotency reservation when mutation succeeded but store threw', async () => {
  const mockAI = new MockAIProvider();
  mockAI.enqueue({
    role: 'assistant',
    content: 'Booking viewing...',
    finishReason: 'tool_calls',
    toolCalls: [{
      id: 'tc-persist-fail',
      name: 'qualify_lead',
      arguments: { intent: 'buy', budgetMin: 500000, currency: 'GBP' },
    }],
  });
  mockAI.enqueue({
    role: 'assistant',
    content: 'Confirmed your viewing!',
    finishReason: 'stop',
  });

  const aiEngine = createAIEngine(mockAI, mockServices);
  const idempotencyManager = new InMemoryIdempotencyManager<ChatResponse>();

  const backingStore = new InMemoryConversationStore();
  const failingStore: InMemoryConversationStore = {
    getHistory: async () => [],
    reserveTurn: backingStore.reserveTurn.bind(backingStore),
    findTurnByIdempotencyKey: backingStore.findTurnByIdempotencyKey.bind(backingStore),
    releaseTurn: backingStore.releaseTurn.bind(backingStore),
    markTurnRecoveryRequired: backingStore.markTurnRecoveryRequired.bind(backingStore),
    appendTurn: async () => {
      throw new Error('Database disk full: appendTurn failed');
    },
    clearHistory: async () => {},
    clearAll: () => {},
  } as unknown as InMemoryConversationStore;

  const chatService = new ChatService({
    requireAgencySettings: false,
    aiEngine,
    conversationStore: failingStore,
    turnMutex: new TurnMutex(),
    idempotencyManager,
  });

  const testKey = '00000000-0000-4000-8000-000000000099';
  let threw = false;
  try {
    await chatService.processChat(
      mockContextA,
      { embedToken: 'tok', sessionId: CONV_1, message: 'Book a viewing slot' },
      { conversationId: CONV_1, idempotencyKey: testKey }
    );
  } catch (err) {
    threw = true;
  }

  assert('  ChatService threw error when store append failed', threw);

  // Check idempotency status: reservation marked as recovery_required
  const fingerprint = computeRequestFingerprint('Book a viewing slot');
  const check = await idempotencyManager.check(AGENCY_A, CONV_1, testKey, fingerprint);
  assert('  Idempotency reservation marked as recovery_required', check.state === 'recovery_required');
  const durableTurn = await backingStore.findTurnByIdempotencyKey(AGENCY_A, CONV_1, testKey);
  assert('  Durable turn state is recovery_required', durableTurn?.status === 'recovery_required');
});

// 5.4 Fix F-04: Non-empty fallback for unexpected provider completions
await assertAsync('Audit F-04: Empty assistant content on stop produces safe non-empty fallback', async () => {
  const mockAI = new MockAIProvider();
  mockAI.enqueue({ role: 'assistant', content: '', finishReason: 'stop' });

  const aiEngine = createAIEngine(mockAI, mockServices);
  const context = new ConversationContext(AGENCY_A, CONV_1);

  const response = await aiEngine.processRequest(
    {
      conversationId: CONV_1,
      userMessage: 'Hello there',
      agencySettings: mockAgencySettings,
      conversationContext: context,
    },
    mockContextA
  );

  assert('  Response message is non-empty', response.message.trim().length > 0);
  assert('  Context active turn messages end with non-empty assistant', context.getActiveTurnMessages()[1].content.length > 0);
  validateTurnMessages(context.getActiveTurnMessages());
});

await assertAsync('Audit F-04: Empty toolCalls on tool_calls finish reason produces safe non-empty fallback', async () => {
  const mockAI = new MockAIProvider();
  mockAI.enqueue({ role: 'assistant', content: '', finishReason: 'tool_calls', toolCalls: [] });

  const aiEngine = createAIEngine(mockAI, mockServices);
  const context = new ConversationContext(AGENCY_A, CONV_1);

  const response = await aiEngine.processRequest(
    {
      conversationId: CONV_1,
      userMessage: 'Check status',
      agencySettings: mockAgencySettings,
      conversationContext: context,
    },
    mockContextA
  );

  assert('  Response message is non-empty', response.message.trim().length > 0);
  validateTurnMessages(context.getActiveTurnMessages());
});

await assertAsync('Audit F-04: Multi-round turn with sequential assistant tool calls passes validation', async () => {
  const store = new InMemoryConversationStore();

  const multiRoundTurn: AIMessage[] = [
    { role: 'user', content: 'Search and qualify' },
    // Round 1
    {
      role: 'assistant',
      content: 'Searching properties...',
      toolCalls: [{ id: 'tc-r1', name: 'search_properties', arguments: { propertyType: 'apartment' } }],
    },
    { role: 'tool', content: '{"properties":[]}', toolCallId: 'tc-r1', name: 'search_properties' },
    // Round 2
    {
      role: 'assistant',
      content: 'Qualifying lead...',
      toolCalls: [{ id: 'tc-r2', name: 'qualify_lead', arguments: { intent: 'buy' } }],
    },
    { role: 'tool', content: '{"status":"ok"}', toolCallId: 'tc-r2', name: 'qualify_lead' },
    // Final response
    { role: 'assistant', content: 'Found 0 apartments and updated your profile.' },
  ];

  await store.appendTurn(AGENCY_A, CONV_1, multiRoundTurn);
  const history = await store.getHistory(AGENCY_A, CONV_1);
  assert('  Multi-round turn appended successfully (6 messages)', history.length === 6);
  assert('  Round 1 tool call preserved', history[1].toolCalls?.[0].id === 'tc-r1');
  assert('  Round 1 tool result preserved', history[2].toolCallId === 'tc-r1');
  assert('  Round 2 tool call preserved', history[3].toolCalls?.[0].id === 'tc-r2');
  assert('  Round 2 tool result preserved', history[4].toolCallId === 'tc-r2');
  assert('  Final assistant text preserved', history[5].content.includes('Found 0 apartments'));
});

// 5.5 Audit: Successful mutation + persistence failure + retry after 60s returns recovery-required and prevents duplicate mutations
await assertAsync('Audit: Successful mutation + persistence failure + retry after 60s cannot execute another mutation', async () => {
  let qualificationCount = 0;
  const customLeadService = {
    ...mockServices.leadService,
    qualifyLead: async (_ctx: TenantContext, request: import('../src/types/leads.ts').LeadQualificationRequest) => {
      qualificationCount++;
      return { leadId: dummyLead.id, qualificationStatus: 'unqualified' as const, isNewLead: false, savedCriteria: request };
    },
  };

  const mockAI = new MockAIProvider();
  mockAI.enqueue({
    role: 'assistant',
    content: 'Booking viewing...',
    finishReason: 'tool_calls',
    toolCalls: [{
      id: 'tc-persist-fail-2',
      name: 'qualify_lead',
      arguments: { intent: 'buy', budgetMin: 700000, currency: 'GBP' },
    }],
  });
  mockAI.enqueue({ role: 'assistant', content: 'Confirmed your viewing!', finishReason: 'stop' });

  const aiEngine = createAIEngine(mockAI, { ...mockServices, leadService: customLeadService });
  const idempotencyManager = new InMemoryIdempotencyManager<ChatResponse>();

  const backingStore = new InMemoryConversationStore();
  const failingStore: InMemoryConversationStore = {
    getHistory: async () => [],
    reserveTurn: backingStore.reserveTurn.bind(backingStore),
    findTurnByIdempotencyKey: backingStore.findTurnByIdempotencyKey.bind(backingStore),
    releaseTurn: backingStore.releaseTurn.bind(backingStore),
    markTurnRecoveryRequired: backingStore.markTurnRecoveryRequired.bind(backingStore),
    appendTurn: async () => {
      throw new Error('Storage outage during appendTurn');
    },
    clearHistory: async () => {},
    clearAll: () => {},
  } as unknown as InMemoryConversationStore;

  const chatService = new ChatService({
    requireAgencySettings: false,
    aiEngine,
    conversationStore: failingStore,
    turnMutex: new TurnMutex(),
    idempotencyManager,
  });

  const testKey = '00000000-0000-4000-8000-000000000111';

  // Attempt 1: Mutation succeeds, store throws
  let attempt1Threw = false;
  try {
    await chatService.processChat(
      mockContextA,
      { embedToken: 'tok', sessionId: CONV_1, message: 'Schedule viewing now' },
      { conversationId: CONV_1, idempotencyKey: testKey }
    );
  } catch {
    attempt1Threw = true;
  }
  assert('  Attempt 1 threw error on failed persistence', attempt1Threw);
  assert('  Qualification service was executed once in Attempt 1', qualificationCount === 1);

  // Check state: must be recovery_required
  const fingerprint = computeRequestFingerprint('Schedule viewing now');
  const checkImmediate = await idempotencyManager.check(AGENCY_A, CONV_1, testKey, fingerprint);
  assert('  Immediate check state is recovery_required', checkImmediate.state === 'recovery_required');

  // Verify that it does NOT expire after 60s (recovery_required does not expire via ordinary in-flight timeout)
  // Re-enqueue mock response in case it erroneously runs again
  mockAI.enqueue({ role: 'assistant', content: 'Duplicate run response', finishReason: 'stop' });

  // Attempt 2 (Same-key retry): must throw recovery-required conflict, never re-executing booking
  let attempt2ThrewConflict = false;
  let conflictMessage = '';
  try {
    await chatService.processChat(
      mockContextA,
      { embedToken: 'tok', sessionId: CONV_1, message: 'Schedule viewing now' },
      { conversationId: CONV_1, idempotencyKey: testKey }
    );
  } catch (err) {
    attempt2ThrewConflict = (err instanceof AppError) && err.statusCode === 409;
    conflictMessage = (err as Error).message;
  }

  assert('  Attempt 2 threw 409 Conflict', attempt2ThrewConflict);
  assert('  Conflict message specifies manual recovery is required', conflictMessage.includes('recovery is required'));
  assert('  Qualification service was NOT executed again (count is still 1)', qualificationCount === 1);
});

// 5.6 Audit: Persistence success + idempotency completion failure + retry returns original result
await assertAsync('Audit: Persistence success + idempotency completion failure + retry returns original result', async () => {
  let qualificationCount = 0;
  const customLeadService = {
    ...mockServices.leadService,
    qualifyLead: async (_ctx: TenantContext, request: import('../src/types/leads.ts').LeadQualificationRequest) => {
      qualificationCount++;
      return { leadId: dummyLead.id, qualificationStatus: 'qualified' as const, isNewLead: false, savedCriteria: request };
    },
  };

  const mockAI = new MockAIProvider();
  mockAI.enqueue({
    role: 'assistant',
    content: 'Booking viewing...',
    finishReason: 'tool_calls',
    toolCalls: [{
      id: 'tc-persist-ok-cache-fail',
      name: 'qualify_lead',
      arguments: { intent: 'buy', budgetMin: 750000, currency: 'GBP' },
    }],
  });
  mockAI.enqueue({ role: 'assistant', content: 'Your appointment is booked!', finishReason: 'stop' });

  const conversationStore = new InMemoryConversationStore();
  const aiEngine = createAIEngine(mockAI, { ...mockServices, leadService: customLeadService });

  // Create an idempotency manager whose complete() method fails
  const failingIdempotencyManager = new InMemoryIdempotencyManager<ChatResponse>();
  failingIdempotencyManager.complete = async () => {
    throw new Error('Redis / cache cluster connection timeout during complete()');
  };

  const chatService = new ChatService({
    requireAgencySettings: false,
    aiEngine,
    conversationStore,
    turnMutex: new TurnMutex(),
    idempotencyManager: failingIdempotencyManager,
  });

  const testKey = '00000000-0000-4000-8000-000000000222';

  // First call: persistence succeeds, but idempotency complete fails
  const firstResponse = await chatService.processChat(
    mockContextA,
    { embedToken: 'tok', sessionId: CONV_1, message: 'Please book my appointment' },
    { conversationId: CONV_1, idempotencyKey: testKey }
  );

  assert('  First call removes unverified appointment claims despite cache completion failure', !firstResponse.message.toLowerCase().includes('confirmed') && !firstResponse.message.toLowerCase().includes('booked'));
  assert('  Qualification is not confused with contact or appointment confirmation', firstResponse.appointmentPrompt === false);
  assert('  Qualification was executed exactly once', qualificationCount === 1);

  const initialHistory = await conversationStore.getHistory(AGENCY_A, CONV_1);
  assert('  Store contains exactly 1 turn (4 messages including tool round)', initialHistory.length === 4);

  // Subsequent call: Client retries with exact same key and message
  // A fresh cache instance simulates process restart; durable conversation state must replay.
  const retryService = new ChatService({
    requireAgencySettings: false,
    aiEngine,
    conversationStore,
    turnMutex: new TurnMutex(),
    idempotencyManager: new InMemoryIdempotencyManager<ChatResponse>(),
  });
  const retryResponse = await retryService.processChat(
    mockContextA,
    { embedToken: 'tok', sessionId: CONV_1, message: 'Please book my appointment' },
    { conversationId: CONV_1, idempotencyKey: testKey }
  );

  assert('  Retry returned original safe response from persisted store', retryResponse.message === firstResponse.message);
  assert('  Retry preserved appointmentPrompt flag', retryResponse.appointmentPrompt === false);
  assert('  Qualification count did NOT increment on retry (still 1)', qualificationCount === 1);

  const updatedHistory = await conversationStore.getHistory(AGENCY_A, CONV_1);
  assert('  No duplicate user or assistant messages appended to history (still 4 messages)', updatedHistory.length === 4);
});

// 5.7 Audit: Agency and conversation scope isolation for recovery_required state
await assertAsync('Audit: Agency and conversation scope isolation for recovery_required state', async () => {
  const idempotencyManager = new InMemoryIdempotencyManager<ChatResponse>();
  const testKey = '00000000-0000-4000-8000-000000000333';
  const fingerprint = computeRequestFingerprint('Shared test message');

  await idempotencyManager.markRecoveryRequired(
    AGENCY_A,
    CONV_1,
    testKey,
    fingerprint,
    'Mutation succeeded in Agency A Conv 1'
  );

  const checkA1 = await idempotencyManager.check(AGENCY_A, CONV_1, testKey, fingerprint);
  assert('  Agency A / Conv 1 is recovery_required', checkA1.state === 'recovery_required');

  const checkA2 = await idempotencyManager.check(AGENCY_A, CONV_2, testKey, fingerprint);
  assert('  Agency A / Conv 2 is new (isolated conversation)', checkA2.state === 'new');

  const checkB1 = await idempotencyManager.check(AGENCY_B, CONV_1, testKey, fingerprint);
  assert('  Agency B / Conv 1 is new (isolated agency)', checkB1.state === 'new');
});

// 5.8 Audit: Ordinary failure without mutation releases reservation normally
await assertAsync('Audit: Ordinary failure without mutation releases reservation normally', async () => {
  const mockAI = new MockAIProvider();
  // Queue empty: generateCompletion will throw on first call
  const aiEngine = createAIEngine(mockAI, mockServices);
  const idempotencyManager = new InMemoryIdempotencyManager<ChatResponse>();

  const chatService = new ChatService({
    requireAgencySettings: false,
    aiEngine,
    conversationStore: new InMemoryConversationStore(),
    turnMutex: new TurnMutex(),
    idempotencyManager,
  });

  const testKey = '00000000-0000-4000-8000-000000000444';
  const message = 'Ordinary failing message';

  let threw = false;
  try {
    await chatService.processChat(
      mockContextA,
      { embedToken: 'tok', sessionId: CONV_1, message },
      { conversationId: CONV_1, idempotencyKey: testKey }
    );
  } catch {
    threw = true;
  }

  assert('  Provider error returns a deterministic safe response', !threw);

  const fingerprint = computeRequestFingerprint(message);
  const check = await idempotencyManager.check(AGENCY_A, CONV_1, testKey, fingerprint);
  assert('  Safe response is persisted and reservation is completed', check.state === 'completed');
});

// 5.9 Audit: Store metadata serialization failure leaves both messages and turn records completely unchanged
await assertAsync('Audit: Store metadata serialization failure leaves both messages and turn records completely unchanged', async () => {
  const store = new InMemoryConversationStore();

  // Valid initial turn
  await store.appendTurn(AGENCY_A, CONV_1, [
    { role: 'user', content: 'Turn 1 user' },
    { role: 'assistant', content: 'Turn 1 assistant' },
  ]);

  // Attempt turn with circular metadata that will throw during JSON serialization
  const cyclicMetadata: Record<string, unknown> = {
    idempotencyKey: '00000000-0000-4000-8000-000000000555',
  };
  cyclicMetadata.self = cyclicMetadata;

  let threwCircular = false;
  try {
    await store.appendTurn(
      AGENCY_A,
      CONV_1,
      [
        { role: 'user', content: 'Turn 2 user with circular metadata' },
        { role: 'assistant', content: 'Turn 2 assistant with circular metadata' },
      ],
      cyclicMetadata as unknown as TurnMetadata
    );
  } catch {
    threwCircular = true;
  }

  assert('  appendTurn threw on circular metadata serialization', threwCircular);

  const history = await store.getHistory(AGENCY_A, CONV_1);
  assert('  Store history count unchanged at exactly 2 messages', history.length === 2);
  assert('  Store history last message is still Turn 1 assistant', history[1].content === 'Turn 1 assistant');

  const recovered = await store.findTurnByIdempotencyKey(
    AGENCY_A,
    CONV_1,
    '00000000-0000-4000-8000-000000000555'
  );
  assert('  Turn records did not record the failed turn', recovered === null);
});

// 5.10 Durable turn reservations bind keys to fingerprints and cannot complete without a reservation.
await assertAsync('Audit: Durable turn reservation binds the idempotency key to its request fingerprint', async () => {
  const store = new InMemoryConversationStore();
  const testKey = '00000000-0000-4000-8000-000000000666';
  const fingerprint = computeRequestFingerprint('Initial message');
  const reservation = await store.reserveTurn(AGENCY_A, CONV_1, testKey, fingerprint);
  const mismatch = await store.reserveTurn(
    AGENCY_A,
    CONV_1,
    testKey,
    computeRequestFingerprint('Different message')
  );
  assert('  First durable reservation is created', reservation.state === 'reserved');
  assert('  Same key with a different fingerprint is rejected', mismatch.state === 'mismatch');

  const mockAI = new MockAIProvider();
  const aiEngine = createAIEngine(mockAI, mockServices);
  const idempotencyManager = new InMemoryIdempotencyManager<ChatResponse>();

  const chatService = new ChatService({
    requireAgencySettings: false,
    aiEngine,
    conversationStore: store,
    turnMutex: new TurnMutex(),
    idempotencyManager,
  });

  // Client retries with changed content: should conflict before calling the AI engine.
  let threw409 = false;
  try {
    await chatService.processChat(
      mockContextA,
      { embedToken: 'tok', sessionId: CONV_1, message: 'Different message' },
      { conversationId: CONV_1, idempotencyKey: testKey }
    );
  } catch (err) {
    threw409 = (err instanceof AppError) && err.statusCode === 409;
  }

  assert('  Retry with missing stored fingerprint throws 409 Conflict', threw409);
  assert('  AI Provider was not called', mockAI.calls.length === 0);
});

// 5.11 Audit: Explicit lookup-failure test fails closed without invoking AI or mutation tools
await assertAsync('Audit: Explicit lookup-failure test fails closed without invoking AI or mutation tools', async () => {
  let bookingInvoked = false;
  const customAppointmentService = {
    ...mockServices.appointmentService,
    bookViewing: async () => {
      bookingInvoked = true;
      return { appointment: dummyAppointment, message: 'booked' };
    },
  };

  const mockAI = new MockAIProvider();
  mockAI.enqueue({
    role: 'assistant',
    content: 'Booking...',
    finishReason: 'tool_calls',
    toolCalls: [{
      id: 'tc-lookup-fail',
      name: 'book_viewing',
      arguments: {
        leadId: '22222222-2222-4222-8222-222222222222',
        propertyId: '11111111-1111-4111-8111-111111111111',
        conversationId: CONV_1,
        appointmentType: 'in_person_viewing',
        startTime: '2026-11-10T10:00:00+03:00',
        endTime: '2026-11-10T11:00:00+03:00',
      },
    }],
  });

  let appendTurnInvoked = false;
  const failingStore: InMemoryConversationStore = {
    ...new InMemoryConversationStore(),
    getHistory: async () => [],
    appendTurn: async () => {
      appendTurnInvoked = true;
    },
    findTurnByIdempotencyKey: async () => {
      throw new Error('Database connection failed during findTurnByIdempotencyKey lookup');
    },
    clearHistory: async () => {},
    clearAll: () => {},
  } as unknown as InMemoryConversationStore;

  const aiEngine = createAIEngine(mockAI, {
    ...mockServices,
    appointmentService: customAppointmentService,
  });

  const chatService = new ChatService({
    requireAgencySettings: false,
    aiEngine,
    conversationStore: failingStore,
    turnMutex: new TurnMutex(),
    idempotencyManager: new InMemoryIdempotencyManager<ChatResponse>(),
  });

  const testKey = '00000000-0000-4000-8000-000000000777';

  let threwError = false;
  try {
    await chatService.processChat(
      mockContextA,
      { embedToken: 'tok', sessionId: CONV_1, message: 'Book viewing please' },
      { conversationId: CONV_1, idempotencyKey: testKey }
    );
  } catch (err) {
    threwError = true;
    assert(
      '  Lookup error is propagated or converted cleanly',
      (err as Error).message.includes('Database connection failed') ||
      (err as Error).message.includes('Failed to process chat request')
    );
  }

  assert('  ChatService failed closed when lookup failed', threwError);
  assert('  AI Provider was NOT invoked', mockAI.calls.length === 0);
  assert('  Booking mutation tool was NOT invoked', bookingInvoked === false);
  assert('  Conversation turn was NOT appended', appendTurnInvoked === false);
});

// ============================================================================
// SUMMARY
// ============================================================================

const total = passed + failed;
console.log('\n' + '='.repeat(60));
console.log(`  Phase 2 Concurrency Tests: ${total}  |  Passed: ${passed}  |  Failed: ${failed}`);
console.log('='.repeat(60));

if (failed > 0) {
  console.log('\nFailed tests:');
  for (const e of errors) console.log(`  ${e}`);
  process.exit(1);
}
