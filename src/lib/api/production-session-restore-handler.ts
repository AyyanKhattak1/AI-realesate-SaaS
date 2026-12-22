/**
 * UqabAI Real Estate AI Assistant - Production Session Restore Route Handler
 *
 * Implements authenticated restoration of a server-authoritative conversation transcript
 * from the tenant's dedicated PostgreSQL database.
 */
import 'server-only';

import { z } from 'zod';
import type { ApiResponseSuccess, SessionRestoreResponse } from '../../types/api.ts';
import type { IOriginValidator } from '../../types/security.ts';
import { getServerEnv, getSessionSigningConfig, type SessionSigningConfig } from '../env.ts';
import { readBoundedJson } from '../security/body-reader.ts';
import {
  buildCorsResponseHeaders,
  buildDisallowedCorsHeaders,
  getRequestOriginContext,
} from '../security/cors.ts';
import { AppError, formatErrorResponse } from '../security/errors.ts';
import { PROACTIVE_GREETING_PROMPT } from '../constants/greeting.ts';
import { getClientIp } from '../security/ip.ts';
import { OriginValidator } from '../security/origin.ts';
import {
  renewSessionToken,
  shouldRenewSessionToken,
} from '../security/session.ts';
import { extractPublicAgencySettings } from '../validation/session.ts';
import { embedTokenSchema } from '../validation/api.ts';
import { SupabaseTenantAgencySettingsRepository } from '../../modules/tenant/agency-settings-repository.ts';
import {
  SupabaseTenantConversationStore,
} from '../../modules/tenant/supabase-tenant-conversation-store.ts';
import {
  SupabaseTenantSessionRepository,
  TenantSessionService,
} from '../../modules/tenant/tenant-session-service.ts';
import { projectRestoredChatMessages } from '../../modules/chat/chat-response-history.ts';
import {
  getProductionInfrastructure,
  type ProductionInfrastructure,
} from '../runtime/production-runtime.ts';

const requestSchema = z.object({ embedToken: embedTokenSchema }).strict();

export interface ProductionSessionRestoreHandlerDependencies {
  infrastructure?: ProductionInfrastructure;
  signingConfig?: SessionSigningConfig;
  originValidator?: IOriginValidator;
  now?: () => number;
  nodeEnv?: string;
  hostedWidgetOrigin?: string;
}

export function createProductionSessionRestoreHandler(
  deps?: ProductionSessionRestoreHandlerDependencies
): (request: Request) => Promise<Response> {
  const originValidator = deps?.originValidator ?? new OriginValidator();
  const now = deps?.now ?? (() => Date.now());
  const nodeEnv = deps?.nodeEnv ?? process.env.NODE_ENV;

  return async function productionSessionRestoreHandler(request: Request): Promise<Response> {
    let canonicalOrigin: string | null = null;
    let responseOrigin: string | null = null;
    let isDomainUnauthorized = false;

    try {
      // 1. IP extraction
      const ipResult = getClientIp({ headers: request.headers, nodeEnv });

      // 2. Inspect X-Session-Token
      const sessionToken = request.headers.get('x-session-token');
      if (!sessionToken || sessionToken.trim() === '') {
        throw AppError.unauthorized('Missing required X-Session-Token header');
      }

      // 4. Read bounded JSON body
      const rawBody = await readBoundedJson<unknown>(request, 4096);
      const parsedBody = requestSchema.safeParse(rawBody);
      if (!parsedBody.success) {
        throw AppError.badRequest('A valid session restoration request is required.');
      }
      const { embedToken } = parsedBody.data;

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

      // 5. Obtain Production Infrastructure
      let infra: ProductionInfrastructure;
      try {
        infra = deps?.infrastructure ?? getProductionInfrastructure();
      } catch {
        throw new AppError('SERVICE_UNAVAILABLE', 'Production session infrastructure is temporarily unavailable.', 503);
      }

      // 6. Resolve only the agency configured for this deployment.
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

      // 7. Validate canonical Origin against agency's verified domains
      const originCheck = originValidator.validateOrigin(canonicalOrigin, context.agency.verifiedDomains);
      if (!originCheck.isAllowed) {
        isDomainUnauthorized = true;
        throw AppError.domainUnauthorized(originCheck.reason || 'Origin domain not authorized for this agency');
      }

      // 8. Cryptographic HMAC Session Token Verification
      const currentNow = now();
      const sessionRepository = new SupabaseTenantSessionRepository();
      const sessionService = new TenantSessionService({
        connectionFactory: infra.connectionFactory,
        repository: sessionRepository,
        rateLimiter: infra.rateLimiter,
        signingConfig: activeSigningConfig,
        now,
      });

      const validation = await sessionService.validate(
        context,
        canonicalOrigin,
        sessionToken,
        'session_restore'
      );

      if (validation.outcome !== 'valid') {
        if (validation.outcome === 'rate_limited') {
          throw AppError.rateLimited('Session rate limit exceeded. Please try again later.');
        }
        if (validation.outcome === 'origin_unauthorized') {
          isDomainUnauthorized = true;
          throw AppError.domainUnauthorized();
        }
        throw AppError.unauthorized('The session is invalid or expired.');
      }

      const sessionPayload = validation.payload;

      // 9. Validate tenant settings before restoring a transcript or renewing a token.
      const client = await infra.connectionFactory.getDatabaseClient(context);
      let publicSettings: ReturnType<typeof extractPublicAgencySettings>;
      try {
        const settings = await new SupabaseTenantAgencySettingsRepository(client).getSettings(context);
        publicSettings = extractPublicAgencySettings(settings);
      } catch {
        throw new AppError('SERVICE_UNAVAILABLE', 'Conversation restoration is temporarily unavailable.', 503);
      }

      // 10. Query tenant conversation history using the same scoped database client.
      const conversationStore = new SupabaseTenantConversationStore(client);
      try {
        await conversationStore.ensureConversation(context.agency.id, sessionPayload.sid, sessionPayload.cid);
      } catch {
        throw new AppError('SERVICE_UNAVAILABLE', 'Conversation storage is temporarily unavailable.', 503);
      }
      const history = await conversationStore.getHistory(context.agency.id, sessionPayload.cid);

      const restoredMessages = projectRestoredChatMessages(history, context.agency.id)
        .filter((msg) => !(msg.role === 'user' && msg.content === PROACTIVE_GREETING_PROMPT));

      // 11. Rolling Session Token Renewal Check
      let renewedSessionToken: string | null = null;
      if (shouldRenewSessionToken(sessionPayload, currentNow)) {
        try {
          renewedSessionToken = renewSessionToken(sessionPayload, activeSigningConfig, currentNow);
        } catch {
          // Fall back to current token
        }
      }

      // 12. Return HTTP 200 Success Response
      const responseBody: ApiResponseSuccess<SessionRestoreResponse> = {
        success: true,
        data: {
          sessionId: sessionPayload.sid,
          conversationId: sessionPayload.cid,
          agency: publicSettings,
          messages: restoredMessages,
        },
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
