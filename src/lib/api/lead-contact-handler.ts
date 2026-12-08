import type { ApiResponseSuccess } from '../../types/api.ts';
import type { ILeadService } from '../../types/services.ts';
import type { IIdempotencyManager } from '../../types/chat.ts';
import type { IOriginValidator, IRateLimiter } from '../../types/security.ts';
import type { ITenantResolver, TenantContext } from '../../types/tenant.ts';
import type { LeadContactCaptureResponse } from '../../types/leads.ts';
import { getSessionSigningConfig, type SessionSigningConfig } from '../env.ts';
import { readBoundedJson } from '../security/body-reader.ts';
import { buildCorsResponseHeaders, buildDisallowedCorsHeaders, parseCanonicalOrigin } from '../security/cors.ts';
import { AppError, formatErrorResponse } from '../security/errors.ts';
import { getClientIp } from '../security/ip.ts';
import { OriginValidator } from '../security/origin.ts';
import { renewSessionToken, shouldRenewSessionToken, verifySessionToken } from '../security/session.ts';
import type { SessionTokenPayload } from '../security/session.ts';
import { leadContactCaptureRequestSchema } from '../validation/api.ts';
import { DeferredTenantResolver } from '../../modules/tenant/tenant-resolver.interface.ts';
import { computeRequestFingerprint, isValidIdempotencyKey } from '../../modules/chat/idempotency.ts';
import {
  CONTACT_CONSENT_NOTICE_VERSION,
  CONTACT_CONSENT_PURPOSE,
} from '../consent.ts';

export interface LeadContactHandlerDependencies {
  tenantResolver?: ITenantResolver;
  leadService?: ILeadService;
  idempotencyManager?: IIdempotencyManager<LeadContactCaptureResponse>;
  rateLimiter?: IRateLimiter;
  originValidator?: IOriginValidator;
  signingConfig?: SessionSigningConfig;
  now?: () => number;
  nodeEnv?: string;
}

/** Explicit-consent contact capture. The response never contains visitor PII. */
export function createLeadContactHandler(dependencies: LeadContactHandlerDependencies = {}) {
  const resolver = dependencies.tenantResolver ?? new DeferredTenantResolver();
  const originValidator = dependencies.originValidator ?? new OriginValidator();
  const now = dependencies.now ?? (() => Date.now());
  const nodeEnv = dependencies.nodeEnv ?? process.env.NODE_ENV;

  return async (request: Request): Promise<Response> => {
    let canonicalOrigin: string | null = null;
    try {
      const originResult = parseCanonicalOrigin(request.headers.get('origin'));
      if (!originResult.isValid || !originResult.canonicalOrigin) {
        throw AppError.domainUnauthorized('Request origin is missing or unauthorized.');
      }
      canonicalOrigin = originResult.canonicalOrigin;

      const sessionToken = request.headers.get('x-session-token');
      const regularKey = request.headers.get('idempotency-key');
      const alternateKey = request.headers.get('x-idempotency-key');
      if (regularKey && alternateKey && regularKey.trim() !== alternateKey.trim()) {
        throw AppError.badRequest('Conflicting idempotency headers were provided.');
      }
      const rawKey = regularKey ?? alternateKey;
      if (!sessionToken) throw AppError.unauthorized('Missing required X-Session-Token header');
      if (!rawKey || !isValidIdempotencyKey(rawKey.trim())) {
        throw AppError.badRequest('A valid UUIDv4 Idempotency-Key is required.');
      }
      const idempotencyKey = rawKey.trim();

      const body = await readBoundedJson<unknown>(request, 16384);
      const parsed = leadContactCaptureRequestSchema.safeParse(body);
      if (!parsed.success) {
        throw AppError.badRequest('Contact details are invalid or consent was not provided.');
      }
      const {
        embedToken,
        consentToContact,
        noticeVersion,
        ...contact
      } = parsed.data;
      if (noticeVersion !== CONTACT_CONSENT_NOTICE_VERSION) {
        throw AppError.badRequest('The consent notice version is missing or invalid.');
      }

      const ip = getClientIp({ headers: request.headers, nodeEnv });
      if (dependencies.rateLimiter) {
        const limit = await dependencies.rateLimiter.checkLimit({ key: `ip:lead:${ip.ip}`, limit: 20, windowSeconds: 60 });
        if (!limit.allowed) throw AppError.rateLimited();
      }

      const resolved = await resolver.resolveTenant({ embedToken, origin: canonicalOrigin, clientIp: ip.ip });
      if (!resolved.success) {
        if (resolved.code === 'DOMAIN_UNAUTHORIZED') throw AppError.domainUnauthorized();
        if (resolved.code === 'TOKEN_INVALID') throw AppError.tenantNotFound();
        throw new AppError('SERVICE_UNAVAILABLE', 'Contact capture is temporarily unavailable.', 503);
      }
      const context: TenantContext = resolved.context;
      if (context.agency.status !== 'active' || !originValidator.validateOrigin(canonicalOrigin, context.agency.verifiedDomains).isAllowed) {
        throw AppError.domainUnauthorized();
      }

      const signingConfig = dependencies.signingConfig ?? getSessionSigningConfig();
      const verification = verifySessionToken(sessionToken, {
        expectedAid: context.agency.id,
        expectedOri: canonicalOrigin,
        now: now(),
      }, signingConfig);
      if (!verification.valid) throw AppError.unauthorized('Invalid session token.');

      if (!dependencies.leadService || !dependencies.idempotencyManager) {
        throw new AppError('SERVICE_UNAVAILABLE', 'Contact capture is temporarily unavailable.', 503);
      }

      const fingerprint = computeRequestFingerprint(JSON.stringify({
        phone: contact.phone,
        fullName: contact.fullName ?? null,
        email: contact.email ?? null,
        preferredContactChannel: contact.preferredContactChannel ?? 'any',
        consentToContact,
        purpose: CONTACT_CONSENT_PURPOSE,
        noticeVersion,
      }));
      const { idempotencyManager } = dependencies;
      const check = await idempotencyManager.check(context.agency.id, verification.payload.cid, idempotencyKey, fingerprint);
      if (check.state === 'mismatch') {
        throw AppError.conflict('Idempotency key reuse with a different contact request is prohibited.');
      }
      const reserved = check.state === 'new'
        ? await idempotencyManager.reserve(context.agency.id, verification.payload.cid, idempotencyKey, fingerprint)
        : false;

      try {
        await dependencies.leadService.captureLead(context, {
          embedToken: context.agency.id,
          sessionId: verification.payload.sid,
          conversationId: verification.payload.cid,
          idempotencyKey,
          contactConsent: {
            action: 'granted',
            purpose: CONTACT_CONSENT_PURPOSE,
            noticeVersion,
            capturedBy: 'visitor',
          },
          phone: contact.phone,
          fullName: contact.fullName,
          email: contact.email,
          preferredContactChannel: contact.preferredContactChannel,
        });
      } catch {
        if (reserved) {
          await idempotencyManager.markRecoveryRequired(
            context.agency.id,
            verification.payload.cid,
            idempotencyKey,
            fingerprint,
            'Contact capture outcome requires safe recovery.'
          );
        }
        throw new AppError('SERVICE_UNAVAILABLE', 'Contact capture could not be confirmed. Please contact the agency directly.', 503);
      }

      const result: LeadContactCaptureResponse = { captured: true };
      try {
        await idempotencyManager.complete(
          context.agency.id,
          verification.payload.cid,
          idempotencyKey,
          fingerprint,
          result
        );
      } catch {
        // The atomic database operation is authoritative; retries can recover its result by key.
        if (reserved) {
          await idempotencyManager.release(context.agency.id, verification.payload.cid, idempotencyKey);
        }
      }
      return response(result, canonicalOrigin, verification.payload, dependencies.signingConfig, now());
    } catch (error) {
      const safeError = error instanceof AppError
        ? error
        : new AppError('INTERNAL_ERROR', 'Contact capture is temporarily unavailable.', 500);
      const formatted = formatErrorResponse(safeError);
      const headers = canonicalOrigin ? buildCorsResponseHeaders(canonicalOrigin) : buildDisallowedCorsHeaders();
      return Response.json(formatted, { status: safeError.statusCode, headers });
    }
  };
}

function response(
  data: LeadContactCaptureResponse,
  origin: string,
  tokenPayload: SessionTokenPayload,
  signingConfig: SessionSigningConfig | undefined,
  now: number
): Response {
  const headers: Record<string, string> = { ...buildCorsResponseHeaders(origin) };
  if (shouldRenewSessionToken(tokenPayload, now)) {
    const config = signingConfig ?? getSessionSigningConfig();
    headers['X-Session-Token'] = renewSessionToken(tokenPayload, config, now);
  }
  const body: ApiResponseSuccess<LeadContactCaptureResponse> = { success: true, data };
  return Response.json(body, { status: 200, headers });
}
