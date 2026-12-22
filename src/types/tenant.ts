import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * UqabAI Real Estate AI Assistant - Tenant Types & Context
 * 
 * Defines tenant configuration, resolution options, and the scoped TenantContext
 * passed to all business service layers.
 * 
 * INVARIANT: Every agency has an isolated database. No cross-tenant agency_id columns exist.
 * The public embed token is strictly an identifier, NEVER an authentication secret.
 */

/**
 * Trusted agency identity and operational metadata supplied by the deployment-pinned
 * resolver in production. Registry-backed implementations remain available to legacy
 * tooling and tests, but are not part of the production request composition.
 */
export interface TenantAgencyConfig {
  /** Agency UUID pinned by trusted server-side deployment configuration. */
  id: string;
  /** Unique URL-friendly agency identifier (e.g. 'summit-realty') */
  slug: string;
  /** Display name of the agency */
  name: string;
  /** Trusted allowlist of website domains for CORS and embed checks. */
  verifiedDomains: string[];
  /** Lifecycle status of the agency */
  status: 'active' | 'suspended' | 'revoked' | 'pending_setup';
  /** Rate limit in requests per minute per IP */
  rateLimitRpm: number;
  /** Server-configured maximum enforced atomically by the deployment database. */
  monthlyMessageQuota: number;
  /** Count of messages consumed in the active cycle */
  currentMonthMessageCount: number;
  /** Timezone configured for the agency (IANA string) */
  timezone: string;
}

/**
 * A point-in-time registry quota observation. This is metadata, not an atomic
 * reservation, and must never be treated as authoritative production enforcement.
 */
export interface TenantQuotaSnapshot {
  monthlyMessageQuota: number;
  currentMonthMessageCount: number;
  observedAt: string;
  resetsAt: string;
  authoritative: false;
}

/** Opaque reference to a server-side secret; it is not itself a credential. */
export interface TenantCredentialReference {
  secretId: string;
  version: string;
}

/** Registry-only route to one dedicated agency database. */
export interface TenantDatabaseRoute {
  agencyId: string;
  databaseId: string;
  projectUrl: string;
  directDatabase: {
    host: string;
    port: 5432;
    name: string;
    user: string;
  };
  credentialReferences: {
    supabaseServiceRoleKey: TenantCredentialReference;
    directDatabasePassword: TenantCredentialReference;
  };
}

/**
 * Internal central-registry record. It contains governance/routing metadata
 * only; agency business records never belong here.
 */
export interface TenantRegistryRecord {
  agencyId: string;
  slug: string;
  name: string;
  status: TenantAgencyConfig['status'];
  verifiedDomains: string[];
  rateLimitRpm: number;
  timezone: string;
  quota: TenantQuotaSnapshot;
  databaseRoute: TenantDatabaseRoute;
}

/** Lookup is by a one-way digest of the public embed identifier. */
export interface ITenantRegistryRepository {
  findByEmbedTokenHash(tokenHash: string): Promise<TenantRegistryRecord | null>;
  /** Server-only routing lookup for a previously verified tenant context. */
  findByAgencyId(agencyId: string): Promise<TenantRegistryRecord | null>;
}

/**
 * Server-only boundary for resolving secret references. Implementations must
 * use a real secret store or authenticated decryption; no fake crypto belongs
 * in the resolver layer.
 */
export interface ITenantCredentialResolver {
  resolveServiceRoleCredentials(
    context: TenantContext,
    reference: TenantCredentialReference
  ): Promise<TenantDatabaseCredentials>;
  resolveDirectDatabaseCredentials(
    context: TenantContext,
    reference: TenantCredentialReference
  ): Promise<TenantDirectDatabaseCredentials>;
}

/** Raw PostgreSQL credentials are restricted to migration infrastructure. */
export interface TenantDirectDatabaseCredentials {
  host: string;
  port: 5432;
  name: string;
  user: string;
  password: string;
}

/**
 * Server-only database connection credentials for an agency's dedicated database.
 * 
 * SECURITY INVARIANT:
 * Confined strictly to the server-side infrastructure connection layer.
 * These credentials must NEVER be stored in TenantContext or passed to domain services,
 * and must NEVER be serialized or transmitted to browser clients.
 */
export interface TenantDatabaseCredentials {
  /** Dedicated Supabase project URL (e.g. https://[ref].supabase.co) */
  supabaseUrl: string;
  /**
   * Supabase service-role key used by backend infrastructure.
   * NOTE: service_role bypasses RLS. Application code must enforce the booking invariant.
   */
  supabaseServiceRoleKey: string;
}

/**
 * The verified tenant context propagated through business service calls.
 * Contains strictly non-sensitive agency identity and operational configuration.
 * 
 * SECURITY INVARIANT:
 * Raw database credentials (service-role keys, DB passwords) are NEVER stored in
 * TenantContext. They remain confined to the server-side infrastructure layer.
 */
export interface TenantContext {
  agency: TenantAgencyConfig;
  resolvedAt: Date;
  /** Non-authoritative usage snapshot; production quota enforcement uses the deployment RPC. */
  quotaSnapshot?: TenantQuotaSnapshot;
}

/**
 * Scoped database client abstraction for an isolated agency database.
 * Infrastructure layer implementations obtain credentials securely on the server
 * and provide this client to data access repositories without leaking raw credentials.
 */
export interface ITenantDatabaseClient {
  readonly agencyId: string;
  /** Server-only query surface. The service-role key and auth/session APIs are not exposed. */
  readonly from: SupabaseClient['from'];
  readonly rpc: SupabaseClient['rpc'];
}

/**
 * Server-side connection factory interface.
 * Confined to the infrastructure layer: resolves credentials securely on the server
 * and instantiates a scoped database client for a verified tenant.
 */
export interface ITenantConnectionFactory {
  getDatabaseClient(context: TenantContext): Promise<ITenantDatabaseClient>;
}

/**
 * Options passed to the tenant resolution service upon receiving an incoming request.
 */
export interface ResolveTenantOptions {
  /** Public embed token passed by the embed widget script */
  embedToken: string;
  /** Origin or Referer header reported by the client browser */
  origin?: string | null;
  /** Client IP address for rate limiting */
  clientIp?: string | null;
}

export type TenantResolutionErrorCode =
  | 'TOKEN_INVALID'
  | 'TOKEN_REVOKED'
  | 'DOMAIN_UNAUTHORIZED'
  | 'AGENCY_SUSPENDED'
  | 'QUOTA_EXCEEDED'
  | 'REGISTRY_UNAVAILABLE';

export interface TenantResolutionSuccess {
  success: true;
  context: TenantContext;
}

export interface TenantResolutionFailure {
  success: false;
  code: TenantResolutionErrorCode;
  message: string;
  /**
   * Trusted agency identifier resolved authoritatively from the embed token prior to failure.
   * When present on QUOTA_EXCEEDED, allows handlers to cryptographically bind session verification
   * to the authentic agency identity before revealing quota status.
   */
  agencyId?: string;
  /**
   * Verified origin domains for the agency, if resolved prior to failure.
   */
  verifiedDomains?: string[];
}

export type TenantResolutionResult = TenantResolutionSuccess | TenantResolutionFailure;

export type TenantEmbedPolicyDiagnosticReason =
  | 'deployment_configuration_invalid'
  | 'registry_configuration_unavailable'
  | 'registry_fetch_failed'
  | 'registry_http_error'
  | 'registry_response_invalid'
  | 'registry_record_invalid'
  | 'registry_unexpected_failure'
  | 'token_invalid'
  | 'frame_ancestor_policy_invalid';

/** Registry-owned framing policy for the public hosted embed route. */
export type TenantEmbedPolicyResult =
  | { success: true; verifiedDomains: string[] }
  | { success: false; code: 'TOKEN_INVALID' | 'REGISTRY_UNAVAILABLE'; message: string; diagnosticReason: TenantEmbedPolicyDiagnosticReason };

export interface ITenantResolver {
  /**
   * Resolves an incoming request to an authorized, isolated agency context.
   */
  resolveTenant(options: ResolveTenantOptions): Promise<TenantResolutionResult>;
  /** Resolve only the server-owned framing policy; does not authorize an API request. */
  resolveEmbedPolicy?(embedToken: string): Promise<TenantEmbedPolicyResult>;
}
