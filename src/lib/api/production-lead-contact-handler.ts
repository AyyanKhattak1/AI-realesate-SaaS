/**
 * UqabAI Real Estate AI Assistant - Production Lead Contact Route Handler
 *
 * Implements explicit-consent visitor contact capture for the production tenant runtime.
 * Responses never expose visitor PII.
 */
import 'server-only';

import type { ApiResponseSuccess } from '../../types/api.ts';
import type { IOriginValidator } from '../../types/security.ts';
import type { LeadContactCaptureResponse } from '../../types/leads.ts';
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
import { leadContactCaptureRequestSchema } from '../validation/api.ts';
import { isValidIdempotencyKey } from '../../modules/chat/idempotency.ts';
import {
  CONTACT_CONSENT_NOTICE_VERSION,
  CONTACT_CONSENT_PURPOSE,
} from '../consent.ts';
import {
  createProductionRequestServices,
  getProductionInfrastructure,
  type ProductionInfrastructure,
} from '../runtime/production-runtime.ts';

export interface ProductionLeadContactHandlerDependencies {
  infrastructure?: ProductionInfrastructure;
  signingConfig?: SessionSigningConfig;
  originValidator?: IOriginValidator;
  now?: () => number;
  nodeEnv?: string;
  hostedWidgetOrigin?: string;
}

export function createProductionLeadContactHandler(
  deps?: ProductionLeadContactHandlerDependencies
): (request: Request) => Promise<Response> {
  const originValidator = deps?.originValidator ?? new OriginValidator();
  const now = deps?.now ?? (() => Date.now());
  const nodeEnv = deps?.nodeEnv ?? process.env.NODE_ENV;

  return async function productionLeadContactHandler(request: Request): Promise<Response> {
    let canonicalOrigin: string | null = null;
    let responseOrigin: string | null = null;
    let isDomainUnauthorized = false;

    try {
      // 1. IP extraction
      const ipResult = getClientIp({ headers: request.headers, nodeEnv });

      // 2. Inspect X-Session-Token & Idempotency-Key
      const sessionToken = request.headers.get('x-session-token');
      if (!sessionToken || sessionToken.trim() === '') {
        throw AppError.unauthorized('Missing required X-Session-Token header');
      }

      const regularKey = request.headers.get('idempotency-key');
      const alternateKey = request.headers.get('x-idempotency-key');
      if (regularKey && alternateKey && regularKey.trim() !== alternateKey.trim()) {
        throw AppError.badRequest('Conflicting idempotency headers were provided.');
      }
      const rawKey = regularKey ?? alternateKey;
      if (!rawKey || !isValidIdempotencyKey(rawKey.trim())) {
        throw AppError.badRequest('A valid UUIDv4 Idempotency-Key is required.');
      }
      const idempotencyKey = rawKey.trim();

      // 4. Read bounded JSON body
      const body = await readBoundedJson<unknown>(request, 16384);
      const parsed = leadContactCaptureRequestSchema.safeParse(body);
      if (!parsed.success) {
        throw AppError.badRequest('Contact details are invalid or consent was not provided.');
      }
      const {
        embedToken,
        consentToContact,
        noticeVersion,
        purpose,
        propertySelector,
        ...contact
      } = parsed.data;

      if (noticeVersion !== CONTACT_CONSENT_NOTICE_VERSION) {
        throw AppError.badRequest('The consent notice version is missing or invalid.');
      }

      let activeSigningConfig: SessionSigningConfig;
      try {
        activeSigningConfig = deps?.signingConfig ?? getSessionSigningConfig();
      } catch {
        throw new AppError('SERVICE_UNAVAILABLE', 'Session service configuration is unavailable.', 503);
      }
      const hostedWidgetOrigin = deps?.hostedWidgetOrigin ?? (request.headers.has('x-widget-origin') ? new URL(getServerEnv().APP_URL).origin : undefined);
      const originContext = getRequestOriginContext(request.headers, embedToken, activeSigningConfig, now(), hostedWidgetOrigin);
      if (!originContext) throw AppError.domainUnauthorized('Request origin is missing or unauthorized.');
      canonicalOrigin = originContext.tenantOrigin;
      responseOrigin = originContext.responseOrigin;

      // 5. Obtain Production Infrastructure
      let infra: ProductionInfrastructure;
      try {
        infra = deps?.infrastructure ?? getProductionInfrastructure();
      } catch {
        throw new AppError('SERVICE_UNAVAILABLE', 'Contact capture is temporarily unavailable.', 503);
      }

      // 6. Early Distributed IP Rate Limiter Check
      const ipLimit = await infra.rateLimiter.checkIp(ipResult.ip, 'lead_contact', {
        limit: 20,
        windowSeconds: 60,
      });
      if (ipLimit.outcome === 'limited') {
        throw AppError.rateLimited('Rate limit exceeded. Please try again later.');
      }
      if (ipLimit.outcome === 'unavailable') {
        throw new AppError('SERVICE_UNAVAILABLE', 'Rate limiting service unavailable.', 503);
      }

      // 7. Resolve only the agency configured for this deployment.
      const tenantResult = await infra.tenantResolver.resolveTenant({
        embedToken,
        origin: canonicalOrigin,
        clientIp: ipResult.ip,
      });

      if (!tenantResult.success) {
        if (tenantResult.code === 'DOMAIN_UNAUTHORIZED') {
          isDomainUnauthorized = true;
          throw AppError.domainUnauthorized();
        }
        if (tenantResult.code === 'TOKEN_INVALID') {
          throw AppError.tenantNotFound();
        }
        throw new AppError('SERVICE_UNAVAILABLE', 'Contact capture is temporarily unavailable.', 503);
      }

      const { context } = tenantResult;

      // 8. Validate canonical Origin against agency's verified domains
      const originCheck = originValidator.validateOrigin(canonicalOrigin, context.agency.verifiedDomains);
      if (!originCheck.isAllowed) {
        isDomainUnauthorized = true;
        throw AppError.domainUnauthorized();
      }

      if (context.agency.status !== 'active') {
        throw AppError.domainUnauthorized();
      }

      // 9. Cryptographic HMAC Session Token Verification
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
        throw AppError.unauthorized('The session is invalid or expired.');
      }
      const sessionPayload = verification.payload;

      // 10. Check Session Rate Limit
      const sessionLimit = await infra.rateLimiter.checkSession(
        context,
        sessionPayload.sid,
        'lead_contact',
        { limit: 10, windowSeconds: 60 }
      );
      if (sessionLimit.outcome === 'limited') {
        throw AppError.rateLimited('Lead contact rate limit exceeded.');
      }
      if (sessionLimit.outcome === 'unavailable') {
        throw new AppError('SERVICE_UNAVAILABLE', 'Rate limiting service unavailable.', 503);
      }

      // 11. Compose Request Services & Execute Consent-Compliant Capture
      const requestServices = await createProductionRequestServices(context, infra);

      const captureOutcome = await requestServices.leadConsentService.capture(
        context,
        {
          origin: canonicalOrigin,
          sessionToken,
          idempotencyKey,
          purpose,
          propertySelector,
          contact: {
            phone: contact.phone,
            fullName: contact.fullName,
            email: contact.email,
            preferredContactChannel: contact.preferredContactChannel,
          },
          consent: {
            affirmative: consentToContact,
            purpose: CONTACT_CONSENT_PURPOSE,
            noticeVersion,
          },
        }
      );

      if (captureOutcome.outcome !== 'captured') {
        if (captureOutcome.outcome === 'invalid_consent') {
          throw AppError.badRequest('Explicit contact consent is required.');
        }
        if (captureOutcome.outcome === 'rate_limited') {
          throw AppError.rateLimited('Rate limit exceeded for contact capture.');
        }
        if (captureOutcome.outcome === 'invalid_session') {
          throw AppError.unauthorized('Session is invalid or expired.');
        }
        if (captureOutcome.outcome === 'property_missing' || captureOutcome.outcome === 'property_ambiguous' || captureOutcome.outcome === 'property_untrusted') {
          throw AppError.badRequest('A viewing request must match a verified property in this conversation.');
        }
        throw new AppError('SERVICE_UNAVAILABLE', 'Contact capture failed.', 503);
      }

      const captureResult: LeadContactCaptureResponse = {
        captured: true,
      };

      // 12. Rolling Session Token Renewal Check
      let renewedSessionToken: string | null = null;
      if (shouldRenewSessionToken(sessionPayload, currentNow)) {
        try {
          renewedSessionToken = renewSessionToken(sessionPayload, activeSigningConfig, currentNow);
        } catch {
          // Fall back to current token
        }
      }

      // 13. Return HTTP 200 Success Response
      const responseBody: ApiResponseSuccess<LeadContactCaptureResponse> = {
        success: true,
        data: captureResult,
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
