/** Constructs fresh clients for the single database configured in this deployment. */
import 'server-only';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { AgencyDeploymentDatabaseConfig } from '../../lib/env.ts';
import type { ITenantConnectionFactory, ITenantDatabaseClient, TenantContext } from '../../types/tenant.ts';

export type DeploymentSupabaseClientConstructor = (
  url: string,
  key: string,
  options: { auth: { persistSession: false; autoRefreshToken: false; detectSessionInUrl: false } },
) => Pick<SupabaseClient, 'from' | 'rpc'>;

class ScopedDeploymentClient implements ITenantDatabaseClient {
  readonly agencyId: string;
  readonly from: SupabaseClient['from'];
  readonly rpc: SupabaseClient['rpc'];

  constructor(agencyId: string, client: Pick<SupabaseClient, 'from' | 'rpc'>) {
    this.agencyId = agencyId;
    this.from = client.from.bind(client);
    this.rpc = client.rpc.bind(client);
    Object.freeze(this);
  }
}

export class DeploymentPinnedConnectionFactory implements ITenantConnectionFactory {
  private readonly agencyId: string;
  private readonly database: AgencyDeploymentDatabaseConfig;
  private readonly constructClient: DeploymentSupabaseClientConstructor;
  private readonly issuedClients = new WeakSet<object>();

  constructor(
    agencyId: string,
    database: AgencyDeploymentDatabaseConfig,
    constructClient: DeploymentSupabaseClientConstructor = (url, key, options) => createClient(url, key, options),
  ) {
    this.agencyId = agencyId;
    this.database = database;
    this.constructClient = constructClient;
  }

  async getDatabaseClient(context: TenantContext): Promise<ITenantDatabaseClient> {
    if (context?.agency?.id !== this.agencyId || context.agency.status !== 'active') {
      throw new Error('Deployment agency database is unavailable.');
    }
    try {
      const client = this.constructClient(this.database.supabaseUrl, this.database.serviceRoleKey, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      });
      if (!client || typeof client !== 'object' || typeof client.from !== 'function' || typeof client.rpc !== 'function' || this.issuedClients.has(client)) {
        throw new Error('Deployment agency database is unavailable.');
      }
      this.issuedClients.add(client);
      return new ScopedDeploymentClient(this.agencyId, client);
    } catch {
      throw new Error('Deployment agency database is unavailable.');
    }
  }
}
