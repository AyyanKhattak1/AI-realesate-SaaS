import 'server-only';
import { z } from 'zod';
import type { DemoAgencyDatabaseConfig } from '../../lib/env.ts';
import { createSupabaseRestHeaders } from '../../lib/supabase-rest-headers.ts';
import type { ChatResponse } from '../../types/api.ts';
import type { AIMessage } from '../../types/providers.ts';
import type {
  ConversationTurnReservation,
  IConversationStore,
  PersistedTurnRecord,
  TurnMetadata,
} from '../../types/chat.ts';
import { validateTurnMessages } from '../chat/conversation-store.ts';
import { structuredChatResponseSchema } from '../../lib/validation/chat-response.ts';
import { DEMO_AGENCY_ID } from './demo-agency-identity.ts';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/;
const MAX_MESSAGES = 1000;
const DATABASE_ERROR = 'Demo conversation storage is temporarily unavailable.';

export type ConversationStoreErrorKind =
  | 'configuration'
  | 'identity'
  | 'invalid_input'
  | 'protocol'
  | 'conflict'
  | 'http'
  | 'network'
  | 'timeout';

/** Safe, typed errors. Raw PostgREST bodies and credentials are never included. */
export class ConversationStoreError extends Error {
  readonly kind: ConversationStoreErrorKind;
  readonly operation: string;

  constructor(kind: ConversationStoreErrorKind, operation: string, message = DATABASE_ERROR) {
    super(message);
    this.name = 'ConversationStoreError';
    this.kind = kind;
    this.operation = operation;
  }
}

const turnRowSchema = z.object({
  id: z.string().regex(UUID_PATTERN),
  conversation_id: z.string().regex(UUID_PATTERN),
  idempotency_key: z.string().regex(UUID_V4_PATTERN),
  request_fingerprint: z.string().regex(FINGERPRINT_PATTERN),
  status: z.enum(['in_flight', 'completed', 'recovery_required']),
  response: z.unknown().nullable(),
  recovery_reason: z.string().nullable(),
  reserved_at: z.string().datetime({ offset: true }),
  completed_at: z.string().datetime({ offset: true }).nullable(),
}).strict();

const toolCallSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()),
}).strict();

const messageRowSchema = z.object({
  id: z.string().regex(UUID_PATTERN),
  conversation_id: z.string().regex(UUID_PATTERN),
  role: z.enum(['user', 'assistant', 'system', 'tool']),
  content: z.string(),
  tool_calls: z.array(toolCallSchema).nullable(),
  tool_call_id: z.string().nullable(),
  metadata: z.record(z.string(), z.unknown()).nullable(),
  created_at: z.string().datetime({ offset: true }),
  turn_id: z.string().regex(UUID_PATTERN).nullable(),
  turn_ordinal: z.number().int().nonnegative().nullable(),
}).strict().refine((row) => (row.turn_id === null) === (row.turn_ordinal === null));

const propertySummarySchema = z.object({
  id: z.string().regex(UUID_PATTERN),
  isDemoSample: z.boolean(),
  title: z.string(),
  price: z.number().finite(),
  currency: z.string(),
  bedrooms: z.number().finite().nullable(),
  bathrooms: z.number().finite().nullable(),
  city: z.string(),
  community: z.string().nullable(),
  propertyType: z.enum(['apartment', 'villa', 'townhouse', 'penthouse', 'duplex', 'land', 'commercial', 'office', 'other']),
  listingType: z.enum(['sale', 'rent']),
  rentalFrequency: z.enum(['yearly', 'monthly', 'weekly', 'daily']).nullable().optional(),
  primaryImageUrl: z.string().url().nullable(),
  listingUrl: z.string().url(),
}).strict();

const comparisonSchema = z.object({
  properties: z.array(z.object({
    id: z.string(), title: z.string(), status: z.enum(['available', 'under_offer', 'reserved', 'sold', 'rented', 'off_market']),
    isDemoSample: z.boolean(), listingType: z.enum(['sale', 'rent']), price: z.number().finite().nullable(),
    currency: z.string().nullable(), rentalFrequency: z.enum(['yearly', 'monthly', 'weekly', 'daily']).nullable(),
    bedrooms: z.number().finite().nullable(), bathrooms: z.number().finite().nullable(),
    areaValue: z.number().finite().nullable(), areaUnit: z.enum(['sqft', 'sqm']).nullable(), freshness: z.literal('unknown'),
  }).strict()),
  differences: z.array(z.object({
    propertyAId: z.string(), propertyBId: z.string(), field: z.enum(['price', 'bedrooms', 'bathrooms', 'area']),
    difference: z.number().finite().nullable(), unit: z.string().nullable(),
    unavailableReason: z.enum(['missing_value', 'currency_mismatch', 'price_basis_mismatch', 'area_unit_mismatch']).optional(),
  }).strict()),
}).strict();

const responseSchema = z.object({
  sessionId: z.string().regex(UUID_PATTERN),
  message: z.string().refine((value) => value.trim().length > 0),
  structuredResponse: structuredChatResponseSchema.optional(), legacyResponse: z.boolean().optional(),
  suggestedProperties: z.array(propertySummarySchema).optional(),
  propertyComparison: comparisonSchema.optional(),
  suggestedViewingSlots: z.array(z.object({
    id: z.string(), propertyId: z.string().nullable(),
    startTime: z.string().datetime({ offset: true }), endTime: z.string().datetime({ offset: true }), timeZone: z.string().min(1),
  }).strict()).optional(),
  appointmentPrompt: z.boolean().optional(),
  leadCaptured: z.boolean().optional(),
  appointmentConfirmed: z.boolean().optional(),
  appointmentConfirmationSource: z.enum(['appointment_service', 'local_demo']).optional(),
}).strict();

type TurnRow = z.infer<typeof turnRowSchema>;
type MessageRow = z.infer<typeof messageRowSchema>;

interface RpcErrorBody {
  code?: string;
  message?: string;
  details?: string | null;
  hint?: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checked<T>(schema: z.ZodType<T>, value: unknown, operation: string): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new ConversationStoreError('protocol', operation);
  return result.data;
}

function validateConfig(config: DemoAgencyDatabaseConfig): void {
  try {
    const url = new URL(config.supabaseUrl);
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
        !config.serviceRoleKey.trim()) throw new Error('invalid');
  } catch {
    throw new ConversationStoreError('configuration', 'initialize');
  }
}

function validateIdentity(agencyId: string, conversationId: string, operation: string): string {
  if (agencyId !== DEMO_AGENCY_ID) {
    throw new ConversationStoreError('identity', operation, 'Conversation access is outside the fixed Demo Agency context.');
  }
  if (!UUID_PATTERN.test(conversationId)) throw new ConversationStoreError('invalid_input', operation);
  return conversationId.toLowerCase();
}

function validateTurnIdentity(idempotencyKey: string, requestFingerprint: string, operation: string): void {
  if (!UUID_V4_PATTERN.test(idempotencyKey) || !FINGERPRINT_PATTERN.test(requestFingerprint)) {
    throw new ConversationStoreError('invalid_input', operation);
  }
}

function parseTurn(value: unknown, operation: string): TurnRow {
  return checked(turnRowSchema, value, operation);
}

function parseResponse(value: unknown, operation: string): ChatResponse {
  return checked(responseSchema, value, operation) as ChatResponse;
}

function mapMessage(row: MessageRow, operation: string): AIMessage {
  const metadata = row.metadata ?? {};
  const name = metadata.aiToolName;
  const messageMetadata = Object.fromEntries(Object.entries(metadata).filter(([key]) => key !== 'aiToolName'));
  if (name !== undefined && typeof name !== 'string') throw new ConversationStoreError('protocol', operation);
  if (row.role === 'tool' && (typeof name !== 'string' || row.tool_call_id === null)) throw new ConversationStoreError('protocol', operation);
  if (row.role !== 'tool' && (name !== undefined || row.tool_call_id !== null)) throw new ConversationStoreError('protocol', operation);
  if (row.role !== 'assistant' && row.tool_calls !== null) throw new ConversationStoreError('protocol', operation);
  return {
    role: row.role,
    content: row.content,
    toolCalls: row.tool_calls ?? undefined,
    toolCallId: row.tool_call_id ?? undefined,
    name: typeof name === 'string' ? name : undefined,
    ...(Object.keys(messageMetadata).length > 0 ? { metadata: messageMetadata } : {}),
  };
}

function mapMessages(value: unknown, operation: string, conversationId: string, turnId?: string): AIMessage[] {
  if (!Array.isArray(value) || value.length > MAX_MESSAGES) throw new ConversationStoreError('protocol', operation);
  const rows = value.map((item) => checked(messageRowSchema, item, operation));
  const rowIds = new Set(rows.map((row) => row.id.toLowerCase()));
  if (rowIds.size !== rows.length) throw new ConversationStoreError('protocol', operation);
  if (rows.some((row) => row.conversation_id.toLowerCase() !== conversationId || (turnId && row.turn_id?.toLowerCase() !== turnId))) {
    throw new ConversationStoreError('protocol', operation);
  }
  if (turnId && rows.some((row, index) => row.turn_ordinal !== index)) {
    throw new ConversationStoreError('protocol', operation);
  }
  return rows.map((row) => mapMessage(row, operation));
}

function toStoredMessages(messages: AIMessage[], operation: string): Record<string, unknown>[] {
  try {
    validateTurnMessages(messages);
  } catch {
    throw new ConversationStoreError('invalid_input', operation, 'Conversation turn messages are invalid.');
  }
  return messages.map((message) => {
    if (message.metadata?.structuredResponse !== undefined && !structuredChatResponseSchema.safeParse(message.metadata.structuredResponse).success) {
      throw new ConversationStoreError('invalid_input', operation, 'Conversation response metadata is invalid.');
    }
    if (typeof message.content !== 'string' || (message.toolCalls && !Array.isArray(message.toolCalls))) {
      throw new ConversationStoreError('invalid_input', operation);
    }
    return {
      role: message.role,
      content: message.content,
      toolCalls: message.toolCalls,
      toolCallId: message.toolCallId,
      metadata: { ...(message.metadata ?? {}), ...(message.name === undefined ? {} : { aiToolName: message.name }) },
    };
  });
}

/** Fixed Demo Agency PostgREST store. All durable writes go through migration RPCs. */
export class SupabaseConversationStore implements IConversationStore {
  private readonly config: DemoAgencyDatabaseConfig;
  private readonly fetcher: typeof fetch;
  private readonly timeoutMs: number;

  constructor(
    config: DemoAgencyDatabaseConfig,
    fetcher: typeof fetch = fetch,
    options: { timeoutMs?: number } = {},
  ) {
    if (typeof window !== 'undefined') throw new ConversationStoreError('configuration', 'initialize');
    validateConfig(config);
    this.config = { supabaseUrl: new URL(config.supabaseUrl).origin, serviceRoleKey: config.serviceRoleKey.trim() };
    this.fetcher = fetcher;
    this.timeoutMs = options.timeoutMs ?? 15000;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1) {
      throw new ConversationStoreError('configuration', 'initialize');
    }
  }

  private async request(path: string, init: RequestInit, operation: string): Promise<unknown> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timeout = false;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timeout = true;
        controller.abort();
        reject(new ConversationStoreError('timeout', operation));
      }, this.timeoutMs);
    });
    try {
      const response = await Promise.race([
        this.fetcher(new URL(path, this.config.supabaseUrl), {
          ...init,
          cache: 'no-store',
          headers: createSupabaseRestHeaders(this.config.serviceRoleKey, {
            Accept: 'application/json',
            ...(init.headers ?? {}),
          }),
          signal: controller.signal,
        }),
        timeoutPromise,
      ]);
      let payload: unknown;
      try {
        payload = await Promise.race([response.json(), timeoutPromise]);
      } catch (error) {
        if (error instanceof ConversationStoreError) throw error;
        throw new ConversationStoreError('protocol', operation);
      }
      if (!response.ok) {
        const body: RpcErrorBody = isRecord(payload) ? {
          code: typeof payload.code === 'string' ? payload.code : undefined,
          message: typeof payload.message === 'string' ? payload.message : undefined,
        } : {};
        if (operation === 'reserve' && body.code === 'P0001' &&
            body.message === 'Idempotency key reused with a different conversation request') {
          throw new ConversationStoreError('conflict', operation, 'The idempotency key conflicts with a different request.');
        }
        throw new ConversationStoreError('http', operation);
      }
      return payload;
    } catch (error) {
      if (error instanceof ConversationStoreError) throw error;
      throw new ConversationStoreError(timeout ? 'timeout' : 'network', operation);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async readRows(path: string, operation: string): Promise<unknown[]> {
    const result = await this.request(path, { method: 'GET' }, operation);
    if (!Array.isArray(result)) throw new ConversationStoreError('protocol', operation);
    return result;
  }

  private async readTurn(conversationId: string, idempotencyKey: string, operation: string): Promise<TurnRow | null> {
    const query = new URLSearchParams({
      select: 'id,conversation_id,idempotency_key,request_fingerprint,status,response,recovery_reason,reserved_at,completed_at',
      conversation_id: `eq.${conversationId}`,
      idempotency_key: `eq.${idempotencyKey}`,
      limit: '2',
    });
    const rows = await this.readRows(`/rest/v1/conversation_turns?${query}`, operation);
    if (rows.length > 1) throw new ConversationStoreError('protocol', operation);
    if (rows.length === 0) return null;
    const row = parseTurn(rows[0], operation);
    if (row.conversation_id.toLowerCase() !== conversationId || row.idempotency_key.toLowerCase() !== idempotencyKey) {
      throw new ConversationStoreError('protocol', operation);
    }
    return row;
  }

  private async readTurnMessages(turn: TurnRow, operation: string): Promise<AIMessage[]> {
    const query = new URLSearchParams({
      select: 'id,conversation_id,role,content,tool_calls,tool_call_id,metadata,created_at,turn_id,turn_ordinal',
      turn_id: `eq.${turn.id}`,
      order: 'turn_ordinal.asc',
      limit: String(MAX_MESSAGES + 1),
    });
    return mapMessages(await this.readRows(`/rest/v1/messages?${query}`, operation), operation,
      turn.conversation_id.toLowerCase(), turn.id.toLowerCase());
  }

  private async toRecord(turn: TurnRow, operation: string): Promise<PersistedTurnRecord> {
    if (turn.status === 'completed') {
      if (turn.response === null || turn.completed_at === null || turn.recovery_reason !== null) {
        throw new ConversationStoreError('protocol', operation);
      }
      const messages = await this.readTurnMessages(turn, operation);
      if (messages.length < 2) throw new ConversationStoreError('protocol', operation);
      const response = parseResponse(turn.response, operation);
      try {
        validateTurnMessages(messages);
      } catch {
        throw new ConversationStoreError('protocol', operation);
      }
      const finalMessage = messages[messages.length - 1];
      if (finalMessage.role !== 'assistant' || finalMessage.content !== response.message) {
        throw new ConversationStoreError('protocol', operation);
      }
      return {
        idempotencyKey: turn.idempotency_key.toLowerCase(),
        requestFingerprint: turn.request_fingerprint,
        status: 'completed',
        response,
        messages,
        metadata: {
          idempotencyKey: turn.idempotency_key.toLowerCase(),
          requestFingerprint: turn.request_fingerprint,
          response,
        },
      };
    }
    if (turn.response !== null || turn.completed_at !== null) throw new ConversationStoreError('protocol', operation);
    if (turn.status === 'recovery_required') {
      if (!turn.recovery_reason?.trim()) throw new ConversationStoreError('protocol', operation);
      return {
        idempotencyKey: turn.idempotency_key.toLowerCase(), requestFingerprint: turn.request_fingerprint,
        status: 'recovery_required', recoveryReason: turn.recovery_reason, messages: [],
      };
    }
    if (turn.recovery_reason !== null) throw new ConversationStoreError('protocol', operation);
    return {
      idempotencyKey: turn.idempotency_key.toLowerCase(), requestFingerprint: turn.request_fingerprint,
      status: 'in_flight', messages: [],
    };
  }

  async getHistory(agencyId: string, conversationId: string): Promise<AIMessage[]> {
    const id = validateIdentity(agencyId, conversationId, 'history');
    const query = new URLSearchParams({
      select: 'id,conversation_id,role,content,tool_calls,tool_call_id,metadata,created_at,turn_id,turn_ordinal',
      conversation_id: `eq.${id}`,
      order: 'created_at.asc,turn_ordinal.asc.nullsfirst,id.asc',
      limit: String(MAX_MESSAGES + 1),
    });
    const rows = await this.readRows(`/rest/v1/messages?${query}`, 'history');
    if (rows.length > MAX_MESSAGES) throw new ConversationStoreError('protocol', 'history');
    return mapMessages(rows, 'history', id);
  }

  async appendTurn(agencyId: string, conversationId: string, messages: AIMessage[], metadata?: TurnMetadata): Promise<void> {
    const id = validateIdentity(agencyId, conversationId, 'complete');
    if (!metadata || typeof metadata.idempotencyKey !== 'string' ||
        typeof metadata.requestFingerprint !== 'string' || !metadata.response) {
      throw new ConversationStoreError('invalid_input', 'complete', 'A durable turn requires key, fingerprint, and response metadata.');
    }
    const key = metadata.idempotencyKey.toLowerCase();
    validateTurnIdentity(key, metadata.requestFingerprint, 'complete');
    const response = parseResponse(metadata.response, 'complete');
    if (response.message !== messages.at(-1)?.content) throw new ConversationStoreError('invalid_input', 'complete');
    const storedMessages = toStoredMessages(messages, 'complete');
    const payload = await this.request('/rest/v1/rpc/complete_conversation_turn', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        p_conversation_id: id,
        p_idempotency_key: key,
        p_request_fingerprint: metadata.requestFingerprint,
        p_messages: storedMessages,
        p_response: response,
      }),
    }, 'complete');
    const row = parseTurn(payload, 'complete');
    if (row.conversation_id.toLowerCase() !== id || row.idempotency_key.toLowerCase() !== key ||
        row.request_fingerprint !== metadata.requestFingerprint || row.status !== 'completed' ||
        row.response === null || row.completed_at === null || row.recovery_reason !== null ||
        JSON.stringify(parseResponse(row.response, 'complete')) !== JSON.stringify(response)) {
      throw new ConversationStoreError('protocol', 'complete');
    }
  }

  async reserveTurn(agencyId: string, conversationId: string, idempotencyKey: string, requestFingerprint: string): Promise<ConversationTurnReservation> {
    const id = validateIdentity(agencyId, conversationId, 'reserve');
    const key = idempotencyKey.toLowerCase();
    validateTurnIdentity(key, requestFingerprint, 'reserve');
    let payload: unknown;
    try {
      payload = await this.request('/rest/v1/rpc/reserve_conversation_turn_v2', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ p_conversation_id: id, p_idempotency_key: key, p_request_fingerprint: requestFingerprint }),
      }, 'reserve');
    } catch (error) {
      if (error instanceof ConversationStoreError && error.kind === 'conflict') return { state: 'mismatch' };
      throw error;
    }
    if (!isRecord(payload) || typeof payload.reservation_claimed !== 'boolean' || !('turn' in payload)) {
      throw new ConversationStoreError('protocol', 'reserve');
    }
    const turn = parseTurn(payload.turn, 'reserve');
    if (turn.conversation_id.toLowerCase() !== id || turn.idempotency_key.toLowerCase() !== key ||
        turn.request_fingerprint !== requestFingerprint) {
      throw new ConversationStoreError('protocol', 'reserve');
    }
    const record = await this.toRecord(turn, 'reserve');
    if (payload.reservation_claimed) {
      if (turn.status !== 'in_flight') throw new ConversationStoreError('protocol', 'reserve');
      return { state: 'reserved' };
    }
    if (turn.status === 'in_flight') return { state: 'in_flight' };
    if (turn.status === 'completed') return { state: 'completed', turn: record };
    if (!record.recoveryReason) throw new ConversationStoreError('protocol', 'reserve');
    return { state: 'recovery_required', reason: record.recoveryReason };
  }

  async findTurnByIdempotencyKey(agencyId: string, conversationId: string, idempotencyKey: string): Promise<PersistedTurnRecord | null> {
    const id = validateIdentity(agencyId, conversationId, 'find_turn');
    const key = idempotencyKey.toLowerCase();
    if (!UUID_V4_PATTERN.test(key)) throw new ConversationStoreError('invalid_input', 'find_turn');
    const turn = await this.readTurn(id, key, 'find_turn');
    return turn ? this.toRecord(turn, 'find_turn') : null;
  }

  async releaseTurn(agencyId: string, conversationId: string, idempotencyKey: string, requestFingerprint: string): Promise<boolean> {
    const id = validateIdentity(agencyId, conversationId, 'release');
    const key = idempotencyKey.toLowerCase();
    validateTurnIdentity(key, requestFingerprint, 'release');
    const result = await this.request('/rest/v1/rpc/release_conversation_turn', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_conversation_id: id, p_idempotency_key: key, p_request_fingerprint: requestFingerprint }),
    }, 'release');
    if (typeof result !== 'boolean') throw new ConversationStoreError('protocol', 'release');
    return result;
  }

  async markTurnRecoveryRequired(agencyId: string, conversationId: string, idempotencyKey: string, requestFingerprint: string, reason: string): Promise<void> {
    const id = validateIdentity(agencyId, conversationId, 'recovery');
    const key = idempotencyKey.toLowerCase();
    validateTurnIdentity(key, requestFingerprint, 'recovery');
    if (typeof reason !== 'string' || reason.trim().length < 1 || reason.trim().length > 500) {
      throw new ConversationStoreError('invalid_input', 'recovery');
    }
    const result = await this.request('/rest/v1/rpc/mark_conversation_turn_recovery_required', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        p_conversation_id: id,
        p_idempotency_key: key,
        p_request_fingerprint: requestFingerprint,
        p_recovery_reason: reason.trim(),
      }),
    }, 'recovery');
    if (typeof result !== 'boolean') throw new ConversationStoreError('protocol', 'recovery');
  }
}
