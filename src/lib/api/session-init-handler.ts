/**
 * UqabAI Real Estate AI Assistant - Session Initialization Route Handler
 *
 * Implements the handler factory for POST /api/session/init.
 * Responsible for:
 * 1. Client IP extraction
 * 2. Canonical Origin parsing and validation
 * 3. Bounded JSON reading (64 KB cap)
 * 4. Request schema validation (sessionInitRequestSchema)
 * 5. Injected IP rate limiting (Test/Dev only)
 * 6. Tenant resolution (fails closed in production via DeferredTenantResolver with HTTP 503)
 * 7. Agency verified-domain authorization
 * 8. Agency lifecycle status check
 * 9. Server-authoritative UUID generation (crypto.randomUUID())
 * 10. Cryptographic HMAC session token creation
 * 11. Allowlisted public agency settings extraction
 * 12. Uniform API response envelope & CORS headers
 *
 * SECURITY INVARIANTS:
 * - Production must use DeferredTenantResolver and fail closed with 503 until a real tenant registry exists.
 * - Never use in-memory stores, rate limiters, or mock AI in production.
 * - Session and conversation IDs must be generated server-side using crypto.randomUUID().
 * - Expose only the approved seven public agency settings fields.
 * - Require and validate the tenant origin. CORS is not authentication.
 */

import crypto from 'node:crypto';
import type { ApiResponseSuccess, SessionInitResponse } from '../../types/api.ts';
import type { AgencySettings } from '../../types/database.ts';
import type { IOriginValidator, IRateLimiter } from '../../types/security.ts';
import type { ITenantResolver, TenantContext } from '../../types/tenant.ts';
import { getSessionSigningConfig, type SessionSigningConfig } from '../env.ts';
import { readBoundedJson } from '../security/body-reader.ts';
import {
  buildCorsResponseHeaders,
  buildDisallowedCorsHeaders,
  parseCanonicalOrigin,
} from '../security/cors.ts';
import { AppError, formatErrorResponse } from '../security/errors.ts';
import { getClientIp } from '../security/ip.ts';
import { OriginValidator } from '../security/origin.ts';
import { createSessionToken } from '../security/session.ts';
import {
  extractPublicAgencySettings,
  sessionInitRequestSchema,
} from '../validation/session.ts';
import { DeferredTenantResolver } from '../../modules/tenant/tenant-resolver.interface.ts';

export interface SessionInitHandlerDependencies {
  tenantResolver?: ITenantResolver;
  rateLimiter?: IRateLimiter;
  signingConfig?: SessionSigningConfig;
  getAgencySettings?: (context: TenantContext) => Promise<AgencySettings> | AgencySettings;
  originValidator?: IOriginValidator;
  now?: () => number;
  nodeEnv?: string;
}

/**
 * Creates an injectable handler for POST /api/session/init.
 */
export function createSessionInitHandler(
  deps?: SessionInitHandlerDependencies
): (request: Request) => Promise<Response> {
  const tenantResolver = deps?.tenantResolver ?? new DeferredTenantResolver();
  const rateLimiter = deps?.rateLimiter;
  const getAgencySettings = deps?.getAgencySettings;
  const originValidator = deps?.originValidator ?? new OriginValidator();
  const now = deps?.now ?? (() => Date.now());
  const nodeEnv = deps?.nodeEnv ?? process.env.NODE_ENV;

  return async function sessionInitHandler(request: Request): Promise<Response> {
    let canonicalOrigin: string | null = null;
    let isDomainUnauthorized = false;

    try {
      // 1. Extract trusted client IP
      const ipResult = getClientIp({
        headers: request.headers,
        nodeEnv,
      });

      // 2. Parse & normalize canonical Origin header
      const rawOrigin = request.headers.get('origin');
      const originResult = parseCanonicalOrigin(rawOrigin);
      if (!originResult.isValid || !originResult.canonicalOrigin) {
        throw AppError.badRequest(
          originResult.reason || 'Invalid or missing Origin header'
        );
      }
      canonicalOrigin = originResult.canonicalOrigin;

      // 3. Read bounded request body (64 KB cap)
      const rawBody = await readBoundedJson<unknown>(request, 65536);

      // 4. Validate body against sessionInitRequestSchema (requires embedToken)
      const bodyValidation = sessionInitRequestSchema.safeParse(rawBody);
      if (!bodyValidation.success) {
        const firstIssue = bodyValidation.error.issues[0];
        throw AppError.badRequest(
          `Invalid request body: ${firstIssue?.path.join('.') || 'body'} - ${firstIssue?.message || 'validation failed'}`
        );
      }
      const { embedToken } = bodyValidation.data;

      // 5. Injected Early IP Rate Limiter Check (Test/Dev only)
      if (rateLimiter) {
        const rateLimitResult = await rateLimiter.checkLimit({
          key: `ip:init:${ipResult.ip}`,
          limit: 60,
          windowSeconds: 60,
        });
        if (!rateLimitResult.allowed) {
          throw AppError.rateLimited('Rate limit exceeded. Please try again later.');
        }
      }

      // 6. Resolve Tenant via ITenantResolver
      const tenantResult = await tenantResolver.resolveTenant({
        embedToken,
        origin: canonicalOrigin,
        clientIp: ipResult.ip,
      });

      if (!tenantResult.success) {
        switch (tenantResult.code) {
          case 'REGISTRY_UNAVAILABLE':
            throw new AppError('SERVICE_UNAVAILABLE', tenantResult.message, 503);
          case 'TOKEN_INVALID':
            throw AppError.tenantNotFound(tenantResult.message);
          case 'TOKEN_REVOKED':
          case 'AGENCY_SUSPENDED':
            throw AppError.forbidden(tenantResult.message);
          case 'DOMAIN_UNAUTHORIZED':
            isDomainUnauthorized = true;
            throw AppError.domainUnauthorized(tenantResult.message);
          case 'QUOTA_EXCEEDED':
            throw new AppError('QUOTA_EXCEEDED', tenantResult.message, 429);
          default:
            throw AppError.badRequest(tenantResult.message);
        }
      }

      const { context } = tenantResult;

      // 7. Validate canonical Origin against agency's verified domains
      const originCheck = originValidator.validateOrigin(
        canonicalOrigin,
        context.agency.verifiedDomains
      );
      if (!originCheck.isAllowed) {
        isDomainUnauthorized = true;
        throw AppError.domainUnauthorized(
          originCheck.reason || 'Origin domain not authorized for this agency'
        );
      }

      // 8. Validate agency status
      if (context.agency.status !== 'active') {
        throw AppError.forbidden(`Agency is ${context.agency.status}`);
      }

      if (!getAgencySettings) {
        throw new AppError('SERVICE_UNAVAILABLE', 'Agency configuration is temporarily unavailable.', 503);
      }
      let publicSettings: ReturnType<typeof extractPublicAgencySettings>;
      try {
        publicSettings = extractPublicAgencySettings(await getAgencySettings(context));
      } catch {
        throw new AppError('SERVICE_UNAVAILABLE', 'Agency configuration is temporarily unavailable.', 503);
      }

      // 9. Generate server-authoritative UUIDs (raw UUIDv4, without prefixes)
      const sessionId = crypto.randomUUID();
      const conversationId = crypto.randomUUID();

      // 10. Sign HMAC session token
      const currentNow = now();
      const activeSigningConfig = deps?.signingConfig ?? getSessionSigningConfig();
      const sessionToken = createSessionToken(
        {
          sid: sessionId,
          cid: conversationId,
          aid: context.agency.id,
          ori: canonicalOrigin,
          now: currentNow,
          sat: currentNow,
        },
        activeSigningConfig
      );

      // Return HTTP 200 only after configuration validation and token creation.
      const responseBody: ApiResponseSuccess<SessionInitResponse> = {
        success: true,
        data: {
          sessionToken,
          sessionId,
          conversationId,
          agency: publicSettings,
        },
      };

      return new Response(JSON.stringify(responseBody), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          ...buildCorsResponseHeaders(canonicalOrigin),
        },
      });
    } catch (error: unknown) {
      const formatted = formatErrorResponse(error);
      const statusCode = error instanceof AppError ? error.statusCode : 500;

      // Disallow CORS headers if origin is invalid or domain was unauthorized
      const corsHeaders =
        canonicalOrigin && !isDomainUnauthorized
          ? buildCorsResponseHeaders(canonicalOrigin)
          : buildDisallowedCorsHeaders();

      return new Response(JSON.stringify(formatted), {
        status: statusCode,
        headers: {
          'Content-Type': 'application/json',
          ...corsHeaders,
        },
      });
    }
  };
}

