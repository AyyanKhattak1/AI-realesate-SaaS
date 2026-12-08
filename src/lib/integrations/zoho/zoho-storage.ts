import 'server-only';

import { z } from 'zod';
import type { DemoAgencyDatabaseConfig } from '../../env.ts';
import { createSupabaseRestHeaders } from '../../supabase-rest-headers.ts';
import { encryptCredential, decryptCredential, type VaultContext } from '../../security/credential-vault.ts';
import { revokeZohoRefreshToken } from './zoho-oauth.ts';
import { DEMO_AGENCY_ID } from '../../../modules/demo/demo-agency-identity.ts';
import type { Integration } from '../../../types/database.ts';

// ---------------------------------------------------------------------------
// Schemas & Types
// ---------------------------------------------------------------------------

export interface ZohoSafeStatus {
  connected: boolean;
  status: 'connected' | 'disconnected' | 'not_configured' | 'error';
  orgId: string | null;
  companyName: string | null;
  primaryEmail: string | null;
  apiDomain: string | null;
  dataCenter: string | null;
  connectedAt: string | null;
  scopes: string[];
}

export interface SaveZohoCredentialsInput {
  refreshToken: string;
  clientId: string;
  apiDomain: string;
  orgId: string;
  companyName: string;
  primaryEmail: string | null;
  scopes: readonly string[];
  rawVaultKey: string;
  vaultKeyVersion: string;
  agencyId?: string;
  databaseConfig: DemoAgencyDatabaseConfig;
  fetcher?: typeof fetch;
}

export interface DisconnectZohoOptions {
  databaseConfig: DemoAgencyDatabaseConfig;
  rawVaultKey?: string;
  agencyId?: string;
  fetcher?: typeof fetch;
}

export interface DisconnectZohoResult {
  success: boolean;
  localDisconnected: boolean;
  remoteRevoked: boolean;
  revocationError?: string;
}

const integrationRowSchema = z.object({
  id: z.string().uuid(),
  integration_type: z.literal('zoho_crm'),
  name: z.string(),
  is_enabled: z.boolean(),
  endpoint_url: z.string().nullable(),
  credentials_encrypted: z.string().nullable(),
  encryption_key_version: z.string(),
  credentials_updated_at: z.string(),
  config: z.record(z.string(), z.unknown()),
  last_dispatched_at: z.string().nullable().optional(),
  last_status: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
}).strict();

// ---------------------------------------------------------------------------
// Credential Vault Helpers
// ---------------------------------------------------------------------------

export function encryptZohoCredentials(
  tokens: { refreshToken: string; clientId: string },
  agencyId: string,
  rawVaultKey: string,
  vaultKeyVersion: string
): { success: true; encrypted: string } | { success: false; error: string } {
  const context: VaultContext = {
    agencyId,
    integrationType: 'zoho_crm',
  };

  const result = encryptCredential(
    JSON.stringify({
      refreshToken: tokens.refreshToken,
      clientId: tokens.clientId,
      savedAt: new Date().toISOString(),
    }),
    context,
    rawVaultKey,
    vaultKeyVersion
  );

  if (!result.success) {
    return { success: false, error: result.error };
  }

  return { success: true, encrypted: result.data };
}

export function decryptZohoCredentials(
  encryptedJson: string,
  agencyId: string,
  rawVaultKey: string
): { success: true; data: { refreshToken: string; clientId: string } } | { success: false; error: string } {
  const context: VaultContext = {
    agencyId,
    integrationType: 'zoho_crm',
  };

  const result = decryptCredential(encryptedJson, context, rawVaultKey);
  if (!result.success) {
    return { success: false, error: result.error };
  }

  try {
    const parsed = JSON.parse(result.data) as { refreshToken: string; clientId: string };
    if (typeof parsed.refreshToken !== 'string' || typeof parsed.clientId !== 'string') {
      return { success: false, error: 'MALFORMED_CREDENTIAL_DATA' };
    }
    return { success: true, data: parsed };
  } catch {
    return { success: false, error: 'MALFORMED_CREDENTIAL_DATA' };
  }
}

// ---------------------------------------------------------------------------
// Database Operations (PostgREST)
// ---------------------------------------------------------------------------

export async function getZohoIntegrationRow(
  databaseConfig: DemoAgencyDatabaseConfig,
  fetcher: typeof fetch = fetch
): Promise<Integration | null> {
  const endpoint = new URL('/rest/v1/integrations', databaseConfig.supabaseUrl);
  endpoint.searchParams.set('select', '*');
  endpoint.searchParams.set('integration_type', 'eq.zoho_crm');
  endpoint.searchParams.set('limit', '1');

  let response: Response;
  try {
    response = await fetcher(endpoint.toString(), {
      method: 'GET',
      headers: createSupabaseRestHeaders(databaseConfig.serviceRoleKey, {
        Accept: 'application/json',
      }),
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
      cache: 'no-store',
    });
  } catch {
    return null;
  }

  if (!response.ok) return null;

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return null;
  }

  if (!Array.isArray(body) || body.length === 0) return null;

  const parsed = integrationRowSchema.safeParse(body[0]);
  if (!parsed.success) return null;

  return parsed.data as Integration;
}

/**
 * Returns safe integration status for operators.
 * Never includes credentials, tokens, or encryption keys.
 */
export async function getSafeZohoStatus(
  databaseConfig: DemoAgencyDatabaseConfig,
  fetcher: typeof fetch = fetch
): Promise<ZohoSafeStatus> {
  const row = await getZohoIntegrationRow(databaseConfig, fetcher);
  if (!row) {
    return {
      connected: false,
      status: 'not_configured',
      orgId: null,
      companyName: null,
      primaryEmail: null,
      apiDomain: null,
      dataCenter: null,
      connectedAt: null,
      scopes: [],
    };
  }

  const config = row.config as Record<string, unknown>;
  const isConnected = row.is_enabled && row.credentials_encrypted !== null && row.last_status === 'connected';

  return {
    connected: isConnected,
    status: isConnected ? 'connected' : (row.last_status as ZohoSafeStatus['status']) ?? 'disconnected',
    orgId: typeof config['zoho_org_id'] === 'string' ? config['zoho_org_id'] : null,
    companyName: typeof config['company_name'] === 'string' ? config['company_name'] : null,
    primaryEmail: typeof config['primary_email'] === 'string' ? config['primary_email'] : null,
    apiDomain: typeof config['api_domain'] === 'string' ? config['api_domain'] : row.endpoint_url,
    dataCenter: typeof config['data_center'] === 'string' ? config['data_center'] : '.com',
    connectedAt: row.credentials_updated_at ?? row.updated_at,
    scopes: Array.isArray(config['scopes']) ? (config['scopes'] as string[]) : [],
  };
}

/**
 * Encrypts and persists Zoho CRM credentials and metadata.
 */
export async function saveZohoCredentials(
  input: SaveZohoCredentialsInput
): Promise<{ success: boolean; error?: string }> {
  const agencyId = input.agencyId ?? DEMO_AGENCY_ID;
  const encryptionResult = encryptZohoCredentials(
    { refreshToken: input.refreshToken, clientId: input.clientId },
    agencyId,
    input.rawVaultKey,
    input.vaultKeyVersion
  );

  if (!encryptionResult.success) {
    return { success: false, error: 'CREDENTIAL_ENCRYPTION_FAILED' };
  }

  const fetcher = input.fetcher ?? fetch;
  const now = new Date().toISOString();

  const configPayload = {
    zoho_org_id: input.orgId,
    company_name: input.companyName,
    primary_email: input.primaryEmail,
    api_domain: input.apiDomain,
    data_center: '.com',
    scopes: [...input.scopes],
  };

  const existing = await getZohoIntegrationRow(input.databaseConfig, fetcher);

  if (existing) {
    // Update existing row
    const endpoint = new URL('/rest/v1/integrations', input.databaseConfig.supabaseUrl);
    endpoint.searchParams.set('id', `eq.${existing.id}`);

    try {
      const response = await fetcher(endpoint.toString(), {
        method: 'PATCH',
        headers: createSupabaseRestHeaders(input.databaseConfig.serviceRoleKey, {
          'Content-Type': 'application/json',
          Prefer: 'return=minimal',
        }),
        body: JSON.stringify({
          is_enabled: true,
          endpoint_url: input.apiDomain,
          credentials_encrypted: encryptionResult.encrypted,
          encryption_key_version: input.vaultKeyVersion,
          credentials_updated_at: now,
          config: configPayload,
          last_status: 'connected',
          updated_at: now,
        }),
        signal: AbortSignal.timeout(10_000),
        redirect: 'error',
        cache: 'no-store',
      });

      return { success: response.ok };
    } catch {
      return { success: false, error: 'DATABASE_UPDATE_FAILED' };
    }
  } else {
    // Insert new row
    const endpoint = new URL('/rest/v1/integrations', input.databaseConfig.supabaseUrl);

    try {
      const response = await fetcher(endpoint.toString(), {
        method: 'POST',
        headers: createSupabaseRestHeaders(input.databaseConfig.serviceRoleKey, {
          'Content-Type': 'application/json',
          Prefer: 'return=minimal',
        }),
        body: JSON.stringify({
          integration_type: 'zoho_crm',
          name: 'Zoho CRM',
          is_enabled: true,
          endpoint_url: input.apiDomain,
          credentials_encrypted: encryptionResult.encrypted,
          encryption_key_version: input.vaultKeyVersion,
          credentials_updated_at: now,
          config: configPayload,
          last_status: 'connected',
          created_at: now,
          updated_at: now,
        }),
        signal: AbortSignal.timeout(10_000),
        redirect: 'error',
        cache: 'no-store',
      });

      return { success: response.ok };
    } catch {
      return { success: false, error: 'DATABASE_INSERT_FAILED' };
    }
  }
}

/**
 * Disconnects Zoho CRM.
 * If credentials exist and a vault key is provided, performs remote token revocation
 * on Zoho's authorization servers.
 *
 * Local database cleanup always proceeds even if remote revocation fails (e.g. Zoho outage),
 * ensuring the operator is not locked into a broken connection state.
 */
export async function disconnectZohoIntegration(
  optionsOrDbConfig: DisconnectZohoOptions | DemoAgencyDatabaseConfig,
  legacyFetcher?: typeof fetch
): Promise<DisconnectZohoResult> {
  const options: DisconnectZohoOptions =
    'supabaseUrl' in optionsOrDbConfig
      ? { databaseConfig: optionsOrDbConfig, fetcher: legacyFetcher }
      : optionsOrDbConfig;

  const fetcher = options.fetcher ?? fetch;
  const agencyId = options.agencyId ?? DEMO_AGENCY_ID;

  const existing = await getZohoIntegrationRow(options.databaseConfig, fetcher);
  if (!existing) {
    return { success: true, localDisconnected: true, remoteRevoked: false };
  }

  let remoteRevoked = false;
  let revocationError: string | undefined;

  // If encrypted credentials exist and vault key is provided, attempt remote revocation
  if (existing.credentials_encrypted && options.rawVaultKey) {
    const decResult = decryptZohoCredentials(existing.credentials_encrypted, agencyId, options.rawVaultKey);
    if (decResult.success) {
      const revokeResult = await revokeZohoRefreshToken(decResult.data.refreshToken, fetcher);
      remoteRevoked = revokeResult.success;
      if (!revokeResult.success) {
        revocationError = revokeResult.error;
      }
    } else {
      revocationError = 'DECRYPTION_FAILED';
    }
  }

  // Local database cleanup: clear encrypted credentials, disable integration
  const endpoint = new URL('/rest/v1/integrations', options.databaseConfig.supabaseUrl);
  endpoint.searchParams.set('id', `eq.${existing.id}`);
  const now = new Date().toISOString();

  let response: Response;
  try {
    response = await fetcher(endpoint.toString(), {
      method: 'PATCH',
      headers: createSupabaseRestHeaders(options.databaseConfig.serviceRoleKey, {
        'Content-Type': 'application/json',
        Prefer: 'return=minimal',
      }),
      body: JSON.stringify({
        is_enabled: false,
        credentials_encrypted: null,
        last_status: 'disconnected',
        updated_at: now,
      }),
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
      cache: 'no-store',
    });
  } catch {
    return {
      success: false,
      localDisconnected: false,
      remoteRevoked,
      revocationError: revocationError ?? 'DATABASE_DISCONNECT_FAILED',
    };
  }

  return {
    success: response.ok,
    localDisconnected: response.ok,
    remoteRevoked,
    revocationError,
  };
}
