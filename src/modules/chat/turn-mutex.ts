/**
 * UqabAI Real Estate AI Assistant - Per-Conversation Turn Mutex
 *
 * Implements strict per-conversation turn serialization to guarantee that
 * only one active conversational turn or tool mutation runs at a time for any
 * given conversation.
 *
 * CONCURRENCY & ISOLATION INVARIANTS:
 * 1. COMPOSITE KEY: Locks are keyed by `${agencyId}:${conversationId}`.
 * 2. PER-CONVERSATION SERIALIZATION: Turns for the same conversation are strictly serialized (FIFO).
 * 3. CROSS-CONVERSATION CONCURRENCY: Different conversations (same or different agency) execute concurrently.
 * 4. 45-SECOND DEADLINE: Defaults to a 45,000 ms timeout per turn.
 * 5. COOPERATIVE ABORT: Supplies an AbortSignal to the operation and responds to caller-provided signals.
 * 6. UNSETTLED OPERATION LOCK RETENTION:
 *    If an operation times out or is aborted, the lock is NEVER released immediately while
 *    the underlying promise remains unsettled. The lock is retained until the underlying operation
 *    actually settles, preventing concurrent corruption from runaway async tasks.
 * 7. SAFE CLEANUP: Deletes map entries when the lock is completely idle to prevent memory leaks.
 * 8. PROCESS-LOCAL GUARANTEE: This is an in-memory primitive for a single Node.js process.
 *    It does NOT provide distributed locking across multi-instance or serverless cold starts.
 *
 * NOTE ON CANCELLATION PROPAGATION:
 * The existing IAIProvider, AIEngine, and business service interfaces do not currently accept
 * an AbortSignal. The cooperative AbortSignal provided by this mutex is available for caller
 * inspection and future integration, but cannot cancel in-flight HTTP requests or database operations
 * inside downstream providers yet. The mutex strictly retains the lock until the underlying
 * promise settles to ensure safety despite this limitation.
 */

import type { ITurnMutex, TurnMutexOptions } from '../../types/chat';

export const DEFAULT_TURN_TIMEOUT_MS = 45000; // 45 seconds

interface QueuedTurn {
  resolve: (releaseFn: () => void) => void;
  reject: (err: unknown) => void;
  signal?: AbortSignal;
}

class ConversationQueue {
  private isLocked = false;
  private queue: QueuedTurn[] = [];

  /**
   * Acquires the lock for this conversation, waiting in queue if already locked.
   */
  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      throw new Error('Operation aborted prior to turn lock acquisition.');
    }

    if (!this.isLocked) {
      this.isLocked = true;
      return () => this.release();
    }

    return new Promise<() => void>((resolve, reject) => {
      const entry: QueuedTurn = { resolve, reject, signal };

      const onAbort = () => {
        const idx = this.queue.indexOf(entry);
        if (idx !== -1) {
          this.queue.splice(idx, 1);
        }
        signal?.removeEventListener('abort', onAbort);
        reject(new Error('Operation aborted while waiting in turn lock queue.'));
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.queue.push(entry);
    });
  }

  /**
   * Releases the lock and yields to the next valid queued turn.
   */
  private release(): void {
    while (this.queue.length > 0) {
      const next = this.queue.shift()!;
      if (next.signal?.aborted) {
        // Skip previously aborted waiter
        continue;
      }
      next.resolve(() => this.release());
      return;
    }

    this.isLocked = false;
  }

  get isIdle(): boolean {
    return !this.isLocked && this.queue.length === 0;
  }

  get queuedCount(): number {
    return this.queue.length;
  }
}

export class TurnMutex implements ITurnMutex {
  private readonly locks = new Map<string, ConversationQueue>();

  private getCompositeKey(agencyId: string, conversationId: string): string {
    if (!agencyId || typeof agencyId !== 'string' || agencyId.trim() === '') {
      throw new Error('TurnMutex: agencyId must be a non-empty string');
    }
    if (!conversationId || typeof conversationId !== 'string' || conversationId.trim() === '') {
      throw new Error('TurnMutex: conversationId must be a non-empty string');
    }
    return `${agencyId.trim()}:${conversationId.trim()}`;
  }

  /**
   * Executes an operation exclusively for the given conversation.
   */
  async runExclusive<T>(
    agencyId: string,
    conversationId: string,
    operation: (signal: AbortSignal) => Promise<T>,
    options?: TurnMutexOptions
  ): Promise<T> {
    const key = this.getCompositeKey(agencyId, conversationId);

    let queue = this.locks.get(key);
    if (!queue) {
      queue = new ConversationQueue();
      this.locks.set(key, queue);
    }

    const timeoutMs = options?.timeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
    const parentSignal = options?.signal;

    // 1. Wait for and acquire the lock
    const releaseLock = await queue.acquire(parentSignal);

    // 2. Set up cooperative AbortController for deadline and parent signal
    const turnController = new AbortController();
    let timedOut = false;
    let timer: NodeJS.Timeout | null = null;

    let timeoutPromise: Promise<never> | null = null;
    let timeoutReject: ((err: unknown) => void) | null = null;

    if (timeoutMs > 0 && timeoutMs < Infinity) {
      timeoutPromise = new Promise<never>((_, reject) => {
        timeoutReject = reject;
      });

      timer = setTimeout(() => {
        timedOut = true;
        const timeoutErr = new Error(`Turn execution deadline of ${timeoutMs}ms exceeded.`);
        turnController.abort(timeoutErr);
        timeoutReject?.(timeoutErr);
      }, timeoutMs);
    }

    const onParentAbort = () => {
      turnController.abort(new Error('Parent operation aborted.'));
    };

    if (parentSignal) {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }

    // 3. Invoke the operation
    const operationPromise = operation(turnController.signal);

    try {
      if (timeoutPromise) {
        return await Promise.race([operationPromise, timeoutPromise]);
      }
      return await operationPromise;
    } finally {
      if (timer) clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);

      // CRITICAL INVARIANT:
      // If the operation timed out or was aborted, operationPromise may still be executing
      // in the background. We must NOT release the lock to the next turn while the underlying
      // operation is unsettled. The lock remains held until operationPromise completes.
      if (timedOut || parentSignal?.aborted) {
        operationPromise
          .catch(() => {})
          .finally(() => {
            releaseLock();
            if (queue?.isIdle) {
              this.locks.delete(key);
            }
          });
      } else {
        releaseLock();
        if (queue.isIdle) {
          this.locks.delete(key);
        }
      }
    }
  }

  /**
   * Diagnostic: returns current number of active lock entries in memory.
   */
  getActiveLockCount(): number {
    return this.locks.size;
  }
}

