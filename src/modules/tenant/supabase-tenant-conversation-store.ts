import 'server-only';

import { z } from 'zod';
import type { ChatResponse } from '../../types/api.ts';
import type {
  ConversationTurnReservation, IConversationStore, IdempotencyCheckResult,
  IIdempotencyManager, PersistedTurnRecord, TurnMetadata,
} from '../../types/chat.ts';
import type { AIMessage } from '../../types/providers.ts';
import type { ITenantDatabaseClient } from '../../types/tenant.ts';
import { validateTurnMessages } from '../chat/conversation-store.ts';
import { structuredChatResponseSchema } from '../../lib/validation/chat-response.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const FINGERPRINT = /^[0-9a-f]{64}$/;
const MAX_MESSAGES = 1_000;
const DEFAULT_STALE_AFTER_MS = 15 * 60_000;
type DatabaseResult = { data: unknown; error: unknown | null; status?: unknown };

export type TenantConversationStoreErrorKind = 'identity' | 'invalid_input' | 'protocol' | 'conflict' | 'unavailable';

export type TenantConversationDiagnosticBranch =
  | 'database_read_failure'
  | 'invalid_message_row'
  | 'invalid_turn_ordinal'
  | 'invalid_tool_call_metadata_or_call_id'
  | 'missing_or_mismatched_final_assistant_response'
  | 'persisted_message_roundtrip_mismatch'
  | 'other_protocol_validation';

export interface TenantConversationStoreDiagnostics {
  stage: 'post_completion_verification';
  branch: TenantConversationDiagnosticBranch;
  httpStatus?: number;
  databaseCode?: string;
}

/** Safe persistence error; database errors and payloads are deliberately discarded. */
export class TenantConversationStoreError extends Error {
  readonly kind: TenantConversationStoreErrorKind;
  readonly operation: string;
  readonly diagnostics?: TenantConversationStoreDiagnostics;

  constructor(
    kind: TenantConversationStoreErrorKind,
    operation: string,
    message = 'Tenant conversation persistence is unavailable or the request is invalid.',
    diagnostics?: TenantConversationStoreDiagnostics
  ) {
    super(message);
    this.name = 'TenantConversationStoreError';
    this.kind = kind;
    this.operation = operation;
    this.diagnostics = diagnostics;
  }
}

const SAFE_DATABASE_ERROR_CODES = new Set([
  '08000', '08003', '08006', '22P02', '23503', '23505', '42P01', '42501', '42703', '57014',
  'PGRST116', 'PGRST200', 'PGRST204', 'PGRST205',
]);

const toolCallSchema = z.object({
  id: z.string().min(1).max(256),
  name: z.string().min(1).max(256),
  arguments: z.record(z.string(), z.unknown()),
  providerMetadata: z.object({ geminiThoughtSignature: z.string().min(1).max(16384) }).strict().optional(),
}).strict();

const turnSchema = z.object({
  id: z.string().regex(UUID),
  conversation_id: z.string().regex(UUID),
  idempotency_key: z.string().regex(UUID_V4),
  request_fingerprint: z.string().regex(FINGERPRINT),
  status: z.enum(['in_flight', 'completed', 'recovery_required']),
  response: z.unknown().nullable(),
  recovery_reason: z.string().max(500).nullable(),
  reserved_at: z.string().datetime({ offset: true }),
  completed_at: z.string().datetime({ offset: true }).nullable(),
}).strict();

const messageRowSchema = z.object({
  id: z.string().regex(UUID),
  conversation_id: z.string().regex(UUID),
  role: z.enum(['user', 'assistant', 'system', 'tool']),
  content: z.string(),
  tool_calls: z.array(toolCallSchema).nullable(),
  tool_call_id: z.string().nullable(),
  metadata: z.record(z.string(), z.unknown()).nullable(),
  created_at: z.string().datetime({ offset: true }),
  turn_id: z.string().regex(UUID).nullable(),
  turn_ordinal: z.number().int().nonnegative().nullable(),
}).strict().refine((row) => (row.turn_id === null) === (row.turn_ordinal === null), { path: ['turn_ordinal'] });

const propertySummarySchema = z.object({
  id: z.string().regex(UUID), isDemoSample: z.boolean(), title: z.string(), price: z.number().finite(),
  currency: z.string(), bedrooms: z.number().finite().nullable(), bathrooms: z.number().finite().nullable(),
  city: z.string(), community: z.string().nullable(),
  propertyType: z.enum(['apartment', 'villa', 'townhouse', 'penthouse', 'duplex', 'land', 'commercial', 'office', 'other']),
  listingType: z.enum(['sale', 'rent']), rentalFrequency: z.enum(['yearly', 'monthly', 'weekly', 'daily']).nullable().optional(),
  primaryImageUrl: z.string().url().nullable(), listingUrl: z.string().url(),
}).strict();
const responseSchema = z.object({
  sessionId: z.string().regex(UUID), message: z.string().min(1),
  structuredResponse: structuredChatResponseSchema.optional(), legacyResponse: z.boolean().optional(),
  suggestedProperties: z.array(propertySummarySchema).optional(),
  propertyComparison: z.object({ properties: z.array(z.record(z.string(), z.unknown())), differences: z.array(z.record(z.string(), z.unknown())) }).strict().optional(),
  suggestedViewingSlots: z.array(z.object({
    id: z.string(), propertyId: z.string().nullable(), startTime: z.string().datetime({ offset: true }),
    endTime: z.string().datetime({ offset: true }), timeZone: z.string().min(1),
  }).strict()).optional(),
  appointmentPrompt: z.boolean().optional(), leadCaptured: z.boolean().optional(),
  appointmentConfirmed: z.boolean().optional(),
  appointmentConfirmationSource: z.enum(['appointment_service', 'local_demo']).optional(),
}).strict();

type TurnRow = z.infer<typeof turnSchema>;
type MessageRow = z.infer<typeof messageRowSchema>;
export interface SupabaseTenantConversationStoreOptions {
  /** Age after which an uncompleted turn is made terminal for manual recovery. */
  staleAfterMs?: number;
  now?: () => number;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Compares JSON-compatible values independent of object key order. Undefined object properties
 * are ignored to match JSON serialization; array order and primitive values remain significant. */
function jsonStructuralEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length &&
      left.every((value, index) => jsonStructuralEqual(value, right[index]));
  }
  if (record(left) || record(right)) {
    if (!record(left) || !record(right)) return false;
    const leftKeys = Object.keys(left).filter((key) => left[key] !== undefined).sort();
    const rightKeys = Object.keys(right).filter((key) => right[key] !== undefined).sort();
    return leftKeys.length === rightKeys.length && leftKeys.every((key, index) =>
      key === rightKeys[index] && jsonStructuralEqual(left[key], right[key]));
  }
  return false;
}

function verificationDiagnostics(
  operation: string,
  branch: TenantConversationDiagnosticBranch,
  error?: unknown,
  responseStatus?: unknown
): TenantConversationStoreDiagnostics | undefined {
  if (operation !== 'complete') return undefined;
  const details = record(error) ? error : undefined;
  const statusValue = responseStatus ?? details?.status ?? details?.statusCode;
  const codeValue = details?.code;
  const httpStatus = typeof statusValue === 'number' && Number.isInteger(statusValue) && statusValue >= 100 && statusValue <= 599
    ? statusValue
    : undefined;
  const databaseCode = typeof codeValue === 'string' && SAFE_DATABASE_ERROR_CODES.has(codeValue)
    ? codeValue
    : undefined;
  return {
    stage: 'post_completion_verification',
    branch,
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(databaseCode ? { databaseCode } : {}),
  };
}

function protocolError(
  operation: string,
  branch: TenantConversationDiagnosticBranch = 'other_protocol_validation',
  error?: unknown
): TenantConversationStoreError {
  return new TenantConversationStoreError('protocol', operation, undefined, verificationDiagnostics(operation, branch, error));
}

function parsed<T>(schema: z.ZodType<T>, value: unknown, operation: string): T {
  const result = schema.safeParse(value);
  if (!result.success) throw protocolError(operation);
  return result.data;
}

function identity(client: ITenantDatabaseClient, agencyId: string, conversationId: string, operation: string): string {
  if (!UUID.test(agencyId) || client.agencyId.toLowerCase() !== agencyId.toLowerCase()) {
    throw new TenantConversationStoreError('identity', operation);
  }
  if (!UUID.test(conversationId)) throw new TenantConversationStoreError('invalid_input', operation);
  return conversationId.toLowerCase();
}

function turnIdentity(key: string, fingerprint: string, operation: string): [string, string] {
  if (!UUID_V4.test(key) || !FINGERPRINT.test(fingerprint)) throw new TenantConversationStoreError('invalid_input', operation);
  return [key.toLowerCase(), fingerprint.toLowerCase()];
}

function parseResponse(value: unknown, operation: string): ChatResponse {
  return parsed(responseSchema, value, operation) as ChatResponse;
}

function mapMessage(row: MessageRow, operation: string): AIMessage {
  const name = row.metadata?.aiToolName;
  const metadata = Object.fromEntries(Object.entries(row.metadata ?? {}).filter(([key]) => key !== 'aiToolName'));
  if (name !== undefined && (typeof name !== 'string' || name.length > 256)) throw protocolError(operation, 'invalid_tool_call_metadata_or_call_id');
  if ((row.role === 'tool') !== (typeof name === 'string' && row.tool_call_id !== null)) throw protocolError(operation, 'invalid_tool_call_metadata_or_call_id');
  if (row.role !== 'assistant' && row.tool_calls !== null) throw protocolError(operation, 'invalid_tool_call_metadata_or_call_id');
  return {
    role: row.role, content: row.content, toolCalls: row.tool_calls ?? undefined,
    toolCallId: row.tool_call_id ?? undefined, name: typeof name === 'string' ? name : undefined,
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
  };
}

function mapMessages(value: unknown, conversationId: string, operation: string, turnId?: string): AIMessage[] {
  if (!Array.isArray(value) || value.length > MAX_MESSAGES) throw protocolError(operation, 'other_protocol_validation');
  const rows = value.map((item) => {
    const result = messageRowSchema.safeParse(item);
    if (!result.success) {
      const path = result.error.issues.flatMap((issue) => issue.path.map(String));
      const branch: TenantConversationDiagnosticBranch = path.includes('turn_ordinal')
        ? 'invalid_turn_ordinal'
        : path.some((part) => ['tool_calls', 'tool_call_id', 'metadata'].includes(part))
          ? 'invalid_tool_call_metadata_or_call_id'
          : 'invalid_message_row';
      throw protocolError(operation, branch);
    }
    return result.data;
  });
  if (new Set(rows.map((row) => row.id.toLowerCase())).size !== rows.length ||
      rows.some((row) => row.conversation_id.toLowerCase() !== conversationId || (turnId && row.turn_id?.toLowerCase() !== turnId))) {
    throw protocolError(operation, 'invalid_message_row');
  }
  if (turnId && rows.some((row, index) => row.turn_ordinal !== index)) {
    throw protocolError(operation, 'invalid_turn_ordinal');
  }
  return rows.map((row) => mapMessage(row, operation));
}

function storedMessages(messages: AIMessage[], operation: string): Record<string, unknown>[] {
  try { validateTurnMessages(messages); }
  catch { throw new TenantConversationStoreError('invalid_input', operation); }
  if (messages.some((message) => message.metadata?.structuredResponse !== undefined && !structuredChatResponseSchema.safeParse(message.metadata.structuredResponse).success)) {
    throw new TenantConversationStoreError('invalid_input', operation);
  }
  return messages.map((message) => ({
    role: message.role, content: message.content, toolCalls: message.toolCalls,
    toolCallId: message.toolCallId, metadata: { ...(message.metadata ?? {}), ...(message.name ? { aiToolName: message.name } : {}) },
  }));
}

/** Durable store bound to one request-scoped tenant client. Never accepts client-supplied routing data. */
export class SupabaseTenantConversationStore implements IConversationStore {
  private readonly client: ITenantDatabaseClient;
  private readonly staleAfterMs: number;
  private readonly now: () => number;

  constructor(client: ITenantDatabaseClient, options: SupabaseTenantConversationStoreOptions = {}) {
    if (typeof window !== 'undefined') throw new TenantConversationStoreError('identity', 'initialize');
    if (!client || !UUID.test(client.agencyId)) throw new TenantConversationStoreError('identity', 'initialize');
    this.client = client;
    this.staleAfterMs = options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
    this.now = options.now ?? Date.now;
    if (!Number.isSafeInteger(this.staleAfterMs) || this.staleAfterMs < DEFAULT_STALE_AFTER_MS || this.staleAfterMs > 24 * 60 * 60_000) {
      throw new TenantConversationStoreError('invalid_input', 'initialize');
    }
  }

  /** Create the conversation referenced by a verified production session. Idempotent for the same pair. */
  async ensureConversation(agencyId: string, sessionId: string, conversationId: string): Promise<void> {
    const id = identity(this.client, agencyId, conversationId, 'ensure_conversation');
    if (!UUID_V4.test(sessionId)) throw new TenantConversationStoreError('invalid_input', 'ensure_conversation');
    let result: DatabaseResult;
    try {
      result = await this.client.rpc('ensure_tenant_conversation', {
        p_session_id: sessionId.toLowerCase(), p_conversation_id: id,
      });
    } catch {
      throw new TenantConversationStoreError('unavailable', 'ensure_conversation');
    }
    if (result.error || typeof result.data !== 'string' || result.data.toLowerCase() !== id) {
      throw new TenantConversationStoreError('unavailable', 'ensure_conversation');
    }
  }

  async getHistory(agencyId: string, conversationId: string): Promise<AIMessage[]> {
    const id = identity(this.client, agencyId, conversationId, 'history');
    let result: DatabaseResult;
    try {
      result = await this.client.from('messages').select('id,conversation_id,role,content,tool_calls,tool_call_id,metadata,created_at,turn_id,turn_ordinal')
        .eq('conversation_id', id).order('created_at', { ascending: true })
        .order('turn_ordinal', { ascending: true, nullsFirst: true }).order('id', { ascending: true }).limit(MAX_MESSAGES + 1);
    } catch { throw new TenantConversationStoreError('unavailable', 'history'); }
    if (result.error) throw new TenantConversationStoreError('unavailable', 'history');
    if (Array.isArray(result.data) && result.data.length > MAX_MESSAGES) throw new TenantConversationStoreError('protocol', 'history');
    return mapMessages(result.data, id, 'history');
  }

  async appendTurn(agencyId: string, conversationId: string, messages: AIMessage[], metadata?: TurnMetadata): Promise<void> {
    const id = identity(this.client, agencyId, conversationId, 'complete');
    if (!metadata || typeof metadata.idempotencyKey !== 'string' || !metadata.response) throw new TenantConversationStoreError('invalid_input', 'complete');
    const [key, fingerprint] = turnIdentity(metadata.idempotencyKey, metadata.requestFingerprint ?? '', 'complete');
    const response = parseResponse(metadata.response, 'complete');
    const payloadMessages = storedMessages(messages, 'complete');
    if (response.message !== messages.at(-1)?.content || !UUID.test(response.sessionId)) throw new TenantConversationStoreError('invalid_input', 'complete');
    let result: DatabaseResult;
    try {
      result = await this.client.rpc('complete_conversation_turn', {
        p_conversation_id: id, p_idempotency_key: key, p_request_fingerprint: fingerprint,
        p_messages: payloadMessages, p_response: response,
      });
    } catch { throw new TenantConversationStoreError('unavailable', 'complete'); }
    if (result.error) throw new TenantConversationStoreError('unavailable', 'complete');
    const row = parsed(turnSchema, result.data, 'complete');
    if (row.conversation_id.toLowerCase() !== id || row.idempotency_key.toLowerCase() !== key ||
        row.request_fingerprint !== fingerprint || row.status !== 'completed' || !row.completed_at || row.recovery_reason !== null ||
        JSON.stringify(parseResponse(row.response, 'complete')) !== JSON.stringify(response)) {
      throw new TenantConversationStoreError('protocol', 'complete');
    }
    const persisted = await this.recordFor(row, id, 'complete');
    let persistedPayload: Record<string, unknown>[];
    try {
      persistedPayload = storedMessages(persisted.messages, 'complete');
    } catch {
      throw protocolError('complete', 'other_protocol_validation');
    }
    if (!jsonStructuralEqual(persistedPayload, payloadMessages)) {
      throw protocolError('complete', 'persisted_message_roundtrip_mismatch');
    }
  }

  async reserveTurn(agencyId: string, conversationId: string, idempotencyKey: string, requestFingerprint: string): Promise<ConversationTurnReservation> {
    const id = identity(this.client, agencyId, conversationId, 'reserve');
    const [key, fingerprint] = turnIdentity(idempotencyKey, requestFingerprint, 'reserve');
    let result: DatabaseResult;
    try { result = await this.client.rpc('reserve_conversation_turn_v2', { p_conversation_id: id, p_idempotency_key: key, p_request_fingerprint: fingerprint }); }
    catch { throw new TenantConversationStoreError('unavailable', 'reserve'); }
    if (result.error) {
      if (record(result.error) && result.error.code === 'P0001' && result.error.message === 'Idempotency key reused with a different conversation request') return { state: 'mismatch' };
      throw new TenantConversationStoreError('unavailable', 'reserve');
    }
    if (!record(result.data) || typeof result.data.reservation_claimed !== 'boolean' || !('turn' in result.data)) throw new TenantConversationStoreError('protocol', 'reserve');
    const row = parsed(turnSchema, result.data.turn, 'reserve');
    if (row.conversation_id.toLowerCase() !== id || row.idempotency_key.toLowerCase() !== key || row.request_fingerprint !== fingerprint) throw new TenantConversationStoreError('protocol', 'reserve');
    if (result.data.reservation_claimed) {
      if (row.status !== 'in_flight') throw new TenantConversationStoreError('protocol', 'reserve');
      return { state: 'reserved' };
    }
    const now = this.now();
    if (!Number.isSafeInteger(now) || now <= 0) throw new TenantConversationStoreError('unavailable', 'reserve');
    if (row.status === 'in_flight' && Date.parse(row.reserved_at) <= now - this.staleAfterMs) {
      let recovery: DatabaseResult;
      try {
        recovery = await this.client.rpc('recover_stale_conversation_turn', {
          p_conversation_id: id, p_idempotency_key: key, p_request_fingerprint: fingerprint,
          p_stale_before: new Date(now - this.staleAfterMs).toISOString(),
        });
      } catch { throw new TenantConversationStoreError('unavailable', 'recover'); }
      if (recovery.error || typeof recovery.data !== 'boolean') throw new TenantConversationStoreError('protocol', 'recover');
      const current = await this.findTurnByIdempotencyKey(agencyId, id, key);
      if (!current || current.requestFingerprint !== fingerprint) throw new TenantConversationStoreError('protocol', 'recover');
      if (current.status === 'completed') return { state: 'completed', turn: current };
      if (current.status === 'recovery_required') return { state: 'recovery_required', reason: current.recoveryReason ?? 'Manual recovery is required.' };
      return { state: 'in_flight' };
    }
    if (row.status === 'in_flight') return { state: 'in_flight' };
    const turn = await this.recordFor(row, id, 'reserve');
    if (row.status === 'completed') return { state: 'completed', turn };
    return { state: 'recovery_required', reason: turn.recoveryReason ?? 'Manual recovery is required.' };
  }

  async findTurnByIdempotencyKey(agencyId: string, conversationId: string, idempotencyKey: string): Promise<PersistedTurnRecord | null> {
    const id = identity(this.client, agencyId, conversationId, 'find_turn');
    if (!UUID_V4.test(idempotencyKey)) throw new TenantConversationStoreError('invalid_input', 'find_turn');
    const key = idempotencyKey.toLowerCase();
    let result: DatabaseResult;
    try { result = await this.client.from('conversation_turns').select('id,conversation_id,idempotency_key,request_fingerprint,status,response,recovery_reason,reserved_at,completed_at').eq('conversation_id', id).eq('idempotency_key', key).limit(2).maybeSingle(); }
    catch { throw new TenantConversationStoreError('unavailable', 'find_turn'); }
    if (result.error) throw new TenantConversationStoreError('unavailable', 'find_turn');
    if (result.data === null) return null;
    const row = parsed(turnSchema, result.data, 'find_turn');
    if (row.conversation_id.toLowerCase() !== id || row.idempotency_key.toLowerCase() !== key) throw new TenantConversationStoreError('protocol', 'find_turn');
    return this.recordFor(row, id, 'find_turn');
  }

  async releaseTurn(agencyId: string, conversationId: string, idempotencyKey: string, requestFingerprint: string): Promise<boolean> {
    const id = identity(this.client, agencyId, conversationId, 'release');
    const [key, fingerprint] = turnIdentity(idempotencyKey, requestFingerprint, 'release');
    let result: DatabaseResult;
    try { result = await this.client.rpc('release_conversation_turn', { p_conversation_id: id, p_idempotency_key: key, p_request_fingerprint: fingerprint }); }
    catch { throw new TenantConversationStoreError('unavailable', 'release'); }
    if (result.error || typeof result.data !== 'boolean') throw new TenantConversationStoreError('protocol', 'release');
    return result.data;
  }

  async markTurnRecoveryRequired(agencyId: string, conversationId: string, idempotencyKey: string, requestFingerprint: string, reason?: string): Promise<void> {
    const id = identity(this.client, agencyId, conversationId, 'recovery');
    const [key, fingerprint] = turnIdentity(idempotencyKey, requestFingerprint, 'recovery');
    const recoveryReason = typeof reason === 'string' && reason.trim().length > 0
      ? reason.trim().slice(0, 500)
      : 'An external mutation may have succeeded; manual recovery is required.';
    let result: DatabaseResult;
    try {
      result = await this.client.rpc('mark_conversation_turn_recovery_required', {
        p_conversation_id: id, p_idempotency_key: key, p_request_fingerprint: fingerprint,
        p_recovery_reason: recoveryReason,
      });
    } catch { throw new TenantConversationStoreError('unavailable', 'recovery'); }
    if (result.error || typeof result.data !== 'boolean') throw new TenantConversationStoreError('protocol', 'recovery');
  }

  private async recordFor(row: TurnRow, conversationId: string, operation: string): Promise<PersistedTurnRecord> {
    if (row.status === 'completed') {
      if (!row.completed_at || row.recovery_reason !== null) throw new TenantConversationStoreError('protocol', operation);
      const response = parseResponse(row.response, operation);
      let result: DatabaseResult;
      try {
        result = await this.client.from('messages').select('id,conversation_id,role,content,tool_calls,tool_call_id,metadata,created_at,turn_id,turn_ordinal')
          .eq('conversation_id', conversationId).eq('turn_id', row.id.toLowerCase())
          .order('turn_ordinal', { ascending: true }).limit(MAX_MESSAGES + 1);
      } catch (error) {
        throw new TenantConversationStoreError('unavailable', operation, undefined,
          verificationDiagnostics(operation, 'database_read_failure', error));
      }
      if (result.error) {
        throw new TenantConversationStoreError('unavailable', operation, undefined,
          verificationDiagnostics(operation, 'database_read_failure', result.error, result.status));
      }
      const messages = mapMessages(result.data, conversationId, operation, row.id.toLowerCase());
      if (messages.length < 2 || messages.at(-1)?.role !== 'assistant' || messages.at(-1)?.content !== response.message) {
        throw protocolError(operation, 'missing_or_mismatched_final_assistant_response');
      }
      return { messages, idempotencyKey: row.idempotency_key.toLowerCase(), requestFingerprint: row.request_fingerprint, status: 'completed', response, metadata: { idempotencyKey: row.idempotency_key.toLowerCase(), requestFingerprint: row.request_fingerprint, response } };
    }
    if (row.response !== null || row.completed_at !== null) throw new TenantConversationStoreError('protocol', operation);
    if (row.status === 'recovery_required') {
      if (!row.recovery_reason?.trim()) throw new TenantConversationStoreError('protocol', operation);
      return { messages: [], idempotencyKey: row.idempotency_key.toLowerCase(), requestFingerprint: row.request_fingerprint, status: 'recovery_required', recoveryReason: row.recovery_reason };
    }
    if (row.recovery_reason !== null) throw new TenantConversationStoreError('protocol', operation);
    return { messages: [], idempotencyKey: row.idempotency_key.toLowerCase(), requestFingerprint: row.request_fingerprint, status: 'in_flight' };
  }
}

/** Durable ChatService idempotency facade using exactly the conversation-turn rows. */
export class TenantConversationIdempotencyManager implements IIdempotencyManager<ChatResponse> {
  private readonly store: IConversationStore;

  constructor(store: IConversationStore) { this.store = store; }

  async check(agencyId: string, conversationId: string, key: string, fingerprint: string): Promise<IdempotencyCheckResult<ChatResponse>> {
    const turn = await this.store.findTurnByIdempotencyKey(agencyId, conversationId, key);
    if (!turn) return { state: 'new' };
    if (turn.requestFingerprint !== fingerprint) return { state: 'mismatch' };
    if (turn.status === 'completed') {
      const cachedResponse = turn.response ?? turn.metadata?.response;
      return cachedResponse
        ? { state: 'completed', cachedResponse: JSON.parse(JSON.stringify(cachedResponse)) as ChatResponse }
        : { state: 'mismatch' };
    }
    if (turn.status === 'recovery_required') return { state: 'recovery_required', reason: turn.recoveryReason ?? 'Manual recovery is required.' };
    return { state: 'in_flight' };
  }

  async reserve(agencyId: string, conversationId: string, key: string, fingerprint: string): Promise<boolean> {
    return (await this.store.reserveTurn(agencyId, conversationId, key, fingerprint)).state === 'reserved';
  }

  async complete(agencyId: string, conversationId: string, key: string, fingerprint: string, response: ChatResponse): Promise<void> {
    const turn = await this.store.findTurnByIdempotencyKey(agencyId, conversationId, key);
    const persisted = turn?.response ?? turn?.metadata?.response;
    if (!turn || turn.status !== 'completed' || turn.requestFingerprint !== fingerprint || !persisted || JSON.stringify(persisted) !== JSON.stringify(response)) {
      throw new TenantConversationStoreError('protocol', 'idempotency_complete');
    }
  }

  async markRecoveryRequired(agencyId: string, conversationId: string, key: string, fingerprint: string, reason: string): Promise<void> {
    await this.store.markTurnRecoveryRequired(agencyId, conversationId, key, fingerprint, reason);
  }

  async release(agencyId: string, conversationId: string, key: string): Promise<void> {
    const turn = await this.store.findTurnByIdempotencyKey(agencyId, conversationId, key);
    if (turn?.status === 'in_flight') await this.store.releaseTurn(agencyId, conversationId, key, turn.requestFingerprint);
  }
}
