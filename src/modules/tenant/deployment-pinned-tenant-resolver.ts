/** Resolves requests only to the agency configured for this deployment. */
import 'server-only';
import { createHash, timingSafeEqual } from 'node:crypto';
import { getAgencyDeploymentTenantConfig, type AgencyDeploymentTenantConfig } from '../../lib/env.ts';
import { embedTokenSchema } from '../../lib/validation/api.ts';
import { parseCanonicalOrigin } from '../../lib/security/cors.ts';
import { OriginValidator } from '../../lib/security/origin.ts';
import type { IOriginValidator } from '../../types/security.ts';
import type {
  ITenantResolver,
  ResolveTenantOptions,
  TenantContext,
  TenantEmbedPolicyResult,
  TenantResolutionResult,
} from '../../types/tenant.ts';

/** Creates a request-local resolver from validated deployment-only configuration. */
export function createDeploymentPinnedTenantResolver(): DeploymentPinnedTenantResolver {
  return new DeploymentPinnedTenantResolver(getAgencyDeploymentTenantConfig());
}

function tokenDigest(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

/** A request token is only accepted when it matches this deployment's configured public identifier. */
export class DeploymentPinnedTenantResolver implements ITenantResolver {
  private readonly config: AgencyDeploymentTenantConfig;
  private readonly configuredTokenDigest: Buffer;
  private readonly originValidator: IOriginValidator;
  private readonly now: () => Date;

  constructor(config: AgencyDeploymentTenantConfig, dependencies: { originValidator?: IOriginValidator; now?: () => Date } = {}) {
    this.config = config;
    this.configuredTokenDigest = tokenDigest(config.embedToken);
    this.originValidator = dependencies.originValidator ?? new OriginValidator();
    this.now = dependencies.now ?? (() => new Date());
  }

  async resolveEmbedPolicy(embedToken: string): Promise<TenantEmbedPolicyResult> {
    if (!this.matchesConfiguredToken(embedToken) || this.config.status !== 'active' || this.config.verifiedDomains.length === 0) {
      return { success: false, code: 'TOKEN_INVALID', message: 'Agency not found or invalid embed token.', diagnosticReason: 'token_invalid' };
    }
    return { success: true, verifiedDomains: [...this.config.verifiedDomains] };
  }

  async resolveTenant(options: ResolveTenantOptions): Promise<TenantResolutionResult> {
    if (!this.matchesConfiguredToken(options.embedToken)) {
      return { success: false, code: 'TOKEN_INVALID', message: 'Agency not found or invalid embed token.' };
    }
    if (this.config.status !== 'active') {
      return { success: false, code: 'TOKEN_INVALID', message: 'Agency not found or invalid embed token.' };
    }
    const parsedOrigin = parseCanonicalOrigin(options.origin);
    if (!parsedOrigin.isValid || !parsedOrigin.canonicalOrigin ||
        !this.originValidator.validateOrigin(parsedOrigin.canonicalOrigin, this.config.verifiedDomains).isAllowed) {
      return { success: false, code: 'DOMAIN_UNAUTHORIZED', message: 'Request origin is missing or unauthorized.' };
    }
    const context: TenantContext = {
      agency: {
        id: this.config.agencyId,
        slug: this.config.slug,
        name: this.config.name,
        verifiedDomains: [...this.config.verifiedDomains],
        status: 'active',
        rateLimitRpm: this.config.rateLimitRpm,
        monthlyMessageQuota: this.config.monthlyMessageQuota,
        currentMonthMessageCount: 0,
        timezone: this.config.timezone,
      },
      resolvedAt: this.now(),
    };
    return { success: true, context };
  }

  private matchesConfiguredToken(value: unknown): boolean {
    const parsed = embedTokenSchema.safeParse(value);
    if (!parsed.success) return false;
    const candidate = tokenDigest(parsed.data);
    return candidate.length === this.configuredTokenDigest.length && timingSafeEqual(candidate, this.configuredTokenDigest);
  }
}
