/**
 * UqabAI Real Estate AI Assistant - Chat Service & Concurrency Contracts
 *
 * Defines contracts for:
 * 1. Conversation storage (server-authoritative history)
 * 2. Per-conversation turn mutex (concurrency serialization)
 * 3. Idempotency management (atomic mutation reservation & caching)
 * 4. Chat service execution options
 */

import type { AIMessage } from './providers';
import type { AgencySettings } from './database';
import type { ChatResponse } from './api';

// ============================================================================
// 1. CONVERSATION STORE
// ============================================================================

export interface TurnMetadata {
  /** Idempotency key associated with this completed turn */
  idempotencyKey?: string;
  /** Request message SHA-256 fingerprint */
  requestFingerprint?: string;
  /** Complete cached chat response */
  response?: ChatResponse;
}

export interface PersistedTurnRecord {
  messages: AIMessage[];
  idempotencyKey: string;
  requestFingerprint: string;
  status: IdempotencyStatus;
  response?: ChatResponse;
  recoveryReason?: string;
  metadata?: TurnMetadata;
}

export type ConversationTurnReservation =
  | { state: 'reserved' }
  | { state: 'completed'; turn: PersistedTurnRecord }
  | { state: 'in_flight' }
  | { state: 'mismatch' }
  | { state: 'recovery_required'; reason: string };

export interface IConversationStore {
  /**
   * Retrieves server-authoritative message history for a given conversation.
   * MUST return safe copies so callers cannot mutate internal stored history.
   */
  getHistory(agencyId: string, conversationId: string): Promise<AIMessage[]>;

  /**
   * Appends a complete, validated turn atomically to conversation history.
   * A turn must follow the canonical sequence:
   * 1. User message
   * 2. Assistant tool-call message (when applicable)
   * 3. Corresponding tool result messages in matching order
   * 4. Assistant final response
   *
   * If validation fails, history MUST remain unchanged (all-or-nothing).
   */
  appendTurn(
    agencyId: string,
    conversationId: string,
    messages: AIMessage[],
    metadata?: TurnMetadata
  ): Promise<void>;

  /** Reserves a durable turn key before any model or service execution. */
  reserveTurn(
    agencyId: string,
    conversationId: string,
    idempotencyKey: string,
    requestFingerprint: string
  ): Promise<ConversationTurnReservation>;

  /**
   * Reads the durable turn state. Completed responses from this record, not a
   * process-local idempotency cache, are authoritative.
   */
  findTurnByIdempotencyKey(
    agencyId: string,
    conversationId: string,
    idempotencyKey: string
  ): Promise<PersistedTurnRecord | null>;

  /** Removes only a matching in-flight reservation with no successful mutation. */
  releaseTurn(
    agencyId: string,
    conversationId: string,
    idempotencyKey: string,
    requestFingerprint: string
  ): Promise<boolean>;

  /** Makes an uncertain successful external mutation terminal for automatic retries. */
  markTurnRecoveryRequired(
    agencyId: string,
    conversationId: string,
    idempotencyKey: string,
    requestFingerprint: string,
    reason: string
  ): Promise<void>;

  /**
   * Clears history for a specific conversation (primarily for testing/cleanup).
   */
  clearHistory?(agencyId: string, conversationId: string): Promise<void>;
}

// ============================================================================
// 2. TURN MUTEX
// ============================================================================

export interface TurnMutexOptions {
  /** Operation deadline in milliseconds (default: 45000 ms) */
  timeoutMs?: number;
  /** External cancellation signal (e.g. from client disconnect) */
  signal?: AbortSignal;
}

export interface ITurnMutex {
  /**
   * Runs an operation exclusively for a given agency + conversation.
   * Only one operation may execute at a time per conversation.
   * Operations for different conversations proceed concurrently.
   *
   * DEADLINE & CANCELLATION INVARIANTS:
   * - A 45-second deadline is enforced by default.
   * - If deadline fires or signal aborts, the operation receives an abort signal.
   * - The lock MUST NOT be released while the underlying operation remains unsettled.
   *   It remains locked until the operation promise actually resolves or rejects.
   */
  runExclusive<T>(
    agencyId: string,
    conversationId: string,
    operation: (signal: AbortSignal) => Promise<T>,
    options?: TurnMutexOptions
  ): Promise<T>;
}

// ============================================================================
// 3. IDEMPOTENCY MANAGER
// ============================================================================

export type IdempotencyStatus = 'in_flight' | 'completed' | 'recovery_required';

export type IdempotencyCheckResult<T = ChatResponse> =
  | { state: 'new' }
  | { state: 'completed'; cachedResponse: T }
  | { state: 'in_flight' }
  | { state: 'mismatch' }
  | { state: 'recovery_required'; reason: string };

export interface IIdempotencyManager<T = ChatResponse> {
  /**
   * Checks the state of an idempotency key before or after acquiring the mutex.
   */
  check(
    agencyId: string,
    conversationId: string,
    key: string,
    fingerprint: string
  ): Promise<IdempotencyCheckResult<T>>;

  /**
   * Atomically reserves an idempotency key as 'in_flight' before mutations occur.
   * Returns true if reservation succeeded.
   */
  reserve(
    agencyId: string,
    conversationId: string,
    key: string,
    fingerprint: string
  ): Promise<boolean>;

  /**
   * Completes an idempotency reservation, caching the response for 5 minutes (TTL).
   */
  complete(
    agencyId: string,
    conversationId: string,
    key: string,
    fingerprint: string,
    response: T
  ): Promise<void>;

  /**
   * Marks a key as terminal 'recovery_required' when an external mutation succeeded
   * but subsequent persistence failed. This state does NOT expire with the ordinary
   * 60-second in-flight timeout, preventing retries from duplicating the mutation.
   */
  markRecoveryRequired(
    agencyId: string,
    conversationId: string,
    key: string,
    fingerprint: string,
    reason: string
  ): Promise<void>;

  /**
   * Releases an 'in_flight' reservation if the underlying operation failed,
   * allowing retries with the same key.
   */
  release(
    agencyId: string,
    conversationId: string,
    key: string
  ): Promise<void>;
}

// ============================================================================
// 4. CHAT SERVICE EXECUTION OPTIONS
// ============================================================================

export interface ChatExecutionOptions {
  /** Server-authoritative conversation UUID */
  conversationId?: string;
  /** UUIDv4 idempotency key */
  idempotencyKey?: string;
  /** Agency settings loaded from the agency database (singleton) */
  agencySettings?: AgencySettings;
  /** External cancellation signal */
  signal?: AbortSignal;
}
