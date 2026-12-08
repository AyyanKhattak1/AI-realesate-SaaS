/**
 * UqabAI Real Estate AI Assistant - Chat API Route Handler
 *
 * Implements the handler factory for POST /api/chat.
 * Responsible for:
 * 1. Client IP extraction
 * 2. Canonical Origin parsing and validation
 * 3. Mandatory header enforcement (X-Session-Token, Idempotency-Key / X-Idempotency-Key)
 * 4. Bounded JSON reading (64 KB cap)
 * 5. Request body schema validation (chatApiBodySchema - untrusted fields stripped)
 * 6. Injected IP rate limiting (Test/Dev only)
 * 7. Tenant resolution (fails closed in production via DeferredTenantResolver with HTTP 503)
 * 8. Agency verified-domain authorization
 * 9. Cryptographic HMAC session token verification (BEFORE quota check)
 * 10. Development/Test quota snapshot pre-check (revealed only to verified sessions)
 * 11. Injected session rate limiting (Test/Dev only)
 * 12. Rolling token renewal check (after 15 minutes, up to 12h max session lifetime)
 * 13. ChatService orchestration with turn mutex, server-authoritative history, and AI execution
 * 14. Uniform API response envelope & CORS headers
 *
 * SECURITY INVARIANTS:
 * - Production must use DeferredTenantResolver and fail closed with 503.
 * - Never use in-memory stores, rate limiters, or mock AI in production.
 * - Verify the HMAC session token before revealing quota-exhausted status.
 * - Never trust conversation history or session identity supplied by the client.
 * - Support Idempotency-Key and X-Idempotency-Key; reject conflicting values and require UUIDv4.
 * - Enforce the 64 KB body limit using the bounded reader.
 * - Require and validate tenant origin. CORS is not authentication.
 */

import type { ApiResponseSuccess, ChatRequest, ChatResponse } from '../../types/api.ts';
import type { IOriginValidator, IRateLimiter } from '../../types/security.ts';
import type { IChatService } from '../../types/services.ts';
import type { ITenantResolver } from '../../types/tenant.ts';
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
import {
  renewSessionToken,
  shouldRenewSessionToken,
  verifySessionToken,
} from '../security/session.ts';
import { chatApiBodySchema } from '../validation/session.ts';
import { apiChatResponseSchema, safeApiChatResponse } from '../validation/chat-response.ts';
import { DeferredTenantResolver } from '../../modules/tenant/tenant-resolver.interface.ts';
import { isValidIdempotencyKey } from '../../modules/chat/idempotency.ts';

export interface ChatHandlerDependencies {
  tenantResolver?: ITenantResolver;
  rateLimiter?: IRateLimiter;
  chatService?: IChatService;
  signingConfig?: SessionSigningConfig;
  originValidator?: IOriginValidator;
  now?: () => number;
  nodeEnv?: string;
}

/**
 * Creates an injectable handler for POST /api/chat.
 */
export function createChatHandler(
  deps?: ChatHandlerDependencies
): (request: Request) => Promise<Response> {
  const tenantResolver = deps?.tenantResolver ?? new DeferredTenantResolver();
  const rateLimiter = deps?.rateLimiter;
  const chatService = deps?.chatService;
  const originValidator = deps?.originValidator ?? new OriginValidator();
  const now = deps?.now ?? (() => Date.now());
  const nodeEnv = deps?.nodeEnv ?? process.env.NODE_ENV;
  const isProduction = nodeEnv === 'production';

  return async function chatHandler(request: Request): Promise<Response> {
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

      // 3. Inspect Mandatory Headers
      // a) X-Session-Token (header-only, never trusted from body)
      const sessionToken = request.headers.get('x-session-token');
      if (!sessionToken || sessionToken.trim() === '') {
        throw AppError.unauthorized('Missing required X-Session-Token header');
      }

      // b) Idempotency-Key / X-Idempotency-Key inspection
      const idempKey = request.headers.get('idempotency-key');
      const xIdempKey = request.headers.get('x-idempotency-key');

      if (idempKey && xIdempKey && idempKey.trim() !== xIdempKey.trim()) {
        throw AppError.badRequest(
          'Conflicting Idempotency-Key and X-Idempotency-Key headers provided'
        );
      }

      const rawIdempotencyKey = (idempKey || xIdempKey || '').trim();
      if (!rawIdempotencyKey) {
        throw AppError.badRequest(
          'Missing required Idempotency-Key or X-Idempotency-Key header'
        );
      }

      if (!isValidIdempotencyKey(rawIdempotencyKey)) {
        throw AppError.badRequest(
          'Idempotency-Key must be a valid UUIDv4 string'
        );
      }
      const idempotencyKey = rawIdempotencyKey;

      // 4. Read bounded request body (64 KB cap)
      const rawBody = await readBoundedJson<unknown>(request, 65536);

      // 5. Validate body schema (accepts strictly embedToken and message)
      const bodyValidation = chatApiBodySchema.safeParse(rawBody);
      if (!bodyValidation.success) {
        const firstIssue = bodyValidation.error.issues[0];
        throw AppError.badRequest(
          `Invalid request body: ${firstIssue?.path.join('.') || 'body'} - ${firstIssue?.message || 'validation failed'}`
        );
      }
      const { embedToken, message, selectedViewingSlotId } = bodyValidation.data;

      // 6. Injected Early IP Rate Limiter Check (Test/Dev only)
      if (rateLimiter) {
        const ipRateResult = await rateLimiter.checkLimit({
          key: `ip:chat:${ipResult.ip}`,
          limit: 60,
          windowSeconds: 60,
        });
        if (!ipRateResult.allowed) {
          throw AppError.rateLimited('Rate limit exceeded. Please try again later.');
        }
      }

      // 7. Resolve Tenant via ITenantResolver
      const tenantResult = await tenantResolver.resolveTenant({
        embedToken,
        origin: canonicalOrigin,
        clientIp: ipResult.ip,
      });

      if (!tenantResult.success) {
        if (tenantResult.code === 'QUOTA_EXCEEDED') {
          // CRITICAL SECURITY INVARIANT:
          // A resolver reporting quota exhaustion must NEVER bypass session verification
          // or disclose quota to another agency's session.
          // Agency identity must come authoritatively from the resolver (tenantResult.agencyId),
          // NEVER extracted from the untrusted session token itself.
          const trustedAgencyId = tenantResult.agencyId;
          if (!trustedAgencyId) {
            throw AppError.unauthorized('Invalid session token: unable to bind to agency identity');
          }

          // If resolver provided verifiedDomains, check canonical origin first
          if (tenantResult.verifiedDomains && tenantResult.verifiedDomains.length > 0) {
            const originCheck = originValidator.validateOrigin(
              canonicalOrigin,
              tenantResult.verifiedDomains
            );
            if (!originCheck.isAllowed) {
              isDomainUnauthorized = true;
              throw AppError.domainUnauthorized(
                originCheck.reason || 'Origin domain not authorized for this agency'
              );
            }
          }

          // Verify session token strictly against the TRUSTED agency ID from the resolver
          const currentNow = now();
          const activeSigningConfig = deps?.signingConfig ?? getSessionSigningConfig();

          const verification = verifySessionToken(
            sessionToken,
            {
              expectedAid: trustedAgencyId,
              expectedOri: canonicalOrigin,
              now: currentNow,
            },
            activeSigningConfig
          );

          if (!verification.valid) {
            throw AppError.unauthorized(
              `Invalid session token: ${verification.reason}`
            );
          }

          // Both agency identity and session token authenticity are established.
          // Enforce quota strictly in test/development:
          if (!isProduction) {
            throw new AppError('QUOTA_EXCEEDED', tenantResult.message, 429);
          }

          // Production quota enforcement is unavailable until persistent atomic reservation exists.
          throw new AppError(
            'SERVICE_UNAVAILABLE',
            'Authoritative quota enforcement is unavailable in production.',
            503
          );
        }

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
          default:
            throw AppError.badRequest(tenantResult.message);
        }
      }

      const { context } = tenantResult;

      // 8. Validate canonical Origin against agency's verified domains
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

      // 9. Cryptographic HMAC Session Token Verification
      // CRITICAL SECURITY INVARIANT: Must be performed BEFORE revealing quota-exhausted status!
      const currentNow = now();
      const activeSigningConfig = deps?.signingConfig ?? getSessionSigningConfig();

      const verification = verifySessionToken(
        sessionToken,
        {
          expectedAid: context.agency.id,
          expectedOri: canonicalOrigin,
          now: currentNow,
        },
        activeSigningConfig
      );

      if (!verification.valid) {
        throw AppError.unauthorized(
          `Invalid session token: ${verification.reason}`
        );
      }
      const sessionPayload = verification.payload;

      // 10. Development/Test Quota Snapshot Pre-Check
      // Revealed strictly to verified sessions to prevent unauthorized quota probing.
      // RESTRICTED TO TEST/DEVELOPMENT: Must not execute in production.
      // Authoritative production quota enforcement requires persistent atomic reservation.
      if (
        !isProduction &&
        context.agency.monthlyMessageQuota > 0 &&
        context.agency.currentMonthMessageCount >= context.agency.monthlyMessageQuota
      ) {
        throw new AppError(
          'QUOTA_EXCEEDED',
          'Monthly message quota exceeded for this agency.',
          429
        );
      }

      // 11. Injected Session Rate Limiter Check (Test/Dev only)
      if (rateLimiter) {
        const sessionRateResult = await rateLimiter.checkLimit({
          key: `session:${sessionPayload.sid}`,
          limit: 20,
          windowSeconds: 60,
        });
        if (!sessionRateResult.allowed) {
          throw AppError.rateLimited('Rate limit exceeded for this session. Please try again later.');
        }
      }

      // 12. Rolling Token Renewal Check
      // If token age >= 15m and total session age < 12h - 1m, issue renewed token
      let renewedSessionToken: string | null = null;
      if (shouldRenewSessionToken(sessionPayload, currentNow)) {
        try {
          renewedSessionToken = renewSessionToken(
            sessionPayload,
            activeSigningConfig,
            currentNow
          );
        } catch {
          // If renewal reaches absolute session ceiling, continue with the current valid token
        }
      }

      // 13. Execute ChatService
      if (!chatService) {
        throw new AppError(
          'SERVICE_UNAVAILABLE',
          'Chat service is not configured.',
          503
        );
      }

      // Server-authoritative request: sessionId strictly from verified HMAC token,
      // client-supplied history completely omitted.
      const chatRequest: ChatRequest = {
        embedToken,
        sessionId: sessionPayload.sid,
        message,
        selectedViewingSlotId,
      };

      const chatResponse = await chatService.processChat(context, chatRequest, {
        conversationId: sessionPayload.cid,
        idempotencyKey,
        signal: request.signal,
      });
      const validatedChatResponse = apiChatResponseSchema.safeParse(chatResponse);
      const safeChatResponse = validatedChatResponse.success ? validatedChatResponse.data : safeApiChatResponse(chatRequest.sessionId);

      // 14. Return HTTP 200 Success Response
      const responseBody: ApiResponseSuccess<ChatResponse> = {
        success: true,
        data: safeChatResponse,
      };

      const responseHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        ...buildCorsResponseHeaders(canonicalOrigin),
      };

      if (renewedSessionToken) {
        responseHeaders['X-Session-Token'] = renewedSessionToken;
        responseHeaders['Access-Control-Expose-Headers'] = 'X-Session-Token';
      }

      return new Response(JSON.stringify(responseBody), {
        status: 200,
        headers: responseHeaders,
      });
    } catch (error: unknown) {
      const formatted = formatErrorResponse(error);
      const statusCode = error instanceof AppError ? error.statusCode : 500;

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

