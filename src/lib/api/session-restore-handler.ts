/** Authenticated restoration of a server-authoritative conversation transcript. */
import { z } from 'zod';
import type { ApiResponseSuccess, SessionRestoreResponse } from '../../types/api.ts';
import type { AgencySettings } from '../../types/database.ts';
import type { IOriginValidator } from '../../types/security.ts';
import type { IConversationStore } from '../../types/chat.ts';
import type { ITenantResolver, TenantContext } from '../../types/tenant.ts';
import { getSessionSigningConfig, type SessionSigningConfig } from '../env.ts';
import { readBoundedJson } from '../security/body-reader.ts';
import { buildCorsResponseHeaders, buildDisallowedCorsHeaders, parseCanonicalOrigin } from '../security/cors.ts';
import { PROACTIVE_GREETING_PROMPT } from '../constants/greeting.ts';
import { AppError } from '../security/errors.ts';
import { getClientIp } from '../security/ip.ts';
import { OriginValidator } from '../security/origin.ts';
import { renewSessionToken, shouldRenewSessionToken, verifySessionToken } from '../security/session.ts';
import { extractPublicAgencySettings } from '../validation/session.ts';
import { embedTokenSchema } from '../validation/api.ts';
import { DeferredTenantResolver } from '../../modules/tenant/tenant-resolver.interface.ts';
import { projectRestoredChatMessages } from '../../modules/chat/chat-response-history.ts';

const requestSchema = z.object({ embedToken: embedTokenSchema }).strict();
const MAX_RESTORED_MESSAGES = 1000;
const MAX_RESTORED_MESSAGE_LENGTH = 32_000;
const MAX_RESTORATION_RESPONSE_BYTES = 1_048_576;
const unavailable = { success: false, error: { code: 'SERVICE_UNAVAILABLE', message: 'The conversation could not be restored.' } } as const;

export interface SessionRestoreHandlerDependencies {
  tenantResolver?: ITenantResolver;
  conversationStore?: IConversationStore;
  signingConfig?: SessionSigningConfig;
  getAgencySettings?: (context: TenantContext) => Promise<AgencySettings> | AgencySettings;
  originValidator?: IOriginValidator;
  now?: () => number;
  nodeEnv?: string;
}

function fail(status: number, code: string, message: string, origin?: string): Response {
  return Response.json({ success: false, error: { code, message } }, {
    status,
    headers: {
      'Cache-Control': 'no-store',
      ...(origin ? buildCorsResponseHeaders(origin) : buildDisallowedCorsHeaders()),
    },
  });
}

/**
 * Creates POST /api/session/restore. The request accepts only the public embed
 * identifier and the signed token header; session/conversation identifiers and
 * history are always taken from verified server-side claims/storage.
 */
export function createSessionRestoreHandler(dependencies: SessionRestoreHandlerDependencies = {}) {
  const resolver = dependencies.tenantResolver ?? new DeferredTenantResolver();
  const originValidator = dependencies.originValidator ?? new OriginValidator();
  const now = dependencies.now ?? (() => Date.now());
  const nodeEnv = dependencies.nodeEnv ?? process.env.NODE_ENV;
  const getAgencySettings = dependencies.getAgencySettings;

  return async (request: Request): Promise<Response> => {
    let origin: string | undefined;
    try {
      const parsedOrigin = parseCanonicalOrigin(request.headers.get('origin'));
      if (!parsedOrigin.isValid || !parsedOrigin.canonicalOrigin) {
        return fail(400, 'BAD_REQUEST', 'A valid Origin header is required.');
      }
      origin = parsedOrigin.canonicalOrigin;

      const sessionToken = request.headers.get('x-session-token');
      if (!sessionToken || sessionToken.trim().length === 0 || sessionToken.length > 1024) {
        return fail(401, 'SESSION_INVALID', 'The session is invalid or expired.', origin);
      }

      let body: unknown;
      try {
        body = await readBoundedJson<unknown>(request, 4096);
      } catch (error) {
        if (error instanceof AppError) return fail(error.statusCode, error.code, error.message, origin);
        return fail(400, 'BAD_REQUEST', 'A valid session restoration request is required.', origin);
      }
      const parsedBody = requestSchema.safeParse(body);
      if (!parsedBody.success) return fail(400, 'BAD_REQUEST', 'A valid session restoration request is required.', origin);

      const ip = getClientIp({ headers: request.headers, nodeEnv });
      const tenant = await resolver.resolveTenant({ embedToken: parsedBody.data.embedToken, origin, clientIp: ip.ip });
      if (!tenant.success) {
        if (tenant.code === 'QUOTA_EXCEEDED') {
          if (!tenant.agencyId) return fail(401, 'SESSION_INVALID', 'The session is invalid or expired.', origin);
          if (tenant.verifiedDomains?.length) {
            const quotaOrigin = originValidator.validateOrigin(origin, tenant.verifiedDomains);
            if (!quotaOrigin.isAllowed) return fail(403, 'DOMAIN_UNAUTHORIZED', 'This origin is not authorized for this session.');
          }
          const quotaVerification = verifySessionToken(sessionToken.trim(), {
            expectedAid: tenant.agencyId,
            expectedOri: origin,
            now: now(),
          }, dependencies.signingConfig ?? getSessionSigningConfig());
          if (!quotaVerification.valid) return fail(401, 'SESSION_INVALID', 'The session is invalid or expired.', origin);
          return nodeEnv === 'production'
            ? fail(503, 'SERVICE_UNAVAILABLE', 'Conversation restoration is temporarily unavailable.', origin)
            : fail(429, 'QUOTA_EXCEEDED', 'The agency message quota has been reached.', origin);
        }
        const status = tenant.code === 'REGISTRY_UNAVAILABLE' ? 503
          : tenant.code === 'TOKEN_INVALID' ? 404
            : 403;
        return fail(status, tenant.code, 'The session could not be authorized.', tenant.code === 'DOMAIN_UNAUTHORIZED' ? undefined : origin);
      }

      const { context } = tenant;
      const allowedOrigin = originValidator.validateOrigin(origin, context.agency.verifiedDomains);
      if (!allowedOrigin.isAllowed || context.agency.status !== 'active') {
        return fail(403, 'DOMAIN_UNAUTHORIZED', 'This origin is not authorized for this session.');
      }

      const verification = verifySessionToken(sessionToken.trim(), {
        expectedAid: context.agency.id,
        expectedOri: origin,
        now: now(),
      }, dependencies.signingConfig ?? getSessionSigningConfig());
      if (!verification.valid) return fail(401, 'SESSION_INVALID', 'The session is invalid or expired.', origin);
      if (!dependencies.conversationStore) return fail(503, 'SERVICE_UNAVAILABLE', 'Conversation restoration is not configured.', origin);
      if (!getAgencySettings) return fail(503, 'SERVICE_UNAVAILABLE', unavailable.error.message, origin);

      const [agencySettings, history] = await Promise.all([
        getAgencySettings(context),
        dependencies.conversationStore.getHistory(verification.payload.aid, verification.payload.cid),
      ]);
      if (history.length > MAX_RESTORED_MESSAGES) throw new Error('history_limit');
      const messages = projectRestoredChatMessages(history, context.agency.id)
        .filter((message) => !(message.role === 'user' && message.content === PROACTIVE_GREETING_PROMPT));
      if (messages.some((message) => typeof message.content !== 'string' || message.content.length > MAX_RESTORED_MESSAGE_LENGTH)) {
        throw new Error('history_protocol');
      }

      const response: ApiResponseSuccess<SessionRestoreResponse> = {
        success: true,
        data: {
          sessionId: verification.payload.sid,
          conversationId: verification.payload.cid,
          agency: extractPublicAgencySettings(agencySettings),
          messages,
        },
      };
      const serialized = JSON.stringify(response);
      if (new TextEncoder().encode(serialized).byteLength > MAX_RESTORATION_RESPONSE_BYTES) {
        throw new Error('history_limit');
      }
      const headers = new Headers({ 'Cache-Control': 'no-store', ...buildCorsResponseHeaders(origin) });
      if (shouldRenewSessionToken(verification.payload, now())) {
        headers.set('X-Session-Token', renewSessionToken(verification.payload, dependencies.signingConfig ?? getSessionSigningConfig(), now()));
      }
      headers.set('Content-Type', 'application/json');
      return new Response(serialized, { status: 200, headers });
    } catch {
      // Do not expose token verification details, settings, or database errors.
      return fail(503, unavailable.error.code, unavailable.error.message, origin);
    }
  };
}
