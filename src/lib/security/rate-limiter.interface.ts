/**
 * UqabAI Real Estate AI Assistant - Rate Limiter Interface
 * 
 * Defines the contract for request throttling and quota enforcement.
 * 
 * INFRASTRUCTURE REQUIREMENT:
 * In serverless environments (e.g. Next.js on Vercel), in-memory rate limiting
 * is ephemeral and resets with every cold start or concurrent container.
 * Production rate limiting requires an external distributed key-value store
 * (e.g., Redis via Upstash or Central Registry atomic counters).
 * 
 * This interface establishes the boundary so that production rate limiting
 * can be plugged in seamlessly without altering service or API handler logic.
 */

import type { IRateLimiter, RateLimitOptions, RateLimitResult } from '../../types/security';

export type { IRateLimiter, RateLimitOptions, RateLimitResult };

