/**
 * UqabAI Real Estate AI Assistant - Development In-Memory Rate Limiter
 *
 * Implements the IRateLimiter contract using an in-memory sliding window.
 *
 * ARCHITECTURAL INVARIANT & PRODUCTION SAFETY:
 * 1. REJECTS PRODUCTION INSTANTIATION UNCONDITIONALLY:
 *    In serverless deployments (Vercel), in-memory state is partitioned across independent
 *    stateless lambda instances and lost on every cold start.
 *    Production rate limiting requires an external distributed key-value store (e.g. Upstash Redis).
 *    This class throws immediately if instantiated with NODE_ENV === 'production'.
 * 2. Scoped strictly to development, automated test suites, and local mock testing only.
 */

import type { IRateLimiter, RateLimitOptions, RateLimitResult } from '../../types/security.ts';

export class InMemoryRateLimiter implements IRateLimiter {
  private readonly buckets = new Map<string, number[]>();

  constructor() {
    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        'Security Violation: InMemoryRateLimiter cannot be instantiated in a production environment. ' +
          'Serverless production deployments require an external distributed store (e.g. Redis/Upstash).'
      );
    }
  }

  async checkLimit(options: RateLimitOptions): Promise<RateLimitResult> {
    const { key, limit, windowSeconds } = options;
    const now = Date.now();
    const windowMs = windowSeconds * 1000;
    const windowStart = now - windowMs;

    const timestamps = this.buckets.get(key) ?? [];
    // Prune timestamps older than windowStart
    const activeTimestamps = timestamps.filter((t) => t > windowStart);

    const resetAtMs = activeTimestamps.length > 0 ? activeTimestamps[0] + windowMs : now + windowMs;
    const resetAt = new Date(resetAtMs);

    if (activeTimestamps.length >= limit) {
      this.buckets.set(key, activeTimestamps);
      const retryAfterMs = Math.max(0, resetAtMs - now);
      return {
        allowed: false,
        remaining: 0,
        resetAt,
        retryAfterMs,
      };
    }

    activeTimestamps.push(now);
    this.buckets.set(key, activeTimestamps);

    return {
      allowed: true,
      remaining: Math.max(0, limit - activeTimestamps.length),
      resetAt,
    };
  }

  /**
   * Resets all rate limit buckets (useful for test isolation).
   */
  clear(): void {
    this.buckets.clear();
  }
}
