/**
 * Registry-backed tenant resolver contracts and implementation.
 *
 * This is an injectable integration foundation only. It does not connect to a
 * registry, decrypt credentials, or change production route composition.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type {
  ITenantRegistryRepository,
  ITenantResolver,
  ResolveTenantOptions,
  TenantContext,
  TenantResolutionResult,
  TenantRegistryRecord,
  TenantEmbedPolicyResult,
  TenantEmbedPolicyDiagnosticReason,
} from '../../types/tenant.ts';
import type { IOriginValidator } from '../../types/security.ts';
import { embedTokenSchema } from '../../lib/validation/api.ts';
import { OriginValidator } from '../../lib/security/origin.ts';
import { parseCanonicalOrigin } from '../../lib/security/cors.ts';

const quotaSnapshotSchema = z.object({
  monthlyMessageQuota: z.number().int().nonnegative(),
  currentMonthMessageCount: z.number().int().nonnegative(),
  observedAt: z.string().datetime({ offset: true }),
  resetsAt: z.string().datetime({ offset: true }),
  authoritative: z.literal(false),
}).strict();

const registryRecordSchema = z.object({
  agencyId: z.string().uuid(),
  slug: z.string().min(1).max(120),
  name: z.string().min(1).max(255),
  status: z.enum(['active', 'suspended', 'revoked', 'pending_setup']),
  verifiedDomains: z.array(z.string().min(1)).max(100),
  rateLimitRpm: z.number().int().positive(),
  timezone: z.string().min(1).max(100),
  quota: quotaSnapshotSchema,
  databaseRoute: z.object({
    agencyId: z.string().uuid(),
    databaseId: z.string().min(1).max(255),
    projectUrl: z.string().url().refine((value) => {
      const url = new URL(value);
      return url.protocol === 'https:' && !url.username && !url.password;
    }),
    directDatabase: z.object({
      host: z.string().min(1).max(255),
      port: z.literal(5432),
      name: z.string().min(1).max(128),
      user: z.string().min(1).max(128),
    }).strict(),
    credentialReferences: z.object({
      supabaseServiceRoleKey: z.object({
        secretId: z.string().min(1).max(255),
        version: z.string().min(1).max(100),
      }).strict(),
      directDatabasePassword: z.object({
        secretId: z.string().min(1).max(255),
        version: z.string().min(1).max(100),
      }).strict(),
    }).strict(),
  }).strict(),
}).strict();

export interface RegistryTenantResolverDependencies {
  repository: ITenantRegistryRepository;
  originValidator?: IOriginValidator;
  now?: () => Date;
}

const INVALID_TOKEN = 'Agency not found or invalid embed token.';
const UNAVAILABLE = 'Tenant registry is unavailable.';
const REGISTRY_POLICY_DIAGNOSTIC_REASONS = [
  'registry_configuration_unavailable',
  'registry_fetch_failed',
  'registry_http_error',
  'registry_response_invalid',
  'registry_record_invalid',
] as const satisfies readonly TenantEmbedPolicyDiagnosticReason[];

function registryPolicyDiagnosticReason(error: unknown): TenantEmbedPolicyDiagnosticReason {
  const reason = typeof error === 'object' && error !== null && 'diagnosticReason' in error
    ? error.diagnosticReason
    : null;
  return REGISTRY_POLICY_DIAGNOSTIC_REASONS.includes(reason as typeof REGISTRY_POLICY_DIAGNOSTIC_REASONS[number])
    ? reason as TenantEmbedPolicyDiagnosticReason
    : 'registry_unexpected_failure';
}

/** Hash public routing identifiers before the repository ever sees them. */
export function hashEmbedToken(embedToken: string): string {
  return createHash('sha256').update(embedToken, 'utf8').digest('hex');
}

export class RegistryTenantResolver implements ITenantResolver {
  private readonly repository: ITenantRegistryRepository;
  private readonly originValidator: IOriginValidator;
  private readonly now: () => Date;

  constructor(dependencies: RegistryTenantResolverDependencies) {
    this.repository = dependencies.repository;
    this.originValidator = dependencies.originValidator ?? new OriginValidator();
    this.now = dependencies.now ?? (() => new Date());
  }

  /** Resolve the CSP framing policy from the registry token mapping, without using Referer or caller origin. */
  async resolveEmbedPolicy(embedToken: string): Promise<TenantEmbedPolicyResult> {
    const tokenResult = embedTokenSchema.safeParse(embedToken);
    if (!tokenResult.success) return { success: false, code: 'TOKEN_INVALID', message: INVALID_TOKEN, diagnosticReason: 'token_invalid' };
    let rawRecord: TenantRegistryRecord | null;
    try {
      rawRecord = await this.repository.findByEmbedTokenHash(hashEmbedToken(tokenResult.data));
    } catch (error: unknown) {
      return {
        success: false,
        code: 'REGISTRY_UNAVAILABLE',
        message: UNAVAILABLE,
        diagnosticReason: registryPolicyDiagnosticReason(error),
      };
    }
    if (!rawRecord) return { success: false, code: 'TOKEN_INVALID', message: INVALID_TOKEN, diagnosticReason: 'token_invalid' };
    const parsedRecord = registryRecordSchema.safeParse(rawRecord);
    if (!parsedRecord.success || parsedRecord.data.databaseRoute.agencyId !== parsedRecord.data.agencyId) {
      return { success: false, code: 'REGISTRY_UNAVAILABLE', message: UNAVAILABLE, diagnosticReason: 'registry_record_invalid' };
    }
    if (parsedRecord.data.status !== 'active' || parsedRecord.data.verifiedDomains.length === 0) {
      return { success: false, code: 'TOKEN_INVALID', message: INVALID_TOKEN, diagnosticReason: 'token_invalid' };
    }
    return { success: true, verifiedDomains: [...parsedRecord.data.verifiedDomains] };
  }

  async resolveTenant(options: ResolveTenantOptions): Promise<TenantResolutionResult> {
    const tokenResult = embedTokenSchema.safeParse(options.embedToken);
    if (!tokenResult.success) {
      return { success: false, code: 'TOKEN_INVALID', message: INVALID_TOKEN };
    }

    // Require a canonical HTTP(S) Origin before registry access. The handler
    // already canonicalizes the actual request header; this repeats the check
    // for direct callers of the resolver contract.
    const originResult = parseCanonicalOrigin(options.origin);
    if (!originResult.isValid || !originResult.canonicalOrigin) {
      return {
        success: false,
        code: 'DOMAIN_UNAUTHORIZED',
        message: 'Request origin is missing or unauthorized.',
      };
    }

    let rawRecord: TenantRegistryRecord | null;
    try {
      rawRecord = await this.repository.findByEmbedTokenHash(hashEmbedToken(tokenResult.data));
    } catch {
      return { success: false, code: 'REGISTRY_UNAVAILABLE', message: UNAVAILABLE };
    }

    if (!rawRecord) {
      return { success: false, code: 'TOKEN_INVALID', message: INVALID_TOKEN };
    }

    const parsedRecord = registryRecordSchema.safeParse(rawRecord);
    if (!parsedRecord.success || parsedRecord.data.databaseRoute.agencyId !== parsedRecord.data.agencyId) {
      return { success: false, code: 'REGISTRY_UNAVAILABLE', message: UNAVAILABLE };
    }
    const record = parsedRecord.data;

    // Unknown and inactive identifiers intentionally share the same public
    // failure to avoid disclosing suspended/revoked agency state.
    if (record.status !== 'active') {
      return { success: false, code: 'TOKEN_INVALID', message: INVALID_TOKEN };
    }

    const originCheck = this.originValidator.validateOrigin(
      originResult.canonicalOrigin,
      record.verifiedDomains
    );
    if (!originCheck.isAllowed) {
      return {
        success: false,
        code: 'DOMAIN_UNAUTHORIZED',
        message: 'Request origin is missing or unauthorized.',
      };
    }

    // Quota is carried only as a dated snapshot. The production API must rely
    // on an atomic registry reservation before claiming enforcement is active.
    const quotaSnapshot = { ...record.quota, authoritative: false as const };
    const context: TenantContext = {
      agency: {
        id: record.agencyId,
        slug: record.slug,
        name: record.name,
        verifiedDomains: [...record.verifiedDomains],
        status: 'active',
        rateLimitRpm: record.rateLimitRpm,
        monthlyMessageQuota: quotaSnapshot.monthlyMessageQuota,
        currentMonthMessageCount: quotaSnapshot.currentMonthMessageCount,
        timezone: record.timezone,
      },
      resolvedAt: this.now(),
      quotaSnapshot,
    };

    return { success: true, context };
  }
}
