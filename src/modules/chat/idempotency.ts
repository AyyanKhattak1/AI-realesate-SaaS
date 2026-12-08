/**
 * UqabAI Real Estate AI Assistant - Idempotency Manager
 *
 * Implements request deduplication and mutation idempotency for the chat service.
 * Guarantees that retries with the same idempotency key and payload return the cached
 * response without re-executing booking or tool mutations.
 *
 * SECURITY INVARIANTS:
 * 1. UNCONDITIONAL PRODUCTION GUARD: Must NEVER be instantiated in production (NODE_ENV === 'production').
 * 2. UUIDv4 VALIDATION: Idempotency keys must be strictly validated UUIDv4 strings.
 * 3. COMPOSITE SCOPE: Keys are scoped to `${agencyId}:${conversationId}:${idempotencyKey}`.
 * 4. SHA-256 FINGERPRINT: Captures a cryptographic fingerprint of the normalized message payload.
 * 5. ATOMIC RESERVATION: Keys are reserved as 'in_flight' before mutations occur.
 * 6. CONFLICT DETECTION:
 *    - Same key + same fingerprint + completed: returns cached response.
 *    - Same key + different fingerprint: returns mismatch / conflict.
 *    - Same key while in_flight: returns in_flight / conflict.
 * 7. RETRY PERMISSION: Failed operations release the in-flight reservation so retries can proceed.
 * 8. 5-MINUTE CACHE TTL: Completed responses are cached for 300,000 ms (5 minutes).
 * 9. SAFE COPIES: Responses are deep-cloned on store and retrieval to prevent cache poisoning.
 */

import crypto from 'node:crypto';
import type { ChatResponse } from '../../types/api';
import type {
  IIdempotencyManager,
  IdempotencyCheckResult,
  IdempotencyStatus,
} from '../../types/chat';

export const COMPLETED_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const IN_FLIGHT_TIMEOUT_MS = 60 * 1000; // 60 seconds safety timeout

const UUID_V4_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Validates that an idempotency key conforms strictly to UUIDv4.
 */
export function isValidIdempotencyKey(key: string): boolean {
  if (!key || typeof key !== 'string') return false;
  return UUID_V4_REGEX.test(key.trim());
}

/**
 * Computes a deterministic SHA-256 fingerprint for a normalized user message.
 */
export function computeRequestFingerprint(message: string): string {
  if (typeof message !== 'string') {
    throw new Error('computeRequestFingerprint: message must be a string');
  }
  const normalized = message.trim();
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

interface IdempotencyRecord<T> {
  status: IdempotencyStatus;
  fingerprint: string;
  response?: T;
  reason?: string;
  createdAt: number;
  expiresAt: number;
}

export class InMemoryIdempotencyManager<T = ChatResponse>
  implements IIdempotencyManager<T>
{
  private readonly records = new Map<string, IdempotencyRecord<T>>();

  constructor() {
    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        'Security Violation: InMemoryIdempotencyManager is strictly for development and testing. ' +
        'Production deployments require dedicated persistent storage.'
      );
    }
  }

  private getCompositeKey(agencyId: string, conversationId: string, key: string): string {
    if (!agencyId || typeof agencyId !== 'string' || agencyId.trim() === '') {
      throw new Error('InMemoryIdempotencyManager: agencyId must be a non-empty string');
    }
    if (!conversationId || typeof conversationId !== 'string' || conversationId.trim() === '') {
      throw new Error('InMemoryIdempotencyManager: conversationId must be a non-empty string');
    }
    if (!isValidIdempotencyKey(key)) {
      throw new Error(
        `InMemoryIdempotencyManager: idempotency key '${key}' must be a valid UUIDv4 string.`
      );
    }
    return `${agencyId.trim()}:${conversationId.trim()}:${key.trim()}`;
  }

  private cleanupExpired(now = Date.now()): void {
    for (const [k, record] of this.records.entries()) {
      // recovery_required states are terminal and must NEVER be automatically purged
      // via ordinary in-flight timeout expiration.
      if (record.status !== 'recovery_required' && now >= record.expiresAt) {
        this.records.delete(k);
      }
    }
  }

  /**
   * Checks the status of an idempotency key.
   */
  async check(
    agencyId: string,
    conversationId: string,
    key: string,
    fingerprint: string
  ): Promise<IdempotencyCheckResult<T>> {
    const compositeKey = this.getCompositeKey(agencyId, conversationId, key);
    const now = Date.now();

    this.cleanupExpired(now);

    const record = this.records.get(compositeKey);
    if (!record || (record.status !== 'recovery_required' && now >= record.expiresAt)) {
      return { state: 'new' };
    }

    if (record.fingerprint !== fingerprint) {
      return { state: 'mismatch' };
    }

    if (record.status === 'recovery_required') {
      return {
        state: 'recovery_required',
        reason:
          record.reason ??
          'An external mutation was completed for this request, but persistence failed. Manual recovery is required.',
      };
    }

    if (record.status === 'in_flight') {
      return { state: 'in_flight' };
    }

    if (record.status === 'completed' && record.response !== undefined) {
      return {
        state: 'completed',
        cachedResponse: JSON.parse(JSON.stringify(record.response)) as T,
      };
    }

    return { state: 'new' };
  }

  /**
   * Atomically reserves an idempotency key as 'in_flight'.
   * Throws if already reserved, in conflict, or in recovery_required state.
   */
  async reserve(
    agencyId: string,
    conversationId: string,
    key: string,
    fingerprint: string
  ): Promise<boolean> {
    const compositeKey = this.getCompositeKey(agencyId, conversationId, key);
    const now = Date.now();

    this.cleanupExpired(now);

    const existing = this.records.get(compositeKey);
    if (existing) {
      if (existing.status === 'recovery_required') {
        throw new Error(
          'Idempotency conflict: an external mutation was already completed for this request, but persistence failed. Manual recovery is required.'
        );
      }
      if (now < existing.expiresAt) {
        if (existing.fingerprint !== fingerprint) {
          throw new Error(
            'Idempotency conflict: key is already registered with a different request payload.'
          );
        }
        if (existing.status === 'in_flight') {
          throw new Error(
            'Idempotency conflict: a request with this key is currently in flight.'
          );
        }
        if (existing.status === 'completed') {
          return false;
        }
      }
    }

    this.records.set(compositeKey, {
      status: 'in_flight',
      fingerprint,
      createdAt: now,
      expiresAt: now + IN_FLIGHT_TIMEOUT_MS,
    });

    return true;
  }

  /**
   * Marks an idempotency record as 'completed' and caches the response.
   */
  async complete(
    agencyId: string,
    conversationId: string,
    key: string,
    fingerprint: string,
    response: T
  ): Promise<void> {
    const compositeKey = this.getCompositeKey(agencyId, conversationId, key);
    const now = Date.now();

    this.records.set(compositeKey, {
      status: 'completed',
      fingerprint,
      response: JSON.parse(JSON.stringify(response)) as T,
      createdAt: now,
      expiresAt: now + COMPLETED_CACHE_TTL_MS,
    });
  }

  /**
   * Marks an idempotency record as 'recovery_required'.
   *
   * PROCESS-LOCAL LIMITATION:
   * This is an in-memory primitive for a single Node.js process and does not survive process restarts.
   * In-memory protection prevents duplicate retries within this process without claiming distributed
   * production durability.
   */
  async markRecoveryRequired(
    agencyId: string,
    conversationId: string,
    key: string,
    fingerprint: string,
    reason: string
  ): Promise<void> {
    const compositeKey = this.getCompositeKey(agencyId, conversationId, key);
    const now = Date.now();

    this.records.set(compositeKey, {
      status: 'recovery_required',
      fingerprint,
      reason,
      createdAt: now,
      expiresAt: Infinity, // Never automatically cleared via in-flight expiration
    });
  }

  /**
   * Releases an 'in_flight' reservation so the client may retry after failure.
   * Never releases a 'recovery_required' or 'completed' record.
   */
  async release(
    agencyId: string,
    conversationId: string,
    key: string
  ): Promise<void> {
    const compositeKey = this.getCompositeKey(agencyId, conversationId, key);
    const existing = this.records.get(compositeKey);
    if (existing && existing.status === 'in_flight') {
      this.records.delete(compositeKey);
    }
  }

  /**
   * Clears all stored records (test utility).
   */
  clearAll(): void {
    this.records.clear();
  }
}

