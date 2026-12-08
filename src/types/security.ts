/**
 * UqabAI Real Estate AI Assistant - Security & Validation Types
 * 
 * Defines contracts for rate limiting, origin validation, and application errors.
 * 
 * SECURITY INVARIANT:
 * Origin and Referer validation checks are browser CORS boundaries.
 * They do NOT authenticate requests or protect against non-browser HTTP clients.
 */

export interface RateLimitOptions {
  /** Unique key identifying the rate limit bucket (e.g. `ip:${clientIp}` or `agency:${agencyId}`) */
  key: string;
  /** Maximum number of allowed requests in the time window */
  limit: number;
  /** Window size in seconds */
  windowSeconds: number;
}

export interface RateLimitResult {
  /** Whether the request is permitted */
  allowed: boolean;
  /** Remaining request quota in the current window */
  remaining: number;
  /** Instant when the rate limit window resets */
  resetAt: Date;
  /** Milliseconds until reset */
  retryAfterMs?: number;
}

export interface IRateLimiter {
  /**
   * Checks whether the current request complies with configured rate limits.
   * NOTE: Serverless deployments require an external shared store (e.g., Redis/Upstash).
   * In-memory rate limiting is ephemeral and insufficient for production.
   */
  checkLimit(options: RateLimitOptions): Promise<RateLimitResult>;
}

export interface OriginValidationResult {
  /** Whether the origin header matches the agency's verified domains */
  isAllowed: boolean;
  /** The normalized origin being inspected */
  checkedOrigin: string | null;
  /** Reason for rejection if not allowed */
  reason?: string;
}

export interface IOriginValidator {
  /**
   * Validates an incoming request's Origin header against verified agency domains.
   * Enforces browser CORS request boundaries for cross-origin fetch / XHR calls.
   * 
   * SECURITY DISTINCTION:
   * - CORS vs Framing: This check governs CORS response headers for API fetch requests.
   *   It does NOT prevent unauthorized iframe framing; iframe protection requires
   *   the HTTP response header `Content-Security-Policy: frame-ancestors <domains>`
   *   (and legacy `X-Frame-Options`).
   * - Not Authentication: Origin and Referer headers are browser-supplied metadata.
   *   They do NOT authenticate users or callers, and non-browser clients (curl, scripts)
   *   can omit or spoof them. Neither Origin nor Referer can be trusted as authentication.
   */
  validateOrigin(
    origin: string | null | undefined,
    allowedDomains: string[]
  ): OriginValidationResult;
}

export type ErrorCode =
  | 'BAD_REQUEST'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'UNPROCESSABLE_ENTITY'
  | 'RATE_LIMITED'
  | 'TENANT_NOT_FOUND'
  | 'TENANT_SUSPENDED'
  | 'DOMAIN_UNAUTHORIZED'
  | 'QUOTA_EXCEEDED'
  | 'BOOKING_CAPACITY_EXCEEDED'
  | 'INVALID_TIMEZONE'
  | 'DST_TRANSITION_REJECTED'
  | 'PAYLOAD_TOO_LARGE'
  | 'INTERNAL_ERROR'
  | 'SERVICE_UNAVAILABLE';

export interface AppErrorDetails {
  code: ErrorCode;
  message: string;
  statusCode: number;
  details?: unknown;
}

export type {
  SessionTokenPayload,
  CreateSessionTokenParams,
  VerifySessionTokenParams,
  SessionVerificationResult,
} from '../lib/security/session.ts';

export type {
  CanonicalOriginResult,
} from '../lib/security/cors.ts';


