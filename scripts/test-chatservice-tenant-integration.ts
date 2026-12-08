import assert from 'node:assert/strict';
import { AppError } from '../src/lib/security/errors.ts';
import { MockAIProvider } from '../src/providers/ai/mock-provider.ts';
import { GeminiProviderError } from '../src/providers/ai/gemini-provider.ts';
import { AgencySettingsConfigurationError } from '../src/modules/tenant/agency-settings-repository.ts';
import {
  ChatService,
  createAIEngine,
  TOOL_NAMES,
  TurnMutex,
} from '../src/modules/chat/index.ts';
import {
  SupabaseTenantConversationStore,
  TenantConversationIdempotencyManager,
  TenantConversationStoreError,
} from '../src/modules/tenant/supabase-tenant-conversation-store.ts';
import type { ITenantDatabaseClient, TenantContext } from '../src/types/tenant.ts';
import type { ChatRequest, ChatResponse } from '../src/types/api.ts';
import type { ToolExecutorServices } from '../src/modules/chat/tool-executor.ts';
import type { AgencySettings, Property } from '../src/types/database.ts';

const agencyA = '10000000-0000-4000-8000-000000000001';
const agencyB = '20000000-0000-4000-8000-000000000002';
const conversationId = '30000000-0000-4000-8000-000000000003';
const sessionId = '40000000-0000-4000-8000-000000000004';
const idempotencyKey = '50000000-0000-4000-8000-000000000005';
const secret = 'db-secret-must-never-leak';
const BASE_TIMESTAMP = Date.parse('2026-11-19T12:00:00.000Z');

function finalizeResponseFixture(id: string, plan: Record<string, unknown> = {
  version: 'response_plan@1',
  speechAct: 'acknowledge',
  acknowledgement: 'request',
}) {
  return {
    role: 'assistant' as const,
    content: '',
    finishReason: 'tool_calls' as const,
    toolCalls: [{ id, name: TOOL_NAMES.FINALIZE_RESPONSE, arguments: plan }],
  };
}

function createTenantContext(agencyId = agencyA): TenantContext {
  return {
    agency: {
      id: agencyId,
      slug: 'test-agency',
      name: 'Test Agency',
      verifiedDomains: ['localhost'],
      status: 'active',
      rateLimitRpm: 60,
      monthlyMessageQuota: 1000,
      currentMonthMessageCount: 10,
      timezone: 'UTC',
    },
    resolvedAt: new Date(BASE_TIMESTAMP),
  };
}

type TurnRow = Record<string, unknown>;

class FakeTenantDatabase {
  turns = new Map<string, TurnRow>();
  messages: Array<Record<string, unknown>> = [];
  calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  failRpc: string | null = null;
  failQuery = false;
  uncertainComplete = false;
  completionCommitted = false;
  messageReadErrorAfterComplete: unknown = null;
  holdReservation = false;
  private heldReservationResolve?: () => void;
  private competitorSeenResolve?: () => void;
  readonly competitorSeen = new Promise<void>((resolve) => { this.competitorSeenResolve = resolve; });
  readonly releaseHeld = new Promise<void>((resolve) => { this.heldReservationResolve = resolve; });
  currentTime = BASE_TIMESTAMP;

  client(agency: string): ITenantDatabaseClient {
    const from = ((table: string) => {
      const filters: Record<string, string> = {};
      let limit = Infinity;
      const order: string[] = [];
      const result = (): { data: unknown; error: unknown | null } => {
        if (this.failQuery) return { data: null, error: { message: secret } };
        if (table === 'conversation_turns') {
          const values = [...this.turns.values()].filter((row) =>
            Object.entries(filters).every(([field, val]) => row[field] === val)
          );
          if (values.length > 1) return { data: null, error: { message: secret } };
          return { data: values[0] ?? null, error: null };
        }
        if (table === 'messages') {
          if (this.completionCommitted && this.messageReadErrorAfterComplete !== null) {
            return { data: null, error: this.messageReadErrorAfterComplete };
          }
          let values = this.messages.filter((row) =>
            Object.entries(filters).every(([field, val]) => row[field] === val)
          );
          if (order.includes('turn_ordinal')) {
            values = values.sort((a, b) => Number(a.turn_ordinal) - Number(b.turn_ordinal));
          }
          return { data: values.slice(0, limit), error: null };
        }
        return { data: null, error: { message: secret } };
      };
      const q = {
        select: (_columns: string) => {
          void _columns;
          return q;
        },
        eq: (column: string, value: string) => {
          filters[column] = value;
          return q;
        },
        order: (column: string) => {
          order.push(column);
          return q;
        },
        limit: (count: number) => {
          limit = count;
          return q;
        },
        maybeSingle: async () => result(),
        then: (
          resolve: (value: { data: unknown; error: unknown | null }) => unknown,
          reject?: (reason: unknown) => unknown
        ) => Promise.resolve(result()).then(resolve, reject),
      };
      return q;
    }) as unknown as ITenantDatabaseClient['from'];

    const rpc = (async (name: string, args: Record<string, unknown>) => {
      this.calls.push({ name, args });
      if (this.failRpc === name) return { data: null, error: { message: secret } } as never;

      if (name === 'ensure_tenant_conversation') {
        return { data: args.p_conversation_id, error: null } as never;
      }

      if (name === 'reserve_conversation_turn_v2') {
        const rowKey = `${args.p_conversation_id}:${args.p_idempotency_key}`;
        let row = this.turns.get(rowKey);
        const claimed = !row;
        if (!row) {
          row = {
            id: `60000000-0000-4000-8000-${String(this.turns.size + 1).padStart(12, '0')}`,
            conversation_id: args.p_conversation_id,
            idempotency_key: args.p_idempotency_key,
            request_fingerprint: args.p_request_fingerprint,
            status: 'in_flight',
            response: null,
            recovery_reason: null,
            reserved_at: new Date(this.currentTime).toISOString(),
            completed_at: null,
          };
          this.turns.set(rowKey, row);
        }

        if (row.request_fingerprint !== args.p_request_fingerprint) {
          return {
            data: null,
            error: {
              code: 'P0001',
              message: 'Idempotency key reused with a different conversation request',
            },
          } as never;
        }

        if (claimed && this.holdReservation) {
          this.competitorSeenResolve?.();
          await this.releaseHeld;
        }

        return { data: { reservation_claimed: claimed, turn: row }, error: null } as never;
      }

      if (name === 'recover_stale_conversation_turn') {
        const rowKey = `${args.p_conversation_id}:${args.p_idempotency_key}`;
        const row = this.turns.get(rowKey);
        if (
          row?.status === 'in_flight' &&
          Date.parse(String(row.reserved_at)) <= Date.parse(String(args.p_stale_before))
        ) {
          row.status = 'recovery_required';
          row.recovery_reason =
            'Turn execution exceeded the recovery window; manual recovery is required.';
          return { data: true, error: null } as never;
        }
        return { data: false, error: null } as never;
      }

      if (name === 'complete_conversation_turn') {
        const rowKey = `${args.p_conversation_id}:${args.p_idempotency_key}`;
        const row = this.turns.get(rowKey);
        if (!row || row.status !== 'in_flight') {
          return { data: null, error: { message: secret } } as never;
        }
        row.status = 'completed';
        row.response = args.p_response;
        row.completed_at = new Date(this.currentTime).toISOString();
        const stored = args.p_messages as Array<Record<string, unknown>>;
        const baseOrdinal = this.messages.length;
        this.messages.push(
          ...stored.map((message, index) => ({
            id: `70000000-0000-4000-8000-${String(baseOrdinal + index + 1).padStart(12, '0')}`,
            conversation_id: args.p_conversation_id,
            role: message.role,
            content: message.content,
            tool_calls: message.toolCalls ?? null,
            tool_call_id: message.toolCallId ?? null,
            metadata: message.metadata,
            created_at: new Date(this.currentTime + index * 10).toISOString(),
            turn_id: row.id,
            turn_ordinal: index,
          }))
        );
        this.completionCommitted = true;
        if (this.uncertainComplete) {
          throw new Error('Connection terminated after complete_conversation_turn committed');
        }
        return { data: row, error: null } as never;
      }

      if (name === 'release_conversation_turn') {
        const rowKey = `${args.p_conversation_id}:${args.p_idempotency_key}`;
        const row = this.turns.get(rowKey);
        if (
          row &&
          row.status === 'in_flight' &&
          row.request_fingerprint === args.p_request_fingerprint
        ) {
          this.turns.delete(rowKey);
          return { data: true, error: null } as never;
        }
        return { data: false, error: null } as never;
      }

      if (name === 'mark_conversation_turn_recovery_required') {
        const rowKey = `${args.p_conversation_id}:${args.p_idempotency_key}`;
        const row = this.turns.get(rowKey);
        if (row && row.request_fingerprint === args.p_request_fingerprint) {
          if (row.status === 'completed') return { data: false, error: null } as never;
          row.status = 'recovery_required';
          row.recovery_reason = (args.p_recovery_reason as string) ?? 'Manual recovery is required.';
          return { data: true, error: null } as never;
        }
        return { data: null, error: { message: secret } } as never;
      }

      return { data: null, error: { message: secret } } as never;
    }) as unknown as ITenantDatabaseClient['rpc'];

    return { agencyId: agency, from, rpc } as ITenantDatabaseClient;
  }

  releaseClaim(): void {
    this.heldReservationResolve?.();
  }
}

function createSampleProperty(id = '80000000-0000-4000-8000-000000000001'): Property {
  return {
    id,
    source_id: null,
    external_id: null,
    title: 'Downtown Marina View Apartment',
    slug: 'downtown-marina-view-apartment',
    description: 'Stunning luxury apartment with panoramic marina view.',
    listing_type: 'sale',
    property_type: 'apartment',
    status: 'available',
    price: 2500000,
    currency: 'AED',
    rental_frequency: null,
    bedrooms: 2,
    bathrooms: 2,
    area_value: 1450,
    area_unit: 'sqft',
    address: null,
    city: 'Dubai',
    community: 'Dubai Marina',
    sub_community: null,
    latitude: null,
    longitude: null,
    amenities: ['Balcony', 'Pool', 'Gym'],
    features: { view: 'marina' },
    listing_url: 'https://example.com/property1',
    featured: false,
    last_synced_at: null,
    last_verified_at: null,
    verification_status: 'verified',
    published_at: null,
    is_demo_sample: false,
    created_at: new Date(BASE_TIMESTAMP).toISOString(),
    updated_at: new Date(BASE_TIMESTAMP).toISOString(),
  };
}

function createMockServices(overrides: Partial<ToolExecutorServices> = {}): ToolExecutorServices {
  return {
    propertyService: {
      searchProperties: async () => ({
        properties: [createSampleProperty()],
        total: 1,
        page: 1,
        limit: 10,
        totalPages: 1,
      }),
      getPropertyById: async () => createSampleProperty(),
    },
    leadService: {
      qualifyLead: async (_ctx, req) => ({
        leadId: '90000000-0000-4000-8000-000000000001',
        qualificationStatus: 'qualified' as const,
        isNewLead: true,
        savedCriteria: req,
      }),
      captureLead: async () => { throw new Error('captureLead unused'); },
      getLeadById: async () => null,
    },
    appointmentService: {
      findAvailableSlots: async () => [],
      bookViewing: async () => { throw new Error('bookViewing unused'); },
      rescheduleViewing: async () => { throw new Error('rescheduleViewing unused'); },
      confirmViewing: async () => { throw new Error('confirmViewing unused'); },
      cancelViewing: async () => { throw new Error('cancelViewing unused'); },
      getActiveSchedules: async () => [],
      getAppointmentById: async () => null,
    },
    ...overrides,
  };
}

interface TestHarnessOptions {
  agencyId?: string;
  provider?: MockAIProvider;
  services?: Partial<ToolExecutorServices>;
  staleAfterMs?: number;
  getAgencySettings?: (context: TenantContext) => Promise<AgencySettings>;
  requireAgencySettings?: boolean;
  omitSettingsRequirement?: boolean;
}

function setupChatService(db: FakeTenantDatabase, options: TestHarnessOptions = {}) {
  const agency = options.agencyId ?? agencyA;
  const client = db.client(agency);
  const store = new SupabaseTenantConversationStore(client, {
    staleAfterMs: options.staleAfterMs ?? 15 * 60_000,
    now: () => db.currentTime,
  });
  const idempotencyManager = new TenantConversationIdempotencyManager(store);
  const turnMutex = new TurnMutex();
  const provider = options.provider ?? new MockAIProvider();
  const services = createMockServices(options.services);
  const aiEngine = createAIEngine(provider, services);

  const service = new ChatService({
    aiEngine,
    conversationStore: store,
    turnMutex,
    idempotencyManager,
    ...(options.getAgencySettings ? { getAgencySettings: options.getAgencySettings } : {}),
    ...(options.omitSettingsRequirement
      ? {}
      : { requireAgencySettings: options.requireAgencySettings ?? false }),
  });

  return { service, store, idempotencyManager, provider, turnMutex, client };
}

function baseChatRequest(message = 'Looking for an apartment in Downtown'): ChatRequest {
  return {
    embedToken: 'test-token',
    sessionId,
    message,
  };
}

let passed = 0;
async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed++;
  process.stdout.write(`  ✓ ${name}\n`);
}

// -----------------------------------------------------------------------------
// Integration Test Suite
// -----------------------------------------------------------------------------

await test('1. Turn reservation executes before AI provider invocation and records turn as in_flight', async () => {
  const db = new FakeTenantDatabase();
  const provider = new MockAIProvider();
  provider.enqueue(finalizeResponseFixture('chatservice-finalize'));

  const { service, store } = setupChatService(db, { provider });
  const response = await service.processChat(createTenantContext(), baseChatRequest(), {
    conversationId,
    idempotencyKey,
  });

  assert.equal(response.message, 'I understand your request.');
  assert.deepEqual(response.structuredResponse, { version: 'chat_response@1', blocks: [] });
  assert.equal(provider.calls.length, 1);

  // Verify the reservation call preceded complete call
  const reserveCallIndex = db.calls.findIndex((c) => c.name === 'reserve_conversation_turn_v2');
  const completeCallIndex = db.calls.findIndex((c) => c.name === 'complete_conversation_turn');
  assert.ok(reserveCallIndex >= 0, 'reserve_conversation_turn_v2 must be called');
  assert.ok(completeCallIndex > reserveCallIndex, 'complete must follow reserve');

  // Verify stored history contains the persisted messages
  const history = await store.getHistory(agencyA, conversationId);
  assert.equal(history.length, 4);
  assert.equal(history[0].role, 'user');
  assert.equal(history[0].content, 'Looking for an apartment in Downtown');
  assert.equal(history[1].role, 'assistant');
  assert.equal(history[1].content, '');
  assert.equal(history[1].toolCalls?.[0]?.name, TOOL_NAMES.FINALIZE_RESPONSE);
  assert.equal(history[2].role, 'tool');
  assert.equal(history[2].toolCallId, 'chatservice-finalize');
  assert.equal(history[3].role, 'assistant');
  assert.equal(history[3].content, response.message);
  assert.deepEqual(history[3].metadata?.structuredResponse, response.structuredResponse);
});

await test('production-required settings failure releases the turn before any provider call', async () => {
  const db = new FakeTenantDatabase();
  const provider = new MockAIProvider();
  const { service, store } = setupChatService(db, {
    provider,
    requireAgencySettings: true,
    getAgencySettings: async () => { throw new AgencySettingsConfigurationError(); },
  });

  await assert.rejects(
    () => service.processChat(createTenantContext(), baseChatRequest(), { conversationId, idempotencyKey }),
    (error: unknown) => error instanceof AppError && error.statusCode === 503,
  );
  assert.equal(provider.calls.length, 0);
  const turn = await store.findTurnByIdempotencyKey(agencyA, conversationId, idempotencyKey);
  assert.equal(turn, null, 'the failed pre-provider turn reservation is released');
  assert.ok(db.calls.some((call) => call.name === 'release_conversation_turn'));
});

await test('ChatService constructor default requires settings and missing loader prevents provider calls', async () => {
  const db = new FakeTenantDatabase();
  const provider = new MockAIProvider();
  const { service, store } = setupChatService(db, { provider, omitSettingsRequirement: true });
  await assert.rejects(
    () => service.processChat(createTenantContext(), baseChatRequest(), { conversationId, idempotencyKey }),
    (error: unknown) => error instanceof AppError && error.statusCode === 503,
  );
  assert.equal(provider.calls.length, 0);
  assert.ok(db.calls.some((call) => call.name === 'release_conversation_turn'));
  assert.equal(await store.findTurnByIdempotencyKey(agencyA, conversationId, idempotencyKey), null);
});

await test('2. Duplicate in-flight request is rejected with 409 conflict while first request executes', async () => {
  const db = new FakeTenantDatabase();
  db.holdReservation = true;

  const winnerProvider = new MockAIProvider().enqueue(finalizeResponseFixture('winner-finalize'));
  const loserProvider = new MockAIProvider().enqueue({
    role: 'assistant',
    content: 'Loser should never run.',
    finishReason: 'stop',
  });

  const firstHarness = setupChatService(db, { provider: winnerProvider });
  const secondHarness = setupChatService(db, { provider: loserProvider });

  const req = baseChatRequest();
  const opts = { conversationId, idempotencyKey };

  // Launch first request (will hold during reservation)
  const firstPromise = firstHarness.service.processChat(createTenantContext(), req, opts);

  // Wait until first has claimed the reservation in DB
  await db.competitorSeen;

  // Launch second request while first is still in flight in DB
  const secondPromise = secondHarness.service.processChat(createTenantContext(), req, opts);

  // Release the hold so first can complete
  db.releaseClaim();

  const [firstResult, secondResult] = await Promise.allSettled([firstPromise, secondPromise]);

  assert.equal(firstResult.status, 'fulfilled');
  if (firstResult.status === 'fulfilled') {
    assert.equal(firstResult.value.message, 'I understand your request.');
  }

  // Second request must be rejected with 409 conflict
  assert.equal(secondResult.status, 'rejected');
  if (secondResult.status === 'rejected') {
    assert.ok(secondResult.reason instanceof AppError);
    assert.equal(secondResult.reason.statusCode, 409);
    assert.match(secondResult.reason.message, /in flight/i);
  }

  // Critical assertion: Loser never invokes its AI provider
  assert.equal(loserProvider.calls.length, 0, 'Loser AI provider must not be invoked');
  assert.equal(winnerProvider.calls.length, 1, 'Winner AI provider must be called exactly once');
});

await test('3. Completed turn retry replays stored response without executing AI provider or tools', async () => {
  const db = new FakeTenantDatabase();
  const provider = new MockAIProvider().enqueue(finalizeResponseFixture('original-finalize'));

  const { service } = setupChatService(db, { provider });
  const req = baseChatRequest();
  const opts = { conversationId, idempotencyKey };

  // First run: executes AI and stores response
  const firstResponse = await service.processChat(createTenantContext(), req, opts);
  assert.equal(firstResponse.message, 'I understand your request.');
  assert.equal(provider.calls.length, 1);

  // Second run: same key and request -> durable replay
  const replayedResponse = await service.processChat(createTenantContext(), req, opts);
  assert.equal(replayedResponse.message, 'I understand your request.');
  assert.deepEqual(replayedResponse, firstResponse);

  // Provider was NOT invoked a second time
  assert.equal(provider.calls.length, 1, 'Provider must not be invoked on replay of completed turn');
});

await test('4. Provider failure before external mutation returns and persists the deterministic fallback', async () => {
  const db = new FakeTenantDatabase();
  const failProvider = new MockAIProvider();
  // Provider throws error before executing any tools
  failProvider.generateCompletion = async () => {
    throw new Error('AI provider temporarily overloaded');
  };

  const { service } = setupChatService(db, { provider: failProvider });
  const req = baseChatRequest();
  const opts = { conversationId, idempotencyKey };

  const fallbackResponse = await service.processChat(createTenantContext(), req, opts);
  assert.equal(fallbackResponse.message, 'I couldn’t verify that information right now. Please try again or ask me to check the agency catalog.');
  assert.deepEqual(fallbackResponse.structuredResponse, { version: 'chat_response@1', blocks: [] });
  assert.equal(db.turns.get(`${conversationId}:${idempotencyKey}`)?.status, 'completed');
  assert.ok(!db.calls.some((call) => call.name === 'release_conversation_turn'), 'a returned fallback is persisted as a completed turn');

  const retryProvider = new MockAIProvider().enqueue(finalizeResponseFixture('unused-retry-finalize'));
  const retryHarness = setupChatService(db, { provider: retryProvider });
  const replayedResponse = await retryHarness.service.processChat(createTenantContext(), req, opts);
  assert.deepEqual(replayedResponse, fallbackResponse);
  assert.equal(retryProvider.calls.length, 0, 'retry replays the persisted fallback without invoking the provider');
});

await test('Gemini provider failure returns a deterministic fallback without exposing provider or visitor details', async () => {
  const db = new FakeTenantDatabase();
  const provider = new MockAIProvider();
  let providerAttempts = 0;
  provider.generateCompletion = async () => {
    providerAttempts++;
    throw new GeminiProviderError('REQUEST_FAILED', 400, {
      model: 'gemini-2.5-flash',
      diagnostics: { googleCode: 400, validationMessage: 'Invalid schema field: oneOf' },
    });
  };
  const { service } = setupChatService(db, { provider });
  const originalError = console.error;
  const events: Array<{ label: unknown; fields: unknown }> = [];
  console.error = (...args: unknown[]) => { events.push({ label: args[0], fields: args[1] }); };
  let response: ChatResponse;
  try {
    response = await service.processChat(createTenantContext(), baseChatRequest('PRIVATE VISITOR MESSAGE private@example.test'), {
      conversationId, idempotencyKey,
    });
  } finally { console.error = originalError; }
  assert.equal(response.message, 'I couldn’t verify that information right now. Please try again or ask me to check the agency catalog.');
  assert.deepEqual(response.structuredResponse, { version: 'chat_response@1', blocks: [] });
  assert.equal(providerAttempts, 1);
  assert.equal(db.turns.get(`${conversationId}:${idempotencyKey}`)?.status, 'completed');
  assert.equal(events.length, 0, 'the caught provider failure does not create unsafe diagnostics');
  const serialized = JSON.stringify(events);
  for (const sensitive of ['PRIVATE VISITOR MESSAGE', 'private@example.test', 'test-gemini-api-key-never-log', 'Authorization']) {
    assert.equal(serialized.includes(sensitive), false);
  }
});

await test('post-completion persistence diagnostics include correlation and exclude database details', async () => {
  const db = new FakeTenantDatabase();
  db.messageReadErrorAfterComplete = {
    status: 503,
    code: 'PGRST205',
    message: `${secret} visitor-private@example.test private visitor content`,
  };
  let leadQualified = false;
  const provider = new MockAIProvider()
    .enqueue({
      role: 'assistant',
      content: '',
      finishReason: 'tool_calls',
      toolCalls: [{
        id: 'call_qualify_diagnostic',
        name: 'qualify_lead',
        arguments: { intent: 'buy', targetLocations: ['private visitor content'] },
      }],
    })
    .enqueue(finalizeResponseFixture('qualify-finalize'));
  const { service } = setupChatService(db, {
    provider,
    services: {
      leadService: {
        qualifyLead: async () => {
          leadQualified = true;
          return {
            leadId: '90000000-0000-4000-8000-000000000001',
            qualificationStatus: 'qualified',
            isNewLead: true,
            savedCriteria: { intent: 'buy' },
          };
        },
        captureLead: async () => { throw new Error('unused'); },
        getLeadById: async () => null,
      } as ToolExecutorServices['leadService'],
    },
  });
  const originalError = console.error;
  const events: Array<{ label: unknown; fields: unknown }> = [];
  console.error = (...args: unknown[]) => { events.push({ label: args[0], fields: args[1] }); };
  try {
    await assert.rejects(
      service.processChat(createTenantContext(), baseChatRequest('private visitor content'), { conversationId, idempotencyKey }),
      (error: unknown) => error instanceof AppError && error.statusCode === 500 && error.message.includes('Tenant conversation persistence is unavailable or the request is invalid.')
    );
  } finally { console.error = originalError; }

  assert.equal(leadQualified, true);
  assert.equal(db.turns.get(`${conversationId}:${idempotencyKey}`)?.status, 'completed');
  assert.equal(events.length, 1);
  assert.equal(events[0]?.label, '[chat-service] conversation_persistence_verification_failure');
  const fields = events[0]?.fields as Record<string, unknown>;
  assert.deepEqual(fields, {
    operation: 'complete_post_write_verification',
    validationBranch: 'database_read_failure',
    httpStatus: 503,
    databaseCode: 'PGRST205',
    requestId: fields.requestId,
  });
  assert.match(String(fields.requestId), /^[0-9a-f-]{36}$/i);
  const serialized = JSON.stringify(events);
  for (const sensitive of [secret, 'visitor-private@example.test', 'private visitor content', 'call_qualify_diagnostic']) {
    assert.equal(serialized.includes(sensitive), false);
  }
});

await test('5. Failure after external mutation marks turn recovery_required and permanently blocks retries', async () => {
  const db = new FakeTenantDatabase();
  let leadQualified = false;

  const services = createMockServices({
    leadService: {
      qualifyLead: async (_ctx, req) => {
        leadQualified = true;
        return {
          leadId: '90000000-0000-4000-8000-000000000001',
          qualificationStatus: 'qualified' as const,
          isNewLead: true,
          savedCriteria: req,
        };
      },
      captureLead: async () => { throw new Error('unused'); },
      getLeadById: async () => null,
    },
  });

  const provider = new MockAIProvider();
  // Step 1: Model requests qualify_lead tool
  provider.enqueue({
    role: 'assistant',
    content: '',
    finishReason: 'tool_calls',
    toolCalls: [
      {
        id: 'call_qualify_123',
        name: 'qualify_lead',
        arguments: {
          intent: 'buy',
          budgetMax: 3000000,
          currency: 'AED',
          targetLocations: ['Downtown'],
        },
      },
    ],
  });

  // Simulate persistence failure on complete_conversation_turn
  db.failRpc = 'complete_conversation_turn';

  const { service } = setupChatService(db, { provider, services });
  const req = baseChatRequest();
  const opts = { conversationId, idempotencyKey };

  // Chat execution fails at the persistence stage after qualify_lead succeeded
  await assert.rejects(
    service.processChat(createTenantContext(), req, opts),
    (err: unknown) => err instanceof AppError
  );

  // External mutation did occur
  assert.equal(leadQualified, true, 'Lead qualification succeeded prior to persistence failure');

  // Turn must be marked recovery_required, NEVER released
  assert.ok(
    db.calls.some((c) => c.name === 'mark_conversation_turn_recovery_required'),
    'mark_conversation_turn_recovery_required must be called'
  );
  assert.ok(
    !db.calls.some((c) => c.name === 'release_conversation_turn'),
    'release_conversation_turn must NOT be called after mutation'
  );

  const turnRow = db.turns.get(`${conversationId}:${idempotencyKey}`);
  assert.equal(turnRow?.status, 'recovery_required');

  // Subsequent retry with the same key must be rejected with 409 conflict
  const retryProvider = new MockAIProvider().enqueue({
    role: 'assistant',
    content: 'Must not execute.',
    finishReason: 'stop',
  });
  const retryHarness = setupChatService(db, { provider: retryProvider, services });

  await assert.rejects(
    retryHarness.service.processChat(createTenantContext(), req, opts),
    (err: unknown) => {
      assert.ok(err instanceof AppError);
      assert.equal(err.statusCode, 409);
      assert.match(err.message, /recovery is required/i);
      return true;
    }
  );

  // Ensure retry never ran AI engine or duplicate mutation
  assert.equal(retryProvider.calls.length, 0, 'Retry must not invoke AI engine when recovery_required');
});

await test('6. Uncertain completion recovers persisted response on retry without second AI execution', async () => {
  const db = new FakeTenantDatabase();
  db.uncertainComplete = true; // DB completes and commits, but connection drops before returning

  const provider = new MockAIProvider().enqueue(finalizeResponseFixture('uncertain-finalize'));

  const { service } = setupChatService(db, { provider });
  const req = baseChatRequest();
  const opts = { conversationId, idempotencyKey };

  // First request experiences the disconnect after DB commit
  await assert.rejects(
    service.processChat(createTenantContext(), req, opts),
    (err: unknown) => err instanceof AppError && err.statusCode >= 500
  );
  assert.equal(provider.calls.length, 1);

  // Clear fault so DB reads work normally
  db.uncertainComplete = false;

  // Client retries with the same idempotency key
  const retryProvider = new MockAIProvider().enqueue({
    role: 'assistant',
    content: 'Must not execute second time.',
    finishReason: 'stop',
  });
  const retryHarness = setupChatService(db, { provider: retryProvider });

  const recoveredResponse = await retryHarness.service.processChat(createTenantContext(), req, opts);
  assert.equal(recoveredResponse.message, 'I understand your request.');

  // Verify provider was bypassed on recovery
  assert.equal(retryProvider.calls.length, 0, 'Retry recovered completed turn without invoking AI engine');
});

await test('7. Idempotency key reuse with different message throws 409 conflict without invoking AI', async () => {
  const db = new FakeTenantDatabase();
  const provider = new MockAIProvider().enqueue(finalizeResponseFixture('first-message-finalize'));

  const { service } = setupChatService(db, { provider });
  const opts = { conversationId, idempotencyKey };

  // First request completes
  await service.processChat(createTenantContext(), baseChatRequest('First message'), opts);
  assert.equal(provider.calls.length, 1);

  // Second request uses same idempotency key with a DIFFERENT message
  const competitorProvider = new MockAIProvider().enqueue({
    role: 'assistant',
    content: 'Must not execute.',
    finishReason: 'stop',
  });
  const competitorHarness = setupChatService(db, { provider: competitorProvider });

  await assert.rejects(
    competitorHarness.service.processChat(createTenantContext(), baseChatRequest('Different message payload'), opts),
    (err: unknown) => {
      assert.ok(err instanceof AppError);
      assert.equal(err.statusCode, 409);
      assert.match(err.message, /different request payload/i);
      return true;
    }
  );

  assert.equal(competitorProvider.calls.length, 0, 'Mismatched fingerprint must not invoke AI engine');
});

await test('8. Request with selectedViewingSlotId includes slot ID in fingerprint and rejects mismatch', async () => {
  const db = new FakeTenantDatabase();
  const provider = new MockAIProvider().enqueue(finalizeResponseFixture('slot-selected-finalize'));

  const { service } = setupChatService(db, { provider });
  const opts = { conversationId, idempotencyKey };

  const requestWithSlot: ChatRequest = {
    ...baseChatRequest('Book this slot'),
    selectedViewingSlotId: '11111111-1111-4111-8111-111111111111',
  };

  // First request completes with slot 1
  await service.processChat(createTenantContext(), requestWithSlot, opts);
  assert.equal(provider.calls.length, 1);

  // Second request uses same idempotency key with DIFFERENT slot ID
  const requestWithDifferentSlot: ChatRequest = {
    ...baseChatRequest('Book this slot'),
    selectedViewingSlotId: '22222222-2222-4222-8222-222222222222',
  };

  const secondProvider = new MockAIProvider();
  const secondHarness = setupChatService(db, { provider: secondProvider });

  await assert.rejects(
    secondHarness.service.processChat(createTenantContext(), requestWithDifferentSlot, opts),
    (err: unknown) => {
      assert.ok(err instanceof AppError);
      assert.equal(err.statusCode, 409);
      assert.match(err.message, /different request payload/i);
      return true;
    }
  );

  assert.equal(secondProvider.calls.length, 0, 'Different slot ID changed fingerprint; AI not invoked');
});

await test('9. Cross-tenant rejection: store bound to agencyA rejects request for agencyB', async () => {
  const db = new FakeTenantDatabase();
  const provider = new MockAIProvider();

  // Store is configured with client bound to agencyA
  const { service } = setupChatService(db, { agencyId: agencyA, provider });

  // Context claims agencyB
  const contextAgencyB = createTenantContext(agencyB);

  await assert.rejects(
    service.processChat(contextAgencyB, baseChatRequest(), {
      conversationId,
      idempotencyKey,
    }),
    (err: unknown) => {
      assert.ok(err instanceof TenantConversationStoreError);
      assert.equal(err.kind, 'identity');
      return true;
    }
  );

  assert.equal(provider.calls.length, 0, 'Cross-tenant request must fail before AI engine invocation');
});

await test('10. Multi-round tool execution persists messages in canonical order with monotonic turn_ordinal', async () => {
  const db = new FakeTenantDatabase();
  const provider = new MockAIProvider();

  // Round 1: Model requests search_properties
  provider.enqueue({
    role: 'assistant',
    content: '',
    finishReason: 'tool_calls',
    toolCalls: [
      {
        id: 'call_search_1',
        name: 'search_properties',
        arguments: {
          city: 'Dubai',
          propertyType: 'apartment',
        },
      },
    ],
  });

  // Round 2: Model selects the verified property for deterministic presentation.
  provider.enqueue(finalizeResponseFixture('search-finalize', {
    version: 'response_plan@1',
    speechAct: 'present_results',
    propertyIds: ['80000000-0000-4000-8000-000000000001'],
  }));

  const { service, store } = setupChatService(db, { provider });
  const response = await service.processChat(createTenantContext(), baseChatRequest('Search for Dubai apartments'), {
    conversationId,
    idempotencyKey,
  });

  assert.equal(response.message, 'Here is the information I could verify from the available records.');
  assert.equal(provider.calls.length, 2, 'Two model rounds executed');

  // Verify canonical sequence in persisted history
  const history = await store.getHistory(agencyA, conversationId);
  assert.equal(history.length, 6, 'Six messages in turn: search call/result, finalize call/result, and rendered response');

  assert.equal(history[0].role, 'user');
  assert.equal(history[0].content, 'Search for Dubai apartments');

  assert.equal(history[1].role, 'assistant');
  assert.ok(history[1].toolCalls && history[1].toolCalls.length === 1);
  assert.equal(history[1].toolCalls[0].name, 'search_properties');

  assert.equal(history[2].role, 'tool');
  assert.equal(history[2].toolCallId, 'call_search_1');
  assert.equal(history[2].name, 'search_properties');

  assert.equal(history[3].role, 'assistant');
  assert.equal(history[3].content, '');
  assert.equal(history[3].toolCalls?.[0]?.name, TOOL_NAMES.FINALIZE_RESPONSE);

  assert.equal(history[4].role, 'tool');
  assert.equal(history[4].toolCallId, 'search-finalize');
  assert.equal(history[4].name, TOOL_NAMES.FINALIZE_RESPONSE);

  assert.equal(history[5].role, 'assistant');
  assert.equal(history[5].content, response.message);
  assert.deepEqual(history[5].metadata?.structuredResponse, response.structuredResponse);

  // Verify database rows have sequential ordinals 0, 1, 2, 3
  const storedMessages = db.messages.filter((m) => m.conversation_id === conversationId);
  assert.equal(storedMessages.length, 6);
  for (let i = 0; i < 6; i++) {
    assert.equal(storedMessages[i].turn_ordinal, i);
  }
});

await test('11. Stale in-flight turn (>15 min) is transitioned to recovery_required on next reservation attempt', async () => {
  const db = new FakeTenantDatabase();

  // Create an in-flight turn that was reserved 20 minutes ago
  const staleTimestamp = BASE_TIMESTAMP - 20 * 60_000;
  db.currentTime = staleTimestamp;

  const { store } = setupChatService(db, {
    staleAfterMs: 15 * 60_000,
  });

  // Simulate stale reservation in DB
  const reservation = await store.reserveTurn(agencyA, conversationId, idempotencyKey, 'a'.repeat(64));
  assert.equal(reservation.state, 'reserved');

  // Fast forward time by 20 minutes
  db.currentTime = BASE_TIMESTAMP;

  // New reservation attempt with same key sees the turn is > 15 minutes old and invokes recover_stale_conversation_turn
  const staleCheck = await store.reserveTurn(agencyA, conversationId, idempotencyKey, 'a'.repeat(64));
  assert.equal(staleCheck.state, 'recovery_required');

  // Verify DB turn was updated
  const turnRow = db.turns.get(`${conversationId}:${idempotencyKey}`);
  assert.equal(turnRow?.status, 'recovery_required');
});

console.log(`\nAll ${passed} ChatService tenant integration tests passed successfully.`);
