import type { SessionSigningConfig } from '../env.ts';
import { verifyWidgetOriginAssertion } from './widget-origin-assertion.ts';

/**
 * UqabAI Real Estate AI Assistant - Canonical Origin Handling and CORS
 *
 * Implements strict canonical HTTP/HTTPS origin parsing, normalization,
 * and minimal CORS response headers.
 *
 * SECURITY INVARIANTS:
 * 1. CORS IS NOT AUTHENTICATION. CORS response headers instruct compliant browsers
 *    whether JavaScript is permitted to read an HTTP response. They do not authenticate
 *    callers or block non-browser requests.
 * 2. Strict Origin Normalization: Opaque origins ('null', 'about:blank', 'data:', 'blob:'),
 *    credentials ('user:pass@'), paths, query parameters, and fragments are strictly rejected.
 * 3. Minimal Allowed Surface: Only POST and OPTIONS methods, and only strictly required
 *    headers ('Content-Type', 'X-Agency-Token', 'X-Session-Token', 'X-Widget-Origin',
 *    'X-Widget-Origin-Assertion', 'Idempotency-Key', 'X-Idempotency-Key') are permitted.
 * 4. Separate Concerns: Preflight handling (OPTIONS) verifies origin syntax; actual
 *    widget-origin, tenant, and verified-domain authorization is enforced per request.
 */

export const CORS_ALLOWED_METHODS = 'POST, OPTIONS' as const;
export const CORS_ALLOWED_HEADERS = 'Content-Type, X-Agency-Token, X-Session-Token, X-Widget-Origin, X-Widget-Origin-Assertion, Idempotency-Key, X-Idempotency-Key' as const;
export const CORS_MAX_AGE_SECONDS = 86400 as const;

export interface CanonicalOriginResult {
  isValid: boolean;
  canonicalOrigin?: string;
  reason?: string;
}

export interface RequestOriginContext {
  /** Origin of the current document; used only for CORS response headers. */
  responseOrigin: string;
  /** Origin being checked against the tenant's verified website domains. */
  tenantOrigin: string;
}

/**
 * Reads iframe and direct-widget origins separately. An iframe's API requests
 * originate from the hosted widget, while its parent website origin is passed
 * as X-Widget-Origin and still checked against the resolved tenant's registry
 * domains by the request handler. The server HMAC binds candidate origin to the
 * token, and the browser request Origin must also be the hosted widget APP_URL.
 */
export function getRequestOriginContext(
  headers: Headers,
  embedToken?: string,
  signingConfig?: SessionSigningConfig,
  now = Date.now(),
  hostedWidgetOrigin?: string,
): RequestOriginContext | null {
  const response = parseCanonicalOrigin(headers.get('origin'));
  if (!response.isValid || !response.canonicalOrigin) return null;

  const suppliedTenantOrigin = headers.get('x-widget-origin');
  if (suppliedTenantOrigin === null) {
    return { responseOrigin: response.canonicalOrigin, tenantOrigin: response.canonicalOrigin };
  }

  // Embedded API calls execute inside the hosted widget origin. Binding the
  // browser's actual Origin to APP_URL prevents an unrelated page from using
  // a copied assertion and receiving a tenant-authorized CORS response.
  const hosted = parseCanonicalOrigin(hostedWidgetOrigin);
  if (!hosted.isValid || !hosted.canonicalOrigin || hosted.canonicalOrigin !== response.canonicalOrigin) return null;

  const tenant = parseCanonicalOrigin(suppliedTenantOrigin);
  if (!tenant.isValid || !tenant.canonicalOrigin) return null;
  const assertion = headers.get('x-widget-origin-assertion');
  if (!embedToken || !signingConfig || !assertion ||
      !verifyWidgetOriginAssertion(assertion, embedToken, tenant.canonicalOrigin, signingConfig, now)) return null;
  return { responseOrigin: response.canonicalOrigin, tenantOrigin: tenant.canonicalOrigin };
}

/**
 * Parses and normalizes an Origin header strictly into canonical form.
 *
 * Canonical format: `<scheme>://<hostname>[:<port>]`
 * - Scheme is lowercase ('http' or 'https').
 * - Hostname is lowercase.
 * - Default ports (:80 for HTTP, :443 for HTTPS) are stripped.
 * - Non-default ports are preserved.
 * - Trailing slashes, paths, queries, fragments, credentials, and non-HTTP protocols are rejected.
 */
export function parseCanonicalOrigin(rawOrigin: string | null | undefined): CanonicalOriginResult {
  if (!rawOrigin || typeof rawOrigin !== 'string' || rawOrigin.trim() === '') {
    return { isValid: false, reason: 'Origin header is missing or empty' };
  }

  const trimmed = rawOrigin.trim();

  // Reject opaque or null origins
  const lower = trimmed.toLowerCase();
  if (
    lower === 'null' ||
    lower === 'about:blank' ||
    lower.startsWith('data:') ||
    lower.startsWith('blob:') ||
    lower.startsWith('file:')
  ) {
    return { isValid: false, reason: 'Opaque, null, or local origins are strictly rejected' };
  }

  // Reject origins containing user credentials
  if (trimmed.includes('@')) {
    return { isValid: false, reason: 'Origin containing user credentials is strictly rejected' };
  }

  // Reject origins containing query parameters or fragments
  if (trimmed.includes('?') || trimmed.includes('#')) {
    return { isValid: false, reason: 'Origin containing query parameters or fragments is strictly rejected' };
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { isValid: false, reason: 'Invalid Origin URL format' };
  }

  // Enforce HTTP / HTTPS scheme only
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { isValid: false, reason: `Disallowed protocol '${url.protocol}'. Only http: and https: are permitted.` };
  }

  // Reject any embedded path
  if (url.pathname !== '/' && url.pathname !== '') {
    return { isValid: false, reason: 'Origin containing path segments is strictly rejected' };
  }

  // Check username/password on URL object as secondary defense
  if (url.username || url.password) {
    return { isValid: false, reason: 'Origin containing user credentials is strictly rejected' };
  }

  // Normalize port: strip default ports 80/443
  const protocol = url.protocol.toLowerCase();
  const hostname = url.hostname.toLowerCase();

  if (!hostname) {
    return { isValid: false, reason: 'Origin hostname cannot be empty' };
  }

  let portPart = '';
  if (url.port) {
    const portNum = parseInt(url.port, 10);
    const isDefaultPort = (protocol === 'http:' && portNum === 80) || (protocol === 'https:' && portNum === 443);
    if (!isDefaultPort && !Number.isNaN(portNum)) {
      portPart = `:${portNum}`;
    }
  }

  const canonicalOrigin = `${protocol}//${hostname}${portPart}`;
  return {
    isValid: true,
    canonicalOrigin,
  };
}

/**
 * Builds standard CORS headers for an OPTIONS preflight request.
 */
export function buildCorsPreflightHeaders(canonicalOrigin: string): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': canonicalOrigin,
    'Access-Control-Allow-Methods': CORS_ALLOWED_METHODS,
    'Access-Control-Allow-Headers': CORS_ALLOWED_HEADERS,
    'Access-Control-Max-Age': String(CORS_MAX_AGE_SECONDS),
    'Vary': 'Origin',
  };
}

/**
 * Builds standard CORS headers for an authorized response.
 */
export function buildCorsResponseHeaders(canonicalOrigin: string): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': canonicalOrigin,
    'Vary': 'Origin',
  };
}

/**
 * Builds headers for an unauthorized response (omits Access-Control-Allow-Origin).
 */
export function buildDisallowedCorsHeaders(): Record<string, string> {
  return {
    'Vary': 'Origin',
  };
}

/**
 * Handles an OPTIONS preflight request.
 * Returns HTTP 204 with minimal CORS preflight headers for valid origins,
 * or HTTP 204 with disallowed CORS headers for invalid/missing origins.
 */
export function handleCorsPreflight(request: Request): Response {
  const rawOrigin = request.headers.get('origin');
  const result = parseCanonicalOrigin(rawOrigin);

  if (!result.isValid || !result.canonicalOrigin) {
    return new Response(null, {
      status: 204,
      headers: buildDisallowedCorsHeaders(),
    });
  }

  return new Response(null, {
    status: 204,
    headers: buildCorsPreflightHeaders(result.canonicalOrigin),
  });
}

