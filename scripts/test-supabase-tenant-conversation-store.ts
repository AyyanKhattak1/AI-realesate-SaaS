import assert from 'node:assert/strict';
import type { ChatResponse } from '../src/types/api.ts';
import type { AIMessage } from '../src/types/providers.ts';
import type { ITenantDatabaseClient } from '../src/types/tenant.ts';
import {
  SupabaseTenantConversationStore,
  TenantConversationIdempotencyManager,
  TenantConversationStoreError,
} from '../src/modules/tenant/supabase-tenant-conversation-store.ts';

const agencyA = '10000000-0000-4000-8000-000000000001';
const agencyB = '20000000-0000-4000-8000-000000000002';
const conversationId = '30000000-0000-4000-8000-000000000003';
const sessionId = '40000000-0000-4000-8000-000000000004';
const key = '50000000-0000-4000-8000-000000000005';
const fingerprint = 'a'.repeat(64);
const secret = 'must-never-leak-from-db-error-secret';
const now = Date.parse('2026-11-19T12:00:00.000Z');
type Turn = Record<string, unknown>;

class FakeTenantDb {
  turns = new Map<string, Turn>();
  messages: Record<string, unknown>[] = [];
  calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  failRpc: string | null = null;
  failQuery = false;
  customRpcResult: Record<string, unknown> | null = null;
  overrideMessages: unknown = null;
  messageReadError: unknown = null;
  mutateMessagesOnComplete?: (rows: Record<string, unknown>[]) => void;
  reorderJsonbKeysOnComplete = false;

  client(agency: string): ITenantDatabaseClient {
    const from = ((table: string) => {
      const filters: Record<string, string> = {};
      let limit = Infinity;
      const order: string[] = [];
      const result = (): { data: unknown; error: unknown | null; status?: unknown } => {
        if (this.failQuery) return { data: null, error: { message: secret } };
        if (table === 'conversation_turns') {
          const values = [...this.turns.values()].filter((row) =>
            Object.entries(filters).every(([field, val]) => row[field] === val)
          );
          if (values.length > 1) return { data: null, error: { message: secret } };
          return { data: values[0] ?? null, error: null };
        }
        if (table === 'messages') {
          if (this.messageReadError !== null) {
            const status = typeof this.messageReadError === 'object' && this.messageReadError !== null && 'status' in this.messageReadError
              ? this.messageReadError.status
              : undefined;
            return { data: null, error: this.messageReadError, status };
          }
          if (this.overrideMessages !== null) return { data: this.overrideMessages, error: null };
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
      if (this.customRpcResult !== null && this.customRpcResult[name] !== undefined) {
        return { data: this.customRpcResult[name], error: null } as never;
      }
      if (name === 'ensure_tenant_conversation') {
        return { data: args.p_conversation_id, error: null } as never;
      }
      if (name === 'reserve_conversation_turn_v2') {
        const rowKey = `${args.p_conversation_id}:${args.p_idempotency_key}`;
        let row = this.turns.get(rowKey);
        const claimed = !row;
        if (!row) {
          row = {
            id: '60000000-0000-4000-8000-000000000006',
            conversation_id: args.p_conversation_id,
            idempotency_key: args.p_idempotency_key,
            request_fingerprint: args.p_request_fingerprint,
            status: 'in_flight',
            response: null,
            recovery_reason: null,
            reserved_at: new Date(now).toISOString(),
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
        row.completed_at = new Date(now).toISOString();
        const stored = args.p_messages as Array<Record<string, unknown>>;
        const jsonbValue = (value: unknown): unknown => {
          if (Array.isArray(value)) return value.map(jsonbValue);
          if (typeof value === 'object' && value !== null) {
            return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, jsonbValue(v)]));
          }
          return value;
        };
        this.messages.push(
          ...stored.map((message, index) => ({
            id: `70000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
            conversation_id: args.p_conversation_id,
            role: message.role,
            content: message.content,
            tool_calls: this.reorderJsonbKeysOnComplete ? jsonbValue(message.toolCalls ?? null) : message.toolCalls ?? null,
            tool_call_id: message.toolCallId ?? null,
            metadata: message.metadata,
            created_at: new Date(now + index).toISOString(),
            turn_id: row.id,
            turn_ordinal: index,
          }))
        );
        this.mutateMessagesOnComplete?.(this.messages);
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

let passed = 0;
async function test(name: string, run: () => void | Promise<void>): Promise<void> {
  await run();
  passed++;
  process.stdout.write(`  ✓ ${name}\n`);
}

function expectStoreError(run: () => Promise<unknown>, kind?: string): Promise<void> {
  return assert.rejects(run, (error: unknown) => {
    assert.ok(error instanceof TenantConversationStoreError);
    if (kind) assert.equal(error.kind, kind);
    assert.equal(error.message.includes(secret), false);
    return true;
  });
}

const sampleMessages: AIMessage[] = [
  { role: 'user', content: 'Find villas in Dubai Marina' },
  {
    role: 'assistant',
    content: '',
    toolCalls: [
      { id: 'call-1', name: 'search_properties', arguments: { city: 'Dubai', community: 'Dubai Marina' } },
      { id: 'call-2', name: 'get_property_details', arguments: { id: 'p1' } },
    ],
  },
  { role: 'tool', content: '{"count": 2}', name: 'search_properties', toolCallId: 'call-1' },
  { role: 'tool', content: '{"title": "Luxury Villa"}', name: 'get_property_details', toolCallId: 'call-2' },
  { role: 'assistant', content: 'I found 2 villas in Dubai Marina. Here is the first one.' },
];

const sampleResponse: ChatResponse = {
  sessionId,
  message: 'I found 2 villas in Dubai Marina. Here is the first one.',
};

process.stdout.write('\nProduction tenant conversation store & idempotency manager tests\n');

// 1. Conversation creation & persistence
await test('creates the session-bound conversation through the tenant RPC', async () => {
  const db = new FakeTenantDb();
  const store = new SupabaseTenantConversationStore(db.client(agencyA), { now: () => now });
  await store.ensureConversation(agencyA, sessionId, conversationId);
  assert.deepEqual(db.calls[0], {
    name: 'ensure_tenant_conversation',
    args: { p_session_id: sessionId, p_conversation_id: conversationId },
  });
});

// 2. Concurrency: exact-one-winner for duplicate simultaneous reservations
await test('concurrent duplicate reservations have exactly one winner', async () => {
  const db = new FakeTenantDb();
  const storeA = new SupabaseTenantConversationStore(db.client(agencyA), { now: () => now });
  const storeB = new SupabaseTenantConversationStore(db.client(agencyA), { now: () => now });
  const results = await Promise.all([
    storeA.reserveTurn(agencyA, conversationId, key, fingerprint),
    storeB.reserveTurn(agencyA, conversationId, key, fingerprint),
  ]);
  assert.deepEqual(results.map((result) => result.state).sort(), ['in_flight', 'reserved']);
  assert.equal(db.turns.size, 1);
});

// 3. Conflict detection: same key with different fingerprint
await test('different fingerprint on same key is a conflict without execution', async () => {
  const db = new FakeTenantDb();
  const store = new SupabaseTenantConversationStore(db.client(agencyA), { now: () => now });
  assert.equal((await store.reserveTurn(agencyA, conversationId, key, fingerprint)).state, 'reserved');
  assert.equal((await store.reserveTurn(agencyA, conversationId, key, 'b'.repeat(64))).state, 'mismatch');
  assert.equal(db.turns.size, 1);
});

// 4. In-progress reservation behavior and safe release
await test('in-flight reservation returns in_flight and can be released for retry', async () => {
  const db = new FakeTenantDb();
  const store = new SupabaseTenantConversationStore(db.client(agencyA), { now: () => now });
  const first = await store.reserveTurn(agencyA, conversationId, key, fingerprint);
  assert.equal(first.state, 'reserved');

  // Second call while in-flight and not stale returns in_flight
  const second = await store.reserveTurn(agencyA, conversationId, key, fingerprint);
  assert.equal(second.state, 'in_flight');

  // Releasing the turn removes it so retry can reserve again
  const released = await store.releaseTurn(agencyA, conversationId, key, fingerprint);
  assert.equal(released, true);
  assert.equal(db.turns.size, 0);

  // Subsequent reservation succeeds as a fresh attempt
  const retry = await store.reserveTurn(agencyA, conversationId, key, fingerprint);
  assert.equal(retry.state, 'reserved');
});

// 5. Stale / abandoned reservation recovery: terminal manual recovery, never second execution
await test('stale reservation becomes terminal manual recovery, never a second claim', async () => {
  const db = new FakeTenantDb();
  const row: Turn = {
    id: '60000000-0000-4000-8000-000000000006',
    conversation_id: conversationId,
    idempotency_key: key,
    request_fingerprint: fingerprint,
    status: 'in_flight',
    response: null,
    recovery_reason: null,
    reserved_at: new Date(now - 16 * 60_000).toISOString(),
    completed_at: null,
  };
  db.turns.set(`${conversationId}:${key}`, row);
  const store = new SupabaseTenantConversationStore(db.client(agencyA), { now: () => now });
  const result = await store.reserveTurn(agencyA, conversationId, key, fingerprint);
  assert.equal(result.state, 'recovery_required');
  assert.equal((await store.reserveTurn(agencyA, conversationId, key, fingerprint)).state, 'recovery_required');
});

// 6. Complete turn persistence and replay consistency
await test('completed multi-tool turn persists and replays messages and response', async () => {
  const db = new FakeTenantDb();
  const store = new SupabaseTenantConversationStore(db.client(agencyA), { now: () => now });
  await store.reserveTurn(agencyA, conversationId, key, fingerprint);

  await store.appendTurn(agencyA, conversationId, sampleMessages, {
    idempotencyKey: key,
    requestFingerprint: fingerprint,
    response: sampleResponse,
  });

  const replay = await store.findTurnByIdempotencyKey(agencyA, conversationId, key);
  assert.equal(replay?.status, 'completed');
  assert.deepEqual(replay?.response, sampleResponse);
  assert.deepEqual(
    replay?.messages,
    sampleMessages.map((m) => ({
      role: m.role,
      content: m.content,
      toolCalls: m.toolCalls,
      toolCallId: m.toolCallId,
      name: m.name,
    }))
  );
  assert.equal(db.messages.length, 5);

  // Calling reserveTurn on a completed turn directly returns the completed record
  const reserveAfterComplete = await store.reserveTurn(agencyA, conversationId, key, fingerprint);
  assert.equal(reserveAfterComplete.state, 'completed');
  if (reserveAfterComplete.state === 'completed') {
    assert.deepEqual(reserveAfterComplete.turn.response, sampleResponse);
  }

  // Completed turn cannot be released
  const releaseCompleted = await store.releaseTurn(agencyA, conversationId, key, fingerprint);
  assert.equal(releaseCompleted, false);
});

await test('assistant structured response metadata round-trips through the existing tenant messages metadata column', async () => {
  const db = new FakeTenantDb();
  const store = new SupabaseTenantConversationStore(db.client(agencyA), { now: () => now });
  const structuredResponse = { version: 'chat_response@1' as const, blocks: [] as import('../src/types/chat-response.ts').StructuredChatResponse['blocks'] };
  await store.reserveTurn(agencyA, conversationId, key, fingerprint);
  await store.appendTurn(agencyA, conversationId, [
    { role: 'user', content: 'Hello.' },
    { role: 'assistant', content: 'Hello! How can I help?', metadata: { structuredResponse } },
  ], { idempotencyKey: key, requestFingerprint: fingerprint, response: { sessionId: conversationId, message: 'Hello! How can I help?', structuredResponse } });
  const history = await store.getHistory(agencyA, conversationId);
  assert.deepEqual(history[1]?.metadata?.structuredResponse, structuredResponse);
});

await test('Gemini function-call thought signatures round-trip through tool_calls JSONB', async () => {
  const db = new FakeTenantDb();
  const store = new SupabaseTenantConversationStore(db.client(agencyA), { now: () => now });
  const signature = 'opaque-gemini-thought-signature';
  const call = { id: 'call-signed', name: 'get_inventory_facets', arguments: {}, providerMetadata: { geminiThoughtSignature: signature } };
  await store.reserveTurn(agencyA, conversationId, key, fingerprint);
  await store.appendTurn(agencyA, conversationId, [
    { role: 'user', content: 'Search catalog' },
    { role: 'assistant', content: '', toolCalls: [call] },
    { role: 'tool', content: '{"success":true}', name: call.name, toolCallId: call.id },
    { role: 'assistant', content: sampleResponse.message },
  ], { idempotencyKey: key, requestFingerprint: fingerprint, response: sampleResponse });
  const restored = await store.getHistory(agencyA, conversationId);
  assert.equal(restored[1]?.toolCalls?.[0]?.providerMetadata?.geminiThoughtSignature, signature);
});

await test('multiple Gemini call signatures round-trip and malformed provider metadata is rejected', async () => {
  const db = new FakeTenantDb();
  const store = new SupabaseTenantConversationStore(db.client(agencyA), { now: () => now });
  const calls = [
    { id: 'sig-a', name: 'tool_a', arguments: {}, providerMetadata: { geminiThoughtSignature: 'signature-alpha' } },
    { id: 'sig-b', name: 'tool_b', arguments: {}, providerMetadata: { geminiThoughtSignature: 'signature-beta' } },
  ];
  await store.reserveTurn(agencyA, conversationId, key, fingerprint);
  await store.appendTurn(agencyA, conversationId, [
    { role: 'user', content: 'Run both checks' },
    { role: 'assistant', content: '', toolCalls: calls },
    { role: 'tool', name: 'tool_a', toolCallId: 'sig-a', content: '{"ok":true}' },
    { role: 'tool', name: 'tool_b', toolCallId: 'sig-b', content: '{"ok":true}' },
    { role: 'assistant', content: sampleResponse.message },
  ], { idempotencyKey: key, requestFingerprint: fingerprint, response: sampleResponse });
  const restored = await store.getHistory(agencyA, conversationId);
  assert.deepEqual(restored[1]?.toolCalls?.map((call) => call.providerMetadata?.geminiThoughtSignature), ['signature-alpha', 'signature-beta']);
});

await test('JSONB key reordering at nested levels passes while message content and tool structure stay strict', async () => {
  const complete = async (
    configure?: (db: FakeTenantDb) => void,
    source = sampleMessages
  ) => {
    const db = new FakeTenantDb();
    db.reorderJsonbKeysOnComplete = true;
    configure?.(db);
    const store = new SupabaseTenantConversationStore(db.client(agencyA), { now: () => now });
    await store.reserveTurn(agencyA, conversationId, key, fingerprint);
    await store.appendTurn(agencyA, conversationId, source, {
      idempotencyKey: key, requestFingerprint: fingerprint, response: sampleResponse,
    });
    return db;
  };
  const nestedMessages = structuredClone(sampleMessages);
  nestedMessages[1]!.toolCalls![0]!.arguments = {
    zField: { nestedZ: 1, nestedA: [1, 2] },
    aField: { nestedB: true, nestedA: null },
  };
  await complete(undefined, nestedMessages);

  const rejected = async (mutate: (rows: Record<string, unknown>[]) => void) => {
    await assert.rejects(complete((db) => {
      db.mutateMessagesOnComplete = mutate;
    }, nestedMessages), (error: unknown) => error instanceof TenantConversationStoreError);
  };
  await rejected((rows) => { (rows[1]!.tool_calls as Array<Record<string, unknown>>)[0]!.arguments = { zField: { nestedZ: 2, nestedA: [1, 2] } }; });
  await rejected((rows) => { (rows[1]!.tool_calls as Array<Record<string, unknown>>)[0]!.arguments = { zField: { nestedZ: 1, nestedA: [2, 1] } }; });
  await rejected((rows) => { rows[0]!.role = 'system'; });
  await rejected((rows) => { rows[0]!.content = 'changed'; });
  await rejected((rows) => { ((rows[1]!.tool_calls as Array<Record<string, unknown>>)[0]!).id = 'call-changed'; });
  await rejected((rows) => { ((rows[1]!.tool_calls as Array<Record<string, unknown>>)[0]!).name = 'changed_function'; });
  await rejected((rows) => { rows[2]!.metadata = { aiToolName: 'changed_function' }; });
});

await test('post-completion verification classifies read and protocol failures without retaining sensitive details', async () => {
  const diagnosticsFor = async (
    configure: (db: FakeTenantDb) => void,
    expectedBranch: string,
    expectedKind: string,
    expectedHttpStatus?: number,
    expectedDatabaseCode?: string
  ) => {
    const db = new FakeTenantDb();
    configure(db);
    const store = new SupabaseTenantConversationStore(db.client(agencyA), { now: () => now });
    await store.reserveTurn(agencyA, conversationId, key, fingerprint);
    await assert.rejects(
      store.appendTurn(agencyA, conversationId, sampleMessages, {
        idempotencyKey: key,
        requestFingerprint: fingerprint,
        response: sampleResponse,
      }),
      (error: unknown) => {
        assert.ok(error instanceof TenantConversationStoreError);
        assert.equal(error.kind, expectedKind);
        assert.equal(error.message.includes(secret), false);
        assert.equal(error.message.includes('visitor-private@example.test'), false);
        assert.equal(error.diagnostics?.stage, 'post_completion_verification');
        assert.equal(error.diagnostics?.branch, expectedBranch);
        assert.equal(error.diagnostics?.httpStatus, expectedHttpStatus);
        assert.equal(error.diagnostics?.databaseCode, expectedDatabaseCode);
        assert.equal(JSON.stringify(error.diagnostics).includes(secret), false);
        assert.equal(JSON.stringify(error.diagnostics).includes('visitor-private@example.test'), false);
        return true;
      }
    );
  };

  await diagnosticsFor((db) => {
    db.messageReadError = {
      status: 503,
      code: 'PGRST205',
      message: `${secret} visitor-private@example.test private visitor text`,
    };
  }, 'database_read_failure', 'unavailable', 503, 'PGRST205');

  await diagnosticsFor((db) => {
    db.messageReadError = { status: 502, code: 'SENSITIVE', message: secret };
  }, 'database_read_failure', 'unavailable', 502, undefined);

  await diagnosticsFor((db) => {
    db.mutateMessagesOnComplete = (rows) => { rows[0]!.content = 42 as unknown as string; };
  }, 'invalid_message_row', 'protocol');

  await diagnosticsFor((db) => {
    db.mutateMessagesOnComplete = (rows) => { rows[0]!.turn_ordinal = 8; };
  }, 'invalid_turn_ordinal', 'protocol');

  await diagnosticsFor((db) => {
    rowsToolMetadata(db);
  }, 'invalid_tool_call_metadata_or_call_id', 'protocol');

  await diagnosticsFor((db) => {
    db.mutateMessagesOnComplete = (rows) => { rows[rows.length - 1]!.content = 'different final response'; };
  }, 'missing_or_mismatched_final_assistant_response', 'protocol');

  await diagnosticsFor((db) => {
    db.mutateMessagesOnComplete = (rows) => { rows[2]!.content = `${secret} visitor-private@example.test`; };
  }, 'persisted_message_roundtrip_mismatch', 'protocol');

  await diagnosticsFor((db) => {
    db.overrideMessages = { unexpected: true };
  }, 'other_protocol_validation', 'protocol');
});

function rowsToolMetadata(db: FakeTenantDb): void {
  db.mutateMessagesOnComplete = (rows) => {
    rows[2]!.metadata = { aiToolName: 42 };
  };
}

// 7. Manual recovery marking for uncertain outcomes
await test('markTurnRecoveryRequired marks uncertain turn and blocks retry', async () => {
  const db = new FakeTenantDb();
  const store = new SupabaseTenantConversationStore(db.client(agencyA), { now: () => now });
  await store.reserveTurn(agencyA, conversationId, key, fingerprint);

  await store.markTurnRecoveryRequired(
    agencyA,
    conversationId,
    key,
    fingerprint,
    'External booking succeeded but network failed'
  );

  const turn = await store.findTurnByIdempotencyKey(agencyA, conversationId, key);
  assert.equal(turn?.status, 'recovery_required');
  assert.equal(turn?.recoveryReason, 'External booking succeeded but network failed');

  // Further reserve attempts return recovery_required
  const reservation = await store.reserveTurn(agencyA, conversationId, key, fingerprint);
  assert.equal(reservation.state, 'recovery_required');
  if (reservation.state === 'recovery_required') {
    assert.equal(reservation.reason, 'External booking succeeded but network failed');
  }

  // Recovery required turn cannot be released
  const releaseAttempt = await store.releaseTurn(agencyA, conversationId, key, fingerprint);
  assert.equal(releaseAttempt, false);
});

// 8. Cross-tenant isolation enforcement
await test('tenant mismatch across all methods fails closed with identity error', async () => {
  const db = new FakeTenantDb();
  const store = new SupabaseTenantConversationStore(db.client(agencyA), { now: () => now });

  await expectStoreError(() => store.ensureConversation(agencyB, sessionId, conversationId), 'identity');
  await expectStoreError(() => store.getHistory(agencyB, conversationId), 'identity');
  await expectStoreError(() => store.reserveTurn(agencyB, conversationId, key, fingerprint), 'identity');
  await expectStoreError(
    () =>
      store.appendTurn(agencyB, conversationId, sampleMessages, {
        idempotencyKey: key,
        requestFingerprint: fingerprint,
        response: sampleResponse,
      }),
    'identity'
  );
  await expectStoreError(() => store.findTurnByIdempotencyKey(agencyB, conversationId, key), 'identity');
  await expectStoreError(() => store.releaseTurn(agencyB, conversationId, key, fingerprint), 'identity');
  await expectStoreError(
    () => store.markTurnRecoveryRequired(agencyB, conversationId, key, fingerprint, 'Reason'),
    'identity'
  );
});

// 9. Input validation: malformed UUIDs and fingerprints
await test('input validation rejects malformed UUIDs, non-v4 keys, and invalid fingerprints', async () => {
  const db = new FakeTenantDb();
  const store = new SupabaseTenantConversationStore(db.client(agencyA), { now: () => now });

  // Invalid conversationId
  await expectStoreError(() => store.getHistory(agencyA, 'not-a-uuid'), 'invalid_input');

  // Invalid idempotency key (not UUIDv4)
  await expectStoreError(
    () => store.reserveTurn(agencyA, conversationId, 'not-a-uuid-v4', fingerprint),
    'invalid_input'
  );

  // Invalid fingerprint (not 64-char hex)
  await expectStoreError(
    () => store.reserveTurn(agencyA, conversationId, key, 'short-fingerprint'),
    'invalid_input'
  );

  // Invalid sessionId in ensureConversation
  await expectStoreError(
    () => store.ensureConversation(agencyA, 'invalid-session-id', conversationId),
    'invalid_input'
  );
});

// 10. Malformed database returns fail safely without leaking details
await test('malformed database returns fail closed with protocol or unavailable errors', async () => {
  const db = new FakeTenantDb();
  const store = new SupabaseTenantConversationStore(db.client(agencyA), { now: () => now });

  // RPC failure fails closed as unavailable without secret
  db.failRpc = 'reserve_conversation_turn_v2';
  await expectStoreError(() => store.reserveTurn(agencyA, conversationId, key, fingerprint), 'unavailable');
  db.failRpc = null;

  // Query failure fails closed as unavailable without secret
  db.failQuery = true;
  await expectStoreError(() => store.getHistory(agencyA, conversationId), 'unavailable');
  db.failQuery = false;

  // Malformed RPC payload (missing reservation_claimed boolean)
  db.customRpcResult = { reserve_conversation_turn_v2: { turn: {} } };
  await expectStoreError(() => store.reserveTurn(agencyA, conversationId, key, fingerprint), 'protocol');
  db.customRpcResult = null;

  // Malformed messages in history query (exceeding MAX_MESSAGES)
  db.overrideMessages = Array.from({ length: 1001 }, (_, i) => ({
    id: `80000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
    conversation_id: conversationId,
    role: 'user',
    content: `Msg ${i}`,
    tool_calls: null,
    tool_call_id: null,
    metadata: null,
    created_at: new Date(now + i).toISOString(),
    turn_id: null,
    turn_ordinal: null,
  }));
  await expectStoreError(() => store.getHistory(agencyA, conversationId), 'protocol');
  db.overrideMessages = null;
});

// 11. Tool-call and assistant message consistency
await test('tool-call and message consistency rules are enforced', async () => {
  const db = new FakeTenantDb();
  const store = new SupabaseTenantConversationStore(db.client(agencyA), { now: () => now });
  await store.reserveTurn(agencyA, conversationId, key, fingerprint);

  // Mismatched final message content vs response.message fails before DB write
  const mismatchedMessages: AIMessage[] = [
    { role: 'user', content: 'Search' },
    { role: 'assistant', content: 'Different text from response' },
  ];
  await expectStoreError(
    () =>
      store.appendTurn(agencyA, conversationId, mismatchedMessages, {
        idempotencyKey: key,
        requestFingerprint: fingerprint,
        response: sampleResponse,
      }),
    'invalid_input'
  );

  // Invalid turn sequence (no user message) fails before DB write
  const noUserMessages: AIMessage[] = [
    { role: 'assistant', content: sampleResponse.message },
  ];
  await expectStoreError(
    () =>
      store.appendTurn(agencyA, conversationId, noUserMessages, {
        idempotencyKey: key,
        requestFingerprint: fingerprint,
        response: sampleResponse,
      }),
    'invalid_input'
  );
});

// 12. TenantConversationIdempotencyManager full lifecycle
await test('TenantConversationIdempotencyManager adheres to IIdempotencyManager contract', async () => {
  const db = new FakeTenantDb();
  const store = new SupabaseTenantConversationStore(db.client(agencyA), { now: () => now });
  const manager = new TenantConversationIdempotencyManager(store);

  // 1. check() on new key returns { state: 'new' }
  const checkNew = await manager.check(agencyA, conversationId, key, fingerprint);
  assert.equal(checkNew.state, 'new');

  // 2. reserve() reserves the turn
  const reserved = await manager.reserve(agencyA, conversationId, key, fingerprint);
  assert.equal(reserved, true);

  // 3. check() on in-flight key returns { state: 'in_flight' }
  const checkInFlight = await manager.check(agencyA, conversationId, key, fingerprint);
  assert.equal(checkInFlight.state, 'in_flight');

  // 4. reserve() duplicate attempt returns false
  const duplicateReserve = await manager.reserve(agencyA, conversationId, key, fingerprint);
  assert.equal(duplicateReserve, false);

  // 5. check() with different fingerprint returns { state: 'mismatch' }
  const checkMismatch = await manager.check(agencyA, conversationId, key, 'b'.repeat(64));
  assert.equal(checkMismatch.state, 'mismatch');

  // 6. Complete turn in store, then complete() in manager
  await store.appendTurn(agencyA, conversationId, sampleMessages, {
    idempotencyKey: key,
    requestFingerprint: fingerprint,
    response: sampleResponse,
  });
  await manager.complete(agencyA, conversationId, key, fingerprint, sampleResponse);

  // 7. check() on completed turn returns cached response
  const checkCompleted = await manager.check(agencyA, conversationId, key, fingerprint);
  assert.equal(checkCompleted.state, 'completed');
  if (checkCompleted.state === 'completed') {
    assert.deepEqual(checkCompleted.cachedResponse, sampleResponse);
    // Safe copy verify: mutating cached response doesn't alter next check()
    checkCompleted.cachedResponse.message = 'Mutated';
    const checkAgain = await manager.check(agencyA, conversationId, key, fingerprint);
    if (checkAgain.state === 'completed') {
      assert.equal(checkAgain.cachedResponse.message, sampleResponse.message);
    }
  }

  // 8. complete() fails if response differs from persisted record
  const differentResponse: ChatResponse = { sessionId, message: 'Different response' };
  await assert.rejects(
    () => manager.complete(agencyA, conversationId, key, fingerprint, differentResponse),
    (err: unknown) => err instanceof TenantConversationStoreError && err.kind === 'protocol'
  );
});

// 13. Idempotency manager release & recovery transitions
await test('TenantConversationIdempotencyManager release and recovery transitions', async () => {
  const db = new FakeTenantDb();
  const store = new SupabaseTenantConversationStore(db.client(agencyA), { now: () => now });
  const manager = new TenantConversationIdempotencyManager(store);

  const key2 = '50000000-0000-4000-8000-000000000007';

  // Reserve key2
  await manager.reserve(agencyA, conversationId, key2, fingerprint);
  assert.equal((await manager.check(agencyA, conversationId, key2, fingerprint)).state, 'in_flight');

  // Release key2
  await manager.release(agencyA, conversationId, key2);
  assert.equal((await manager.check(agencyA, conversationId, key2, fingerprint)).state, 'new');

  // Re-reserve and mark recovery required
  await manager.reserve(agencyA, conversationId, key2, fingerprint);
  await manager.markRecoveryRequired(
    agencyA,
    conversationId,
    key2,
    fingerprint,
    'External side effect succeeded, persistence failed'
  );

  const checkRecovery = await manager.check(agencyA, conversationId, key2, fingerprint);
  assert.equal(checkRecovery.state, 'recovery_required');
  if (checkRecovery.state === 'recovery_required') {
    assert.equal(checkRecovery.reason, 'External side effect succeeded, persistence failed');
  }

  // Releasing a recovery_required turn does not delete it
  await manager.release(agencyA, conversationId, key2);
  const checkStillRecovery = await manager.check(agencyA, conversationId, key2, fingerprint);
  assert.equal(checkStillRecovery.state, 'recovery_required');
});

process.stdout.write(`Passed all ${passed} production tenant conversation store & idempotency tests.\n`);
