/**
 * UqabAI Real Estate AI Assistant - Trusted Client IP Extraction
 *
 * Implements deployment-specific client IP resolution.
 *
 * SECURITY INVARIANTS:
 * 1. Never trust arbitrary client-supplied forwarding headers (e.g. raw X-Forwarded-For)
 *    in production without a verified proxy boundary.
 * 2. On direct Vercel deployment, inspect `x-vercel-forwarded-for` which is managed and sanitized
 *    authoritatively by the Vercel Edge proxy layer.
 * 3. Validate extracted addresses using Node's `net.isIP()`. Malformed or missing IPs fail safely.
 * 4. Keep local development separate from production behavior.
 */

import net from 'node:net';

export interface GetClientIpOptions {
  headers: Headers | Record<string, string | string[] | undefined>;
  nodeEnv?: string;
  fallbackIp?: string;
}

export interface ClientIpResult {
  ip: string;
  source: 'vercel' | 'development-fallback' | 'quarantined';
  isValid: boolean;
}

function getHeaderValue(
  headers: Headers | Record<string, string | string[] | undefined>,
  name: string
): string | null {
  if (typeof (headers as Headers).get === 'function') {
    return (headers as Headers).get(name);
  }

  const record = headers as Record<string, string | string[] | undefined>;
  const lowerName = name.toLowerCase();

  for (const [key, value] of Object.entries(record)) {
    if (key.toLowerCase() === lowerName) {
      if (Array.isArray(value)) return value[0] ?? null;
      return value ?? null;
    }
  }

  return null;
}

/**
 * Extracts and strictly validates the trusted client IP address.
 */
export function getClientIp(options: GetClientIpOptions): ClientIpResult {
  const { headers, nodeEnv = process.env.NODE_ENV || 'development', fallbackIp = '127.0.0.1' } = options;
  const isProduction = nodeEnv === 'production';

  // 1. Production Mode: strictly rely on Vercel-sanitized edge proxy header only.
  //    x-real-ip, x-forwarded-for, and all other client-supplied forwarding headers
  //    are untrusted in production and MUST NOT be used for IP resolution.
  if (isProduction) {
    // Vercel Edge Network: x-vercel-forwarded-for contains only the connecting client IP
    const vercelForwarded = getHeaderValue(headers, 'x-vercel-forwarded-for');
    if (vercelForwarded) {
      const candidate = vercelForwarded.split(',')[0].trim();
      if (net.isIP(candidate) !== 0) {
        return { ip: candidate, source: 'vercel', isValid: true };
      }
    }

    // No trusted header available — quarantine
    return {
      ip: '0.0.0.0',
      source: 'quarantined',
      isValid: false,
    };
  }

  // 2. Non-Production Mode (development, testing): allow local fallbacks
  const vercelForwarded = getHeaderValue(headers, 'x-vercel-forwarded-for');
  if (vercelForwarded) {
    const candidate = vercelForwarded.split(',')[0].trim();
    if (net.isIP(candidate) !== 0) {
      return { ip: candidate, source: 'vercel', isValid: true };
    }
  }

  const forwardedFor = getHeaderValue(headers, 'x-forwarded-for');
  if (forwardedFor) {
    const candidate = forwardedFor.split(',')[0].trim();
    if (net.isIP(candidate) !== 0) {
      return { ip: candidate, source: 'development-fallback', isValid: true };
    }
  }

  const realIp = getHeaderValue(headers, 'x-real-ip');
  if (realIp) {
    const candidate = realIp.trim();
    if (net.isIP(candidate) !== 0) {
      return { ip: candidate, source: 'development-fallback', isValid: true };
    }
  }

  return {
    ip: net.isIP(fallbackIp) !== 0 ? fallbackIp : '127.0.0.1',
    source: 'development-fallback',
    isValid: true,
  };
}

