import assert from 'node:assert/strict';
import { AppError } from '../src/lib/security/errors.ts';
import { MockAIProvider } from '../src/providers/ai/mock-provider.ts';
import {
  ChatService,
  createAIEngine,
  TurnMutex,
} from '../src/modules/chat/index.ts';
import {
  SupabaseTenantConversationStore,
  TenantConversationIdempotencyManager,
} from '../src/modules/tenant/supabase-tenant-conversation-store.ts';
import type { ITenantDatabaseClient, TenantContext } from '../src/types/tenant.ts';
import type { ChatRequest } from '../src/types/api.ts';
import type { ToolExecutorServices } from '../src/modules/chat/tool-executor.ts';
import type { Property } from '../src/types/database.ts';

const agencyA = '10000000-0000-4000-8000-000000000001';
const conversationId = '30000000-0000-4000-8000-000000000003';
const sessionId = '40000000-0000-4000-8000-000000000004';
const idempotencyKey = '50000000-0000-4000-8000-000000000005';
const secret = 'db-secret-must-never-leak';
const BASE_TIMESTAMP = Date.parse('2026-11-20T10:00:00.000Z');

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

        return { data: { reservation_claimed: claimed, turn: row }, error: null } as never;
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
}

function setupChatService(db: FakeTenantDatabase, options: TestHarnessOptions = {}) {
  const agency = options.agencyId ?? agencyA;
  const client = db.client(agency);
  const store = new SupabaseTenantConversationStore(client, {
    now: () => db.currentTime,
  });
  const idempotencyManager = new TenantConversationIdempotencyManager(store);
  const turnMutex = new TurnMutex();
  const provider = options.provider ?? new MockAIProvider();
  const services = createMockServices(options.services);
  const aiEngine = createAIEngine(provider, services);

  const service = new ChatService({
    requireAgencySettings: false,
    aiEngine,
    conversationStore: store,
    turnMutex,
    idempotencyManager,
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
// Uncertain Tool Mutation Outcomes and Retry Safety Test Suite
// -----------------------------------------------------------------------------

console.log('\n--- Phase 9J.3.2: Uncertain Tool Mutation Outcomes & Retry Safety ---');

await test('1. Mutation succeeds in underlying service but response is lost/throws -> marked recovery_required, NOT released', async () => {
  const db = new FakeTenantDatabase();
  let externalMutationExecuted = false;

  const services = createMockServices({
    leadService: {
      qualifyLead: async () => {
        // The underlying operation succeeds in external database/CRM
        externalMutationExecuted = true;
        // Then response transmission fails / connection is severed
        throw new Error('Connection reset by peer after commit');
      },
      captureLead: async () => { throw new Error('unused'); },
      getLeadById: async () => null,
    },
  });

  const provider = new MockAIProvider().enqueue({
    role: 'assistant',
    content: '',
    finishReason: 'tool_calls',
    toolCalls: [
      {
        id: 'call_qualify_1',
        name: 'qualify_lead',
        arguments: { intent: 'buy', budgetMax: 5000000 },
      },
    ],
  });

  const { service } = setupChatService(db, { provider, services });
  const req = baseChatRequest();
  const opts = { conversationId, idempotencyKey };

  // Chat request fails because tool response threw
  await assert.rejects(
    service.processChat(createTenantContext(), req, opts),
    (err: unknown) => {
      assert.ok(err instanceof AppError);
      assert.match(err.message, /Connection reset by peer after commit/);
      return true;
    }
  );

  // External mutation DID execute
  assert.equal(externalMutationExecuted, true);

  // Invariant check: Reservation was NOT released!
  const releaseCalls = db.calls.filter((c) => c.name === 'release_conversation_turn');
  assert.equal(releaseCalls.length, 0, 'Must NOT release turn reservation when mutation was attempted');

  // Invariant check: Reservation was marked recovery_required
  const recoveryCalls = db.calls.filter((c) => c.name === 'mark_conversation_turn_recovery_required');
  assert.ok(recoveryCalls.length >= 1, 'Must mark turn recovery_required when mutation outcome is uncertain');

  const turnRow = db.turns.get(`${conversationId}:${idempotencyKey}`);
  assert.equal(turnRow?.status, 'recovery_required');
  assert.match(String(turnRow?.recovery_reason), /attempted, but its outcome could not be confirmed safely/i);
});

await test('2. Mutation performs side effect and then throws -> marked recovery_required, NOT released', async () => {
  const db = new FakeTenantDatabase();
  let sideEffectRecorded = false;

  const services = createMockServices({
    leadService: {
      qualifyLead: async () => {
        sideEffectRecorded = true;
        throw new Error('Post-mutation webhook failure');
      },
      captureLead: async () => { throw new Error('unused'); },
      getLeadById: async () => null,
    },
  });

  const provider = new MockAIProvider().enqueue({
    role: 'assistant',
    content: '',
    finishReason: 'tool_calls',
    toolCalls: [
      {
        id: 'call_qualify_2',
        name: 'qualify_lead',
        arguments: { intent: 'rent', budgetMax: 150000 },
      },
    ],
  });

  const { service } = setupChatService(db, { provider, services });
  const req = baseChatRequest();
  const opts = { conversationId, idempotencyKey };

  await assert.rejects(
    service.processChat(createTenantContext(), req, opts),
    (err: unknown) => err instanceof AppError
  );

  assert.equal(sideEffectRecorded, true);

  // Reservation must NOT be released
  const releaseCalls = db.calls.filter((c) => c.name === 'release_conversation_turn');
  assert.equal(releaseCalls.length, 0);

  const turnRow = db.turns.get(`${conversationId}:${idempotencyKey}`);
  assert.equal(turnRow?.status, 'recovery_required');
});

await test('3. Mutation fails before performing any side effect -> safely released, permitting immediate retry', async () => {
  const db = new FakeTenantDatabase();
  let mutationDispatched = false;

  const services = createMockServices({
    leadService: {
      qualifyLead: async () => {
        mutationDispatched = true;
        return {
          leadId: '90000000-0000-4000-8000-000000000001',
          qualificationStatus: 'qualified' as const,
          isNewLead: true,
          savedCriteria: {},
        };
      },
      captureLead: async () => { throw new Error('unused'); },
      getLeadById: async () => null,
    },
  });

  const provider = new MockAIProvider();
  let round = 0;
  provider.generateCompletion = async () => {
    round++;
    if (round === 1) {
      return {
        message: {
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: 'call_invalid_1',
              name: 'qualify_lead',
              arguments: {}, // Invalid: schema requires at least one qualification field
            },
          ],
        },
        finishReason: 'tool_calls',
      };
    }
    throw new Error('Provider connection failed after pre-check tool rejection');
  };

  const { service } = setupChatService(db, { provider, services });
  const req = baseChatRequest();
  const opts = { conversationId, idempotencyKey };

  await assert.rejects(
    service.processChat(createTenantContext(), req, opts),
    (err: unknown) => err instanceof AppError
  );

  // Crucial check: Mutation service was NEVER dispatched
  assert.equal(mutationDispatched, false, 'No mutation side effect must occur on pre-execution validation failure');

  // Since NO mutation was attempted, reservation MUST be safely released
  const releaseCalls = db.calls.filter((c) => c.name === 'release_conversation_turn');
  assert.equal(releaseCalls.length, 1, 'Reservation must be released when failure occurred before mutation');
  assert.equal(db.turns.size, 0, 'In-flight turn deleted so client can retry');

  // Verify immediate retry succeeds with a succeeding provider
  const retryProvider = new MockAIProvider().enqueue({
    role: 'assistant',
    content: 'Retry succeeded cleanly.',
    finishReason: 'stop',
  });
  const retryHarness = setupChatService(db, { provider: retryProvider, services });
  const retryResponse = await retryHarness.service.processChat(createTenantContext(), req, opts);

  assert.equal(retryResponse.message, 'Retry succeeded cleanly.');
  assert.equal(retryProvider.calls.length, 1);
});

await test('4. Retry after uncertain mutation does NOT execute the mutation again', async () => {
  const db = new FakeTenantDatabase();
  let mutationExecutionCount = 0;

  const services = createMockServices({
    leadService: {
      qualifyLead: async () => {
        mutationExecutionCount++;
        throw new Error('Transient network error after DB commit');
      },
      captureLead: async () => { throw new Error('unused'); },
      getLeadById: async () => null,
    },
  });

  const provider = new MockAIProvider().enqueue({
    role: 'assistant',
    content: '',
    finishReason: 'tool_calls',
    toolCalls: [
      {
        id: 'call_qualify_3',
        name: 'qualify_lead',
        arguments: { intent: 'buy', budgetMax: 2000000 },
      },
    ],
  });

  const { service } = setupChatService(db, { provider, services });
  const req = baseChatRequest();
  const opts = { conversationId, idempotencyKey };

  // First request fails after mutation was dispatched
  await assert.rejects(service.processChat(createTenantContext(), req, opts));
  assert.equal(mutationExecutionCount, 1);

  // Now, client retries with the SAME idempotency key and payload
  const retryProvider = new MockAIProvider().enqueue({
    role: 'assistant',
    content: 'Should never run.',
    finishReason: 'stop',
  });
  const retryHarness = setupChatService(db, { provider: retryProvider, services });

  await assert.rejects(
    retryHarness.service.processChat(createTenantContext(), req, opts),
    (err: unknown) => {
      assert.ok(err instanceof AppError);
      assert.equal(err.statusCode, 409);
      assert.match(err.message, /manual recovery is required/i);
      return true;
    }
  );

  // Invariant verification: Mutation was NOT executed a second time!
  assert.equal(mutationExecutionCount, 1, 'Mutation must not execute a second time on retry');
  assert.equal(retryProvider.calls.length, 0, 'Retry must not invoke AI engine');
});

await test('5. Normal completed mutation still replays correctly on retry without re-executing', async () => {
  const db = new FakeTenantDatabase();
  let mutationCount = 0;

  const services = createMockServices({
    leadService: {
      qualifyLead: async (_ctx, req) => {
        mutationCount++;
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
  provider.enqueue({
    role: 'assistant',
    content: '',
    finishReason: 'tool_calls',
    toolCalls: [
      {
        id: 'call_qualify_normal',
        name: 'qualify_lead',
        arguments: { intent: 'buy', budgetMax: 4000000 },
      },
    ],
  });
  provider.enqueue({
    role: 'assistant',
    content: 'Your preferences have been saved.',
    finishReason: 'stop',
  });

  const { service } = setupChatService(db, { provider, services });
  const req = baseChatRequest();
  const opts = { conversationId, idempotencyKey };

  // First run: executes mutation cleanly
  const response = await service.processChat(createTenantContext(), req, opts);
  assert.equal(response.message, 'Your preferences have been saved.');
  assert.equal(mutationCount, 1);
  assert.equal(provider.calls.length, 2);

  // Second run: retry with identical key -> durable replay
  const replayProvider = new MockAIProvider();
  const replayHarness = setupChatService(db, { provider: replayProvider, services });

  const replayResponse = await replayHarness.service.processChat(createTenantContext(), req, opts);
  assert.equal(replayResponse.message, 'Your preferences have been saved.');
  assert.equal(mutationCount, 1, 'Replay must NOT execute the mutation tool again');
  assert.equal(replayProvider.calls.length, 0, 'Replay must NOT invoke the AI provider');
});

await test('6. Read-only tool failures retain their existing behavior (release turn for safe retry)', async () => {
  const db = new FakeTenantDatabase();
  let searchAttempted = false;

  const services = createMockServices({
    propertyService: {
      searchProperties: async () => {
        searchAttempted = true;
        throw new Error('Property catalog database index timeout');
      },
      getPropertyById: async () => null,
    },
  });

  const provider = new MockAIProvider();
  let round = 0;
  provider.generateCompletion = async () => {
    round++;
    if (round === 1) {
      return {
        message: {
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: 'call_search_fail',
              name: 'search_properties',
              arguments: { city: 'Dubai' },
            },
          ],
        },
        finishReason: 'tool_calls',
      };
    }
    throw new Error('Provider network disconnect during read-only tool response');
  };

  const { service } = setupChatService(db, { provider, services });
  const req = baseChatRequest();
  const opts = { conversationId, idempotencyKey };

  await assert.rejects(
    service.processChat(createTenantContext(), req, opts),
    (err: unknown) => err instanceof AppError
  );

  assert.equal(searchAttempted, true);

  // Invariant: Read-only tool failure must RELEASE the reservation, allowing retry
  const releaseCalls = db.calls.filter((c) => c.name === 'release_conversation_turn');
  assert.equal(releaseCalls.length, 1, 'Read-only tool failure must release the turn reservation');

  const recoveryCalls = db.calls.filter((c) => c.name === 'mark_conversation_turn_recovery_required');
  assert.equal(recoveryCalls.length, 0, 'Read-only tool failure must NOT mark recovery_required');

  // Subsequent retry succeeds when service recovers
  const succeedServices = createMockServices();
  const retryProvider = new MockAIProvider().enqueue({
    role: 'assistant',
    content: 'Search retry succeeded.',
    finishReason: 'stop',
  });
  const retryHarness = setupChatService(db, { provider: retryProvider, services: succeedServices });
  const retryResponse = await retryHarness.service.processChat(createTenantContext(), req, opts);

  assert.equal(retryResponse.message, 'Search retry succeeded.');
  assert.equal(retryProvider.calls.length, 1);
});

console.log(`\nAll ${passed} uncertain mutation safety & retry regression tests passed successfully.\n`);
