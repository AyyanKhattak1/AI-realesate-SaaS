/** Server-only PostgREST implementation of the Central Tenant Registry contract. */
import 'server-only';

import { z } from 'zod';
import { getCentralRegistryDatabaseConfig, type CentralRegistryDatabaseConfig } from '../../lib/env.ts';
import { createSupabaseRestHeaders } from '../../lib/supabase-rest-headers.ts';
import type { ITenantRegistryRepository, TenantRegistryRecord } from '../../types/tenant.ts';

const uuid = z.string().uuid();
const agencySchema = z.object({
  id: uuid, slug: z.string().min(1).max(120), name: z.string().min(1).max(255),
  status: z.enum(['active', 'suspended', 'revoked', 'pending_setup']), timezone: z.string().min(1).max(100),
  rate_limit_rpm: z.number().int().positive(), monthly_message_quota: z.number().int().nonnegative(),
}).strict();
const domainSchema = z.object({ agency_id: uuid, domain: z.string().min(1).max(253), status: z.literal('verified') }).strict();
const routeSchema = z.object({
  agency_id: uuid, database_id: z.string().min(1).max(255), project_url: z.string().url(),
  database_host: z.string().min(1).max(255), database_port: z.literal(5432),
  database_name: z.string().min(1).max(128), database_user: z.string().min(1).max(128), status: z.enum(['active', 'pending', 'disabled']),
}).strict();
const credentialSchema = z.object({ id: uuid, agency_id: uuid, credential_type: z.enum(['supabase_service_role_key', 'postgres_password']), record_version: z.number().int().positive(), revoked_at: z.null() }).strict();
const usageSchema = z.object({ agency_id: uuid, period_start: z.string(), messages_used: z.number().int().nonnegative(), updated_at: z.string().datetime({ offset: true }) }).strict();

export type RegistryPolicyDiagnosticReason =
  | 'registry_configuration_unavailable'
  | 'registry_fetch_failed'
  | 'registry_http_error'
  | 'registry_response_invalid'
  | 'registry_record_invalid';

export class CentralRegistryTenantRepositoryError extends Error {
  readonly diagnosticReason: RegistryPolicyDiagnosticReason;

  constructor(diagnosticReason: RegistryPolicyDiagnosticReason = 'registry_record_invalid') {
    super('Central Tenant Registry is unavailable or contains invalid routing data.');
    this.name = 'CentralRegistryTenantRepositoryError';
    this.diagnosticReason = diagnosticReason;
  }
}

export interface CentralRegistryTenantRepositoryDependencies {
  getDatabase(): CentralRegistryDatabaseConfig;
  fetcher?: typeof fetch;
  now?: () => Date;
}

/** Maps registry routing metadata only; encrypted credential material is never selected. */
export class CentralRegistryTenantRepository implements ITenantRegistryRepository {
  private readonly dependencies: CentralRegistryTenantRepositoryDependencies;
  private readonly fetcher: typeof fetch;
  private readonly now: () => Date;

  constructor(dependencies: CentralRegistryTenantRepositoryDependencies = { getDatabase: getCentralRegistryDatabaseConfig }) {
    this.dependencies = dependencies;
    this.fetcher = dependencies.fetcher ?? fetch;
    this.now = dependencies.now ?? (() => new Date());
  }

  async findByEmbedTokenHash(tokenHash: string): Promise<TenantRegistryRecord | null> {
    if (!/^[0-9a-f]{64}$/.test(tokenHash)) return null;
    const tokens = await this.rows(`agency_embed_tokens?select=agency_id,status&token_hash=eq.${tokenHash}&status=eq.active&limit=2`);
    if (tokens.length === 0) return null;
    if (tokens.length !== 1) throw new CentralRegistryTenantRepositoryError();
    const token = z.object({ agency_id: uuid, status: z.literal('active') }).strict().safeParse(tokens[0]);
    if (!token.success) throw new CentralRegistryTenantRepositoryError();
    return this.findRecord(token.data.agency_id);
  }

  async findByAgencyId(agencyId: string): Promise<TenantRegistryRecord | null> {
    if (!uuid.safeParse(agencyId).success) return null;
    return this.findRecord(agencyId);
  }

  private async findRecord(agencyId: string): Promise<TenantRegistryRecord | null> {
    const [agencyRows, domainRows, routeRows] = await Promise.all([
      this.rows(`agencies?select=id,slug,name,status,timezone,rate_limit_rpm,monthly_message_quota&id=eq.${agencyId}&limit=2`),
      this.rows(`agency_verified_domains?select=agency_id,domain,status&agency_id=eq.${agencyId}&status=eq.verified&limit=101`),
      this.rows(`agency_database_routes?select=agency_id,database_id,project_url,database_host,database_port,database_name,database_user,status&agency_id=eq.${agencyId}&status=eq.active&limit=2`),
    ]);
    if (agencyRows.length === 0 || routeRows.length === 0) return null;
    if (agencyRows.length !== 1 || routeRows.length !== 1 || domainRows.length === 0 || domainRows.length > 100) throw new CentralRegistryTenantRepositoryError();
    const agency = agencySchema.safeParse(agencyRows[0]);
    const route = routeSchema.safeParse(routeRows[0]);
    const domains = domainRows.map((item) => domainSchema.safeParse(item));
    let projectUrlIsSafe = false;
    if (route.success) {
      try { const url = new URL(route.data.project_url); projectUrlIsSafe = url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash; } catch { /* invalid URL */ }
    }
    if (!agency.success || !route.success || !projectUrlIsSafe || domains.some((item) => !item.success) || route.data.agency_id !== agencyId || agency.data.id !== agencyId || domains.some((item) => item.success && item.data.agency_id !== agencyId)) {
      throw new CentralRegistryTenantRepositoryError();
    }

    const [credentialRows, usageRows] = await Promise.all([
      this.rows(`agency_database_credentials?select=id,agency_id,credential_type,record_version,revoked_at&agency_id=eq.${agencyId}&revoked_at=is.null&limit=3`),
      this.rows(`agency_monthly_usage?select=agency_id,period_start,messages_used,updated_at&agency_id=eq.${agencyId}&period_start=eq.${this.currentPeriodStart()}&limit=2`),
    ]);
    if (credentialRows.length !== 2 || usageRows.length > 1) throw new CentralRegistryTenantRepositoryError();
    const credentials = credentialRows.map((item) => credentialSchema.safeParse(item));
    if (credentials.some((item) => !item.success || item.data.agency_id !== agencyId)) throw new CentralRegistryTenantRepositoryError();
    const serviceKey = credentials.find((item) => item.success && item.data.credential_type === 'supabase_service_role_key');
    const databasePassword = credentials.find((item) => item.success && item.data.credential_type === 'postgres_password');
    if (!serviceKey?.success || !databasePassword?.success || serviceKey.data.id === databasePassword.data.id) throw new CentralRegistryTenantRepositoryError();
    const usage = usageRows.length === 0 ? null : usageSchema.safeParse(usageRows[0]);
    if (usageRows.length && (!usage?.success || usage.data.agency_id !== agencyId || usage.data.period_start !== this.currentPeriodStart())) throw new CentralRegistryTenantRepositoryError();

    const now = this.now();
    const nextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    const snapshotTime = usage?.success ? usage.data.updated_at : now.toISOString();
    return {
      agencyId: agency.data.id, slug: agency.data.slug, name: agency.data.name, status: agency.data.status,
      verifiedDomains: domains.map((item) => item.success ? item.data.domain : ''),
      rateLimitRpm: agency.data.rate_limit_rpm, timezone: agency.data.timezone,
      quota: { monthlyMessageQuota: agency.data.monthly_message_quota, currentMonthMessageCount: usage?.success ? usage.data.messages_used : 0,
        observedAt: snapshotTime, resetsAt: nextMonth.toISOString(), authoritative: false },
      databaseRoute: {
        agencyId: route.data.agency_id, databaseId: route.data.database_id, projectUrl: route.data.project_url,
        directDatabase: { host: route.data.database_host, port: route.data.database_port, name: route.data.database_name, user: route.data.database_user },
        credentialReferences: {
          supabaseServiceRoleKey: { secretId: serviceKey.data.id, version: String(serviceKey.data.record_version) },
          directDatabasePassword: { secretId: databasePassword.data.id, version: String(databasePassword.data.record_version) },
        },
      },
    };
  }

  private currentPeriodStart(): string {
    const now = this.now();
    return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-01`;
  }

  private async rows(path: string): Promise<unknown[]> {
    let database: CentralRegistryDatabaseConfig;
    try { database = this.dependencies.getDatabase(); }
    catch { throw new CentralRegistryTenantRepositoryError('registry_configuration_unavailable'); }
    let response: Response;
    try {
      response = await this.fetcher(new URL(`/rest/v1/${path}`, database.supabaseUrl), {
        method: 'GET', headers: createSupabaseRestHeaders(database.serviceRoleKey, { accept: 'application/json' }),
        cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(8_000),
      });
    } catch { throw new CentralRegistryTenantRepositoryError('registry_fetch_failed'); }
    if (!response.ok) throw new CentralRegistryTenantRepositoryError('registry_http_error');
    let result: unknown;
    try { result = await response.json(); } catch { throw new CentralRegistryTenantRepositoryError('registry_response_invalid'); }
    if (!Array.isArray(result)) throw new CentralRegistryTenantRepositoryError('registry_response_invalid');
    return result;
  }
}
