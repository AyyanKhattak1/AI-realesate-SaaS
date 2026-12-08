/**
 * UqabAI Real Estate AI Assistant - Production Chat API Route Handler
 *
 * Implements the production HTTP handler for POST /api/chat.
 * Connects the production composition root to incoming visitor chat requests.
 *
 * Pipeline:
 * 1. Trusted Client IP extraction (getClientIp).
 * 2. Canonical Origin parsing and validation (parseCanonicalOrigin).
 * 3. Mandatory header enforcement (X-Session-Token, Idempotency-Key as UUIDv4).
 * 4. Bounded JSON reading (64 KB cap via readBoundedJson).
 * 5. Request body schema validation (chatApiBodySchema: embedToken, message, selectedViewingSlotId).
 * 6. Server-side tenant resolution via RegistryTenantResolver.
 * 7. Verified domain authorization (OriginValidator against context.agency.verifiedDomains).
 * 8. Cryptographic HMAC session token verification (verifySessionToken against context.agency.id).
 * 9. Distributed rate limiting (IP, Tenant RPM, Session RPM via IDistributedRateLimiter).
 * 10. Monthly message quota reservation (reserveMessage with fingerprint and idempotency key).
 * 11. Request-scoped production service composition (createProductionRequestServices).
 * 12. ChatService turn execution (processChat with server-authoritative sessionId/conversationId).
 * 13. Rolling session token renewal check.
 * 14. Response serialization with CORS headers and renewed session token if applicable.
 */
import 'server-only';

import type { ApiResponseSuccess, ChatRequest, ChatResponse } from '../../types/api.ts';
import type { IOriginValidator } from '../../types/security.ts';
import type { TenantContext } from '../../types/tenant.ts';
import { getServerEnv, getSessionSigningConfig, type SessionSigningConfig } from '../env.ts';
import { readBoundedJson } from '../security/body-reader.ts';
import {
  buildCorsResponseHeaders,
  buildDisallowedCorsHeaders,
  getRequestOriginContext,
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
import { computeRequestFingerprint, isValidIdempotencyKey } from '../../modules/chat/idempotency.ts';
import { SupabaseTenantConversationStore } from '../../modules/tenant/supabase-tenant-conversation-store.ts';
import {
  createProductionRequestServices,
  getProductionInfrastructure,
  type ProductionInfrastructure,
  type ProductionRequestServices,
} from '../runtime/production-runtime.ts';

export interface ProductionChatHandlerDependencies {
  infrastructure?: ProductionInfrastructure;
  originValidator?: IOriginValidator;
  signingConfig?: SessionSigningConfig;
  now?: () => number;
  nodeEnv?: string;
  hostedWidgetOrigin?: string;
  requestServicesFactory?: (
    context: TenantContext,
    infra: ProductionInfrastructure
  ) => Promise<ProductionRequestServices>;
}

/**
 * Creates an injectable production handler for POST /api/chat.
 */
export function createProductionChatHandler(
  deps?: ProductionChatHandlerDependencies
): (request: Request) => Promise<Response> {
  const originValidator = deps?.originValidator ?? new OriginValidator();
  const now = deps?.now ?? (() => Date.now());
  const nodeEnv = deps?.nodeEnv ?? process.env.NODE_ENV;
  const requestServicesFactory = deps?.requestServicesFactory ?? createProductionRequestServices;

  return async function productionChatHandler(request: Request): Promise<Response> {
    let canonicalOrigin: string | null = null;
    let responseOrigin: string | null = null;
    let isDomainUnauthorized = false;

    try {
      // 1. Client IP extraction
      const ipResult = getClientIp({
        headers: request.headers,
        nodeEnv,
      });

      // 2. Mandatory header enforcement
      const sessionToken = request.headers.get('x-session-token');
      if (!sessionToken || sessionToken.trim() === '') {
        throw AppError.unauthorized('Missing required X-Session-Token header');
      }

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

      // 4. Bounded JSON reading (64 KB cap)
      const rawBody = await readBoundedJson<unknown>(request, 65536);

      // 5. Request body schema validation
      const bodyValidation = chatApiBodySchema.safeParse(rawBody);
      if (!bodyValidation.success) {
        const firstIssue = bodyValidation.error.issues[0];
        throw AppError.badRequest(
          `Invalid request body: ${firstIssue?.path.join('.') || 'body'} - ${firstIssue?.message || 'validation failed'}`
        );
      }
      const { embedToken, message, selectedViewingSlotId } = bodyValidation.data;

      let activeSigningConfig: SessionSigningConfig;
      try {
        activeSigningConfig = deps?.signingConfig ?? getSessionSigningConfig();
      } catch {
        throw new AppError('SERVICE_UNAVAILABLE', 'Session service configuration is unavailable.', 503);
      }
      const hostedWidgetOrigin = deps?.hostedWidgetOrigin ?? (request.headers.has('x-widget-origin') ? new URL(getServerEnv().APP_URL).origin : undefined);
      const originContext = getRequestOriginContext(request.headers, embedToken, activeSigningConfig, now(), hostedWidgetOrigin);
      if (!originContext) throw AppError.badRequest('Invalid or missing widget origin.');
      canonicalOrigin = originContext.tenantOrigin;
      responseOrigin = originContext.responseOrigin;

      // 6. Obtain Production Infrastructure (lazily, fail-closed with 503 if unconfigured)
      let infra: ProductionInfrastructure;
      try {
        infra = deps?.infrastructure ?? getProductionInfrastructure();
      } catch {
        throw new AppError(
          'SERVICE_UNAVAILABLE',
          'Production chat infrastructure is temporarily unavailable.',
          503
        );
      }

      // 7. Server-side tenant resolution
      const tenantResult = await infra.tenantResolver.resolveTenant({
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

      // 8. Agency verified-domain authorization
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

      // 9. Cryptographic HMAC Session Token Verification (Strictly BEFORE quota and processing)
      const currentNow = now();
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

      // 10. Distributed Rate Limiting
      // a) Client IP rate limit
      const ipLimit = await infra.rateLimiter.checkIp(ipResult.ip, 'chat', {
        limit: 60,
        windowSeconds: 60,
      });
      if (ipLimit.outcome === 'limited') {
        throw AppError.rateLimited('Rate limit exceeded. Please try again later.');
      }
      if (ipLimit.outcome === 'unavailable') {
        throw new AppError('SERVICE_UNAVAILABLE', 'Rate limiting service unavailable.', 503);
      }

      // b) Tenant RPM rate limit
      const tenantLimit = await infra.rateLimiter.checkTenant(context, 'chat', {
        limit: context.agency.rateLimitRpm,
        windowSeconds: 60,
      });
      if (tenantLimit.outcome === 'limited') {
        throw AppError.rateLimited('Agency rate limit exceeded. Please try again later.');
      }
      if (tenantLimit.outcome === 'unavailable') {
        throw new AppError('SERVICE_UNAVAILABLE', 'Rate limiting service unavailable.', 503);
      }

      // c) Session rate limit
      const sessionLimit = await infra.rateLimiter.checkSession(context, sessionPayload.sid, 'chat', {
        limit: 20,
        windowSeconds: 60,
      });
      if (sessionLimit.outcome === 'limited') {
        throw AppError.rateLimited('Session rate limit exceeded. Please try again later.');
      }
      if (sessionLimit.outcome === 'unavailable') {
        throw new AppError('SERVICE_UNAVAILABLE', 'Rate limiting service unavailable.', 503);
      }

      // Repair valid sessions created before conversation persistence was wired
      // into session initialization. This runs before quota reservation or turn
      // reservation, and uses the same server-verified session identities.
      try {
        const tenantClient = await infra.connectionFactory.getDatabaseClient(context);
        await new SupabaseTenantConversationStore(tenantClient).ensureConversation(
          context.agency.id,
          sessionPayload.sid,
          sessionPayload.cid,
        );
      } catch {
        throw new AppError('SERVICE_UNAVAILABLE', 'Conversation storage is temporarily unavailable.', 503);
      }

      // 11. Monthly Message Quota Reservation (with idempotency and fingerprinting)
      const requestFingerprint = computeRequestFingerprint(
        selectedViewingSlotId ? `${message}:${selectedViewingSlotId}` : message
      );

      const quotaReservation = await infra.quotaRepository.reserveMessage(
        context,
        idempotencyKey,
        requestFingerprint
      );

      if (
        quotaReservation.outcome === 'exhausted' ||
        (quotaReservation.outcome === 'replayed' && quotaReservation.reservationOutcome === 'exhausted')
      ) {
        throw new AppError('QUOTA_EXCEEDED', 'Monthly message quota exceeded for this agency.', 429);
      }
      if (quotaReservation.outcome === 'conflict') {
        throw AppError.conflict('Idempotency key reuse with different message');
      }
      if (quotaReservation.outcome === 'inactive_agency') {
        throw AppError.forbidden('Agency is suspended or inactive');
      }
      if (quotaReservation.outcome === 'invalid_request') {
        throw AppError.badRequest('Invalid quota reservation request');
      }
      if (quotaReservation.outcome === 'registry_failure') {
        throw new AppError('SERVICE_UNAVAILABLE', 'Quota reservation service is unavailable.', 503);
      }

      // 12. Compose Request-Scoped Production Services
      const requestServices = await requestServicesFactory(context, infra);

      // 13. Execute ChatService
      const chatRequest: ChatRequest = {
        embedToken,
        sessionId: sessionPayload.sid,
        message,
        selectedViewingSlotId,
      };

      const chatResponse = await requestServices.chatService.processChat(
        context,
        chatRequest,
        {
          conversationId: sessionPayload.cid,
          idempotencyKey,
          signal: request.signal,
        }
      );
      const validatedChatResponse = apiChatResponseSchema.safeParse(chatResponse);
      const safeChatResponse = validatedChatResponse.success ? validatedChatResponse.data : safeApiChatResponse(chatRequest.sessionId);

      // 14. Rolling Session Token Renewal Check
      let renewedSessionToken: string | null = null;
      if (shouldRenewSessionToken(sessionPayload, currentNow)) {
        try {
          renewedSessionToken = renewSessionToken(
            sessionPayload,
            activeSigningConfig,
            currentNow
          );
        } catch {
          // Token renewal failure at max lifetime falls back to current token
        }
      }

      // 15. Return HTTP 200 Success Response
      const responseBody: ApiResponseSuccess<ChatResponse> = {
        success: true,
        data: safeChatResponse,
      };

      const responseHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        ...buildCorsResponseHeaders(responseOrigin),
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
        responseOrigin && !isDomainUnauthorized
          ? buildCorsResponseHeaders(responseOrigin)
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
