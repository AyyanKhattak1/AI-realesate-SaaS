/** Request-scoped, server-only Supabase client factory for dedicated agency databases. */
import 'server-only';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import type {
  ITenantConnectionFactory, ITenantCredentialResolver, ITenantDatabaseClient,
  ITenantRegistryRepository, TenantContext, TenantCredentialReference, TenantRegistryRecord,
} from '../../types/tenant.ts';

const uuid = z.string().uuid();
const routeSchema = z.object({
  agencyId: uuid,
  databaseId: z.string().min(1).max(255),
  projectUrl: z.string().min(1).max(512),
  credentialReferences: z.object({
    supabaseServiceRoleKey: z.object({ secretId: uuid, version: z.string().regex(/^[1-9][0-9]{0,8}$/) }).strict(),
  }).passthrough(),
}).passthrough();
const credentialSchema = z.object({
  supabaseUrl: z.string().min(1).max(512),
  supabaseServiceRoleKey: z.string().min(20).max(16_384).regex(/^[^\s\u0000-\u001f\u007f]+$/),
}).strict();

export class TenantConnectionFactoryError extends Error {
  constructor() {
    super('Tenant database connection is unavailable or invalid.');
    this.name = 'TenantConnectionFactoryError';
  }
}

export interface TenantSupabaseClientOptions {
  auth: {
    persistSession: false;
    autoRefreshToken: false;
    detectSessionInUrl: false;
  };
}

/** Injectable boundary: production creates a fresh Supabase client; tests return local mocks. */
export type TenantSupabaseClientConstructor = (
  url: string,
  serviceRoleKey: string,
  options: TenantSupabaseClientOptions,
) => Pick<SupabaseClient, 'from' | 'rpc'>;

export interface SupabaseTenantConnectionFactoryDependencies {
  registry: ITenantRegistryRepository;
  credentials: ITenantCredentialResolver;
  constructClient?: TenantSupabaseClientConstructor;
}

interface ScopedRegistryRoute {
  agencyId: string;
  databaseId: string;
  projectUrl: string;
  reference: TenantCredentialReference;
}

function normalizedSupabaseUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 512) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port ||
        url.pathname !== '/' || url.search || url.hash || url.origin !== value ||
        !url.hostname.endsWith('.supabase.co') || url.hostname === 'supabase.co') return null;
    return url.origin;
  } catch { return null; }
}

function validateRecord(record: TenantRegistryRecord | null, agencyId: string): ScopedRegistryRoute | null {
  if (!record || record.agencyId !== agencyId || record.status !== 'active') return null;
  const parsed = routeSchema.safeParse(record.databaseRoute);
  if (!parsed.success || parsed.data.agencyId !== agencyId) return null;
  const projectUrl = normalizedSupabaseUrl(parsed.data.projectUrl);
  if (!projectUrl) return null;
  return {
    agencyId,
    databaseId: parsed.data.databaseId,
    projectUrl,
    reference: parsed.data.credentialReferences.supabaseServiceRoleKey,
  };
}

class ScopedTenantDatabaseClient implements ITenantDatabaseClient {
  readonly agencyId: string;
  readonly from: SupabaseClient['from'];
  readonly rpc: SupabaseClient['rpc'];

  constructor(agencyId: string, client: Pick<SupabaseClient, 'from' | 'rpc'>) {
    this.agencyId = agencyId;
    // Expose only database query operations, never auth/session or raw credential state.
    this.from = client.from.bind(client);
    this.rpc = client.rpc.bind(client);
    Object.freeze(this);
  }
}

/**
 * Revalidates a resolved tenant, obtains that route's matching credential, and
 * constructs a non-cached client that remains bound to that agency's project URL.
 */
export class SupabaseTenantConnectionFactory implements ITenantConnectionFactory {
  private readonly registry: ITenantRegistryRepository;
  private readonly credentials: ITenantCredentialResolver;
  private readonly constructClient: TenantSupabaseClientConstructor;
  /** Weak identity guard detects a mistakenly shared injected client without retaining it. */
  private readonly issuedClients = new WeakSet<object>();

  constructor(dependencies: SupabaseTenantConnectionFactoryDependencies) {
    this.registry = dependencies.registry;
    this.credentials = dependencies.credentials;
    this.constructClient = dependencies.constructClient ?? ((url, key, options) => createClient(url, key, options));
  }

  async getDatabaseClient(context: TenantContext): Promise<ITenantDatabaseClient> {
    try {
      const agencyId = context?.agency?.id;
      if (typeof agencyId !== 'string' || !uuid.safeParse(agencyId).success || context.agency.status !== 'active') {
        throw new TenantConnectionFactoryError();
      }
      const record = await this.registry.findByAgencyId(agencyId);
      const route = validateRecord(record, agencyId);
      if (!route) throw new TenantConnectionFactoryError();

      const resolved = credentialSchema.safeParse(
        await this.credentials.resolveServiceRoleCredentials(context, route.reference),
      );
      if (!resolved.success || normalizedSupabaseUrl(resolved.data.supabaseUrl) !== route.projectUrl) {
        throw new TenantConnectionFactoryError();
      }

      const client = this.constructClient(route.projectUrl, resolved.data.supabaseServiceRoleKey, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      });
      if (!client || typeof client !== 'object' || typeof client.from !== 'function' || typeof client.rpc !== 'function' ||
          this.issuedClients.has(client)) throw new TenantConnectionFactoryError();
      this.issuedClients.add(client);
      return new ScopedTenantDatabaseClient(agencyId, client);
    } catch {
      // Do not preserve underlying causes; Supabase or resolver errors can carry request details.
      throw new TenantConnectionFactoryError();
    }
  }
}

/** Composition helper; no singleton client or credential cache is created. */
export function createSupabaseTenantConnectionFactory(
  registry: ITenantRegistryRepository,
  credentials: ITenantCredentialResolver,
): SupabaseTenantConnectionFactory {
  return new SupabaseTenantConnectionFactory({ registry, credentials });
}
