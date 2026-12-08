/**
 * UqabAI Real Estate AI Assistant - Request Origin Validator
 * 
 * Validates request Origin headers against the agency's verified domains for CORS.
 * 
 * ============================================================================
 * CRITICAL BROWSER SECURITY DISTINCTIONS & INVARIANTS:
 * ============================================================================
 * 1. CORS IS NOT AUTHENTICATION:
 *    - The Origin header is sent by browsers during cross-origin fetch/XHR requests.
 *    - Validating the Origin determines whether the browser is allowed to read the
 *      API response via CORS headers (Access-Control-Allow-Origin).
 *    - Origin checking does NOT prove the identity or authorization of a user.
 * 
 * 2. CORS DOES NOT PREVENT IFRAME EMBEDDING:
 *    - CORS headers apply strictly to XMLHttpRequest / fetch network requests.
 *    - Browsers do NOT evaluate CORS when loading an <iframe>.
 *    - To restrict which domains may embed the widget in an <iframe>, the server
 *      must deliver the HTTP response header:
 *        `Content-Security-Policy: frame-ancestors 'self' <verified_domains>;`
 *      (along with legacy `X-Frame-Options: SAMEORIGIN` where applicable).
 *    - Neither Origin validation nor CORS headers provide iframe clickjacking or
 *      framing protection.
 * 
 * 3. REFERER IS NEVER AN AUTHENTICATION CREDENTIAL:
 *    - Referer headers can be suppressed by browser privacy modes, strict
 *      `Referrer-Policy: no-referrer` directives, or spoofed by non-browser clients.
 *    - Never rely on Referer for authorization or authentication.
 * 
 * 4. NON-BROWSER CLIENT BEHAVIOR:
 *    - Non-browser HTTP clients (curl, backend webhooks, scripts) do not enforce
 *      browser origin restrictions and can omit or forge arbitrary Origin headers.
 *    - Non-browser endpoints (e.g. webhook listeners, management APIs) must be
 *      authenticated via cryptographically verified signatures (HMAC) or secret keys,
 *      never by inspecting Origin or Referer.
 */

import type { IOriginValidator, OriginValidationResult } from '../../types/security';

export class OriginValidator implements IOriginValidator {
  /**
   * Validates whether an incoming Origin header is permitted according to
   * the agency's authoritative list of verified domains.
   * 
   * Behavior:
   * - Missing/Empty: Returns `isAllowed: false` (rejected for cross-origin browser calls).
   * - Exact Match: Matches `https://agency.com` against `agency.com`.
   * - Port Handling: Strips port numbers so `http://localhost:3000` matches `localhost`.
   * - Subdomain Wildcards: `*.agency.com` matches `sub.agency.com` and `agency.com`.
   * - Suffix/Prefix Spoofing: `evil-agency.com` or `evildubai-agency.com` are rejected.
   * - Malformed URL: Gracefully rejected without unhandled exceptions.
   */
  validateOrigin(
    origin: string | null | undefined,
    allowedDomains: string[]
  ): OriginValidationResult {
    if (!origin || origin.trim() === '') {
      return {
        isAllowed: false,
        checkedOrigin: null,
        reason: 'Missing or empty Origin header',
      };
    }

    const trimmed = origin.trim();

    // Extract hostname from the origin URL
    let originHostname: string;
    try {
      const url = new URL(trimmed);
      originHostname = url.hostname.toLowerCase();
    } catch {
      // In case a bare domain was passed instead of a full URL
      const sanitized = trimmed.replace(/^https?:\/\//i, '').split('/')[0].split(':')[0];
      if (!sanitized) {
        return {
          isAllowed: false,
          checkedOrigin: trimmed,
          reason: 'Invalid Origin URL format',
        };
      }
      originHostname = sanitized.toLowerCase();
    }

    if (!allowedDomains || allowedDomains.length === 0) {
      return {
        isAllowed: false,
        checkedOrigin: originHostname,
        reason: 'No verified domains configured for this agency',
      };
    }

    const isMatch = allowedDomains.some((configuredDomain) => {
      const cleanConfigured = configuredDomain
        .trim()
        .toLowerCase()
        .replace(/^https?:\/\//i, '')
        .split('/')[0]
        .split(':')[0];

      // Exact domain match
      if (originHostname === cleanConfigured) {
        return true;
      }

      // Wildcard subdomain match (e.g. *.agency.com matches sub.agency.com)
      if (cleanConfigured.startsWith('*.')) {
        const rootDomain = cleanConfigured.slice(2);
        return originHostname === rootDomain || originHostname.endsWith(`.${rootDomain}`);
      }

      return false;
    });

    if (isMatch) {
      return {
        isAllowed: true,
        checkedOrigin: originHostname,
      };
    }

    return {
      isAllowed: false,
      checkedOrigin: originHostname,
      reason: `Origin '${originHostname}' does not match any verified agency domains`,
    };
  }
}

