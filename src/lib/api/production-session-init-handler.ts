/**
 * UqabAI Real Estate AI Assistant - Production Session Initialization Route Handler
 *
 * Implements the production HTTP handler for POST /api/session/init.
 * Responsible for:
 * 1. Client IP extraction.
 * 2. Canonical Origin parsing and validation.
 * 3. Bounded JSON reading (64 KB cap).
 * 4. Request schema validation (sessionInitRequestSchema).
 * 5. Distributed IP rate limiting (IDistributedRateLimiter).
 * 6. Deployment-pinned tenant resolution.
 * 7. Agency verified-domain authorization.
 * 8. Agency active lifecycle check.
 * 9. Distributed Tenant RPM rate limiting.
 * 10. Tenant-scoped session creation & persistence (TenantSessionService).
 * 11. Allowlisted public agency settings extraction.
 * 12. Uniform API response envelope & CORS headers.
 */
import 'server-only';

import type { ApiResponseSuccess, SessionInitResponse } from '../../types/api.ts';
import type { AgencySettings } from '../../types/database.ts';
import type { ITenantDatabaseClient } from '../../types/tenant.ts';
import type { IOriginValidator } from '../../types/security.ts';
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
  extractPublicAgencySettings,
  sessionInitRequestSchema,
  type PublicAgencySettings,
} from '../validation/session.ts';
import { SupabaseTenantAgencySettingsRepository } from '../../modules/tenant/agency-settings-repository.ts';
import {
  SupabaseTenantSessionRepository,
  TenantSessionService,
} from '../../modules/tenant/tenant-session-service.ts';
import {
  getProductionInfrastructure,
  type ProductionInfrastructure,
} from '../runtime/production-runtime.ts';

export interface ProductionSessionInitHandlerDependencies {
  infrastructure?: ProductionInfrastructure;
  signingConfig?: SessionSigningConfig;
  originValidator?: IOriginValidator;
  now?: () => number;
  nodeEnv?: string;
  hostedWidgetOrigin?: string;
  diagnosticLogger?: (event: SessionInitDiagnosticEvent) => void;
  extractAgencySettings?: typeof extractPublicAgencySettings;
}

export type SessionInitDiagnosticStage =
  | 'tenant_client_construction'
  | 'settings_repository_read'
  | 'public_settings_validation';

export interface SessionInitDiagnosticEvent {
  event: 'session_init_stage_failure';
  stage: SessionInitDiagnosticStage;
  category: 'tenant_client_unavailable' | 'settings_unavailable_or_invalid' | 'public_settings_invalid';
  deploymentVersion: string | null;
}

function deploymentVersion(): string | null {
  const value = process.env.VERCEL_GIT_COMMIT_SHA;
  return typeof value === 'string' && /^[a-f0-9]{7,40}$/i.test(value) ? value : null;
}

function emitSessionInitDiagnostic(
  logger: ((event: SessionInitDiagnosticEvent) => void) | undefined,
  stage: SessionInitDiagnosticStage,
  category: SessionInitDiagnosticEvent['category'],
): void {
  const event: SessionInitDiagnosticEvent = {
    event: 'session_init_stage_failure', stage, category, deploymentVersion: deploymentVersion(),
  };
  try {
    if (logger) logger(event);
    else console.error(JSON.stringify(event));
  } catch {
    // Diagnostics must not change the public response or session behavior.
  }
}

/**
 * Creates an injectable production handler for POST /api/session/init.
 */
export function createProductionSessionInitHandler(
  deps?: ProductionSessionInitHandlerDependencies
): (request: Request) => Promise<Response> {
  const originValidator = deps?.originValidator ?? new OriginValidator();
  const now = deps?.now ?? (() => Date.now());
  const nodeEnv = deps?.nodeEnv ?? process.env.NODE_ENV;

  return async function productionSessionInitHandler(request: Request): Promise<Response> {
    let canonicalOrigin: string | null = null;
    let responseOrigin: string | null = null;
    let isDomainUnauthorized = false;

    try {
      // 1. Client IP extraction
      const ipResult = getClientIp({
        headers: request.headers,
        nodeEnv,
      });

      // 2. Read bounded request body (64 KB cap)
      const rawBody = await readBoundedJson<unknown>(request, 65536);

      // 4. Validate body against sessionInitRequestSchema
      const bodyValidation = sessionInitRequestSchema.safeParse(rawBody);
      if (!bodyValidation.success) {
        const firstIssue = bodyValidation.error.issues[0];
        throw AppError.badRequest(
          `Invalid request body: ${firstIssue?.path.join('.') || 'body'} - ${firstIssue?.message || 'validation failed'}`
        );
      }
      const { embedToken } = bodyValidation.data;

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

      // 5. Obtain Production Infrastructure (lazily, fail-closed with 503 if unconfigured)
      let infra: ProductionInfrastructure;
      try {
        infra = deps?.infrastructure ?? getProductionInfrastructure();
      } catch {
        throw new AppError(
          'SERVICE_UNAVAILABLE',
          'Production session infrastructure is temporarily unavailable.',
          503
        );
      }

      // 6. Early Distributed IP Rate Limiter Check
      const ipLimit = await infra.rateLimiter.checkIp(ipResult.ip, 'session_init', {
        limit: 60,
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

      // 9. Validate active agency status
      if (context.agency.status !== 'active') {
        throw AppError.forbidden(`Agency is ${context.agency.status}`);
      }

      // 10. Check Distributed Tenant Rate Limit for session_init
      const tenantLimit = await infra.rateLimiter.checkTenant(context, 'session_init', {
        limit: context.agency.rateLimitRpm,
        windowSeconds: 60,
      });
      if (tenantLimit.outcome === 'limited') {
        throw AppError.rateLimited('Agency rate limit exceeded. Please try again later.');
      }
      if (tenantLimit.outcome === 'unavailable') {
        throw new AppError('SERVICE_UNAVAILABLE', 'Rate limiting service unavailable.', 503);
      }

      // 11. Initialize Tenant Session & Persist in Tenant Database
      const sessionRepository = new SupabaseTenantSessionRepository();
      const sessionService = new TenantSessionService({
        connectionFactory: infra.connectionFactory,
        repository: sessionRepository,
        rateLimiter: infra.rateLimiter,
        signingConfig: activeSigningConfig,
        now,
      });

      // Validate tenant business settings before creating a durable session or
      // returning a token. A missing or malformed row must not produce a usable session.
      let client: ITenantDatabaseClient;
      try {
        client = await infra.connectionFactory.getDatabaseClient(context);
      } catch {
        emitSessionInitDiagnostic(deps?.diagnosticLogger, 'tenant_client_construction', 'tenant_client_unavailable');
        throw new AppError('SERVICE_UNAVAILABLE', 'Agency configuration is temporarily unavailable.', 503);
      }

      let settings: AgencySettings;
      try {
        settings = await new SupabaseTenantAgencySettingsRepository(client).getSettings(context);
      } catch {
        emitSessionInitDiagnostic(deps?.diagnosticLogger, 'settings_repository_read', 'settings_unavailable_or_invalid');
        throw new AppError('SERVICE_UNAVAILABLE', 'Agency configuration is temporarily unavailable.', 503);
      }

      let publicSettings: PublicAgencySettings;
      try {
        publicSettings = (deps?.extractAgencySettings ?? extractPublicAgencySettings)(settings);
      } catch {
        emitSessionInitDiagnostic(deps?.diagnosticLogger, 'public_settings_validation', 'public_settings_invalid');
        throw new AppError('SERVICE_UNAVAILABLE', 'Agency configuration is temporarily unavailable.', 503);
      }

      const initResult = await sessionService.initialize(context, canonicalOrigin);
      if (initResult.outcome !== 'created') {
        if (initResult.outcome === 'rate_limited') {
          throw AppError.rateLimited('Session rate limit exceeded.');
        }
        if (initResult.outcome === 'origin_unauthorized') {
          isDomainUnauthorized = true;
          throw AppError.domainUnauthorized();
        }
        throw new AppError('SERVICE_UNAVAILABLE', 'Session creation failed.', 503);
      }

      // Return HTTP 200 only after settings validation and durable session creation.
      const responseBody: ApiResponseSuccess<SessionInitResponse> = {
        success: true,
        data: {
          sessionToken: initResult.sessionToken,
          sessionId: initResult.sessionId,
          conversationId: initResult.conversationId,
          agency: publicSettings,
        },
      };

      return new Response(JSON.stringify(responseBody), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          ...buildCorsResponseHeaders(responseOrigin),
        },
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
