import 'server-only';

import { z } from 'zod';
import { createSupabaseRestHeaders } from '../../supabase-rest-headers.ts';
import { DEMO_AGENCY_ID } from '../../../modules/demo/demo-agency-identity.ts';
import { getZohoIntegrationRow, decryptZohoCredentials } from './zoho-storage.ts';
import { validateZohoApiDomain, ZOHO_AUTH_HOST, ZOHO_DEFAULT_API_DOMAIN } from './zoho-oauth.ts';
import type { Lead, LeadEvent } from '../../../types/database.ts';
import type { DemoAgencyDatabaseConfig, ZohoOAuthConfig } from '../../env.ts';

// ---------------------------------------------------------------------------
// Schemas & Types
// ---------------------------------------------------------------------------

export interface RefreshZohoTokenInput {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  authHost?: string;
  fetcher?: typeof fetch;
}

export type RefreshZohoTokenResult =
  | { success: true; accessToken: string; apiDomain: string; expiresIn: number }
  | { success: false; error: 'NETWORK_ERROR' | 'INVALID_TOKEN' | 'REFRESH_FAILED'; details?: string };

export interface ZohoLeadPayload {
  Last_Name: string;
  First_Name?: string;
  Email?: string;
  Phone: string;
  Lead_Source: string;
  Description: string;
}

export interface CreateZohoLeadInput {
  accessToken: string;
  apiDomain: string;
  payload: ZohoLeadPayload;
  fetcher?: typeof fetch;
}

export type CreateZohoLeadResult =
  | { success: true; leadId: string; isDuplicate?: boolean }
  | { success: false; error: string; statusCode?: number; retryable: boolean };

export interface SyncLeadToZohoInput {
  leadId: string;
  agencyId?: string;
  databaseConfig: DemoAgencyDatabaseConfig;
  vaultKey: string;
  zohoConfig: ZohoOAuthConfig;
  fetcher?: typeof fetch;
  now?: () => Date;
  skipTokenCache?: boolean;
}

export type SyncLeadToZohoResult =
  | { success: true; externalLeadId: string; alreadySynced: boolean }
  | { success: false; error: string; code: string; retryable: boolean };

export interface ConsentRecord {
  id: string;
  lead_id: string;
  action: 'granted' | 'withdrawn';
  purpose: string;
  contact_channel: string;
  notice_version: string;
  occurred_at: string;
}

const consentRecordSchema = z.object({
  id: z.string().uuid(),
  lead_id: z.string().uuid(),
  action: z.enum(['granted', 'withdrawn']),
  purpose: z.string(),
  contact_channel: z.string(),
  notice_version: z.string(),
  occurred_at: z.string(),
});

const leadEventSchema = z.object({
  id: z.string().uuid(),
  lead_id: z.string().uuid().nullable(),
  conversation_id: z.string().uuid().nullable(),
  event_type: z.string(),
  payload: z.record(z.string(), z.unknown()),
  status: z.enum(['pending', 'processing', 'dispatched', 'failed', 'dead_letter']),
  attempt_count: z.number().int(),
  max_attempts: z.number().int(),
  next_retry_at: z.string(),
  last_error: z.string().nullable(),
  dispatched_at: z.string().nullable(),
  locked_at: z.string().nullable(),
  locked_by: z.string().nullable(),
  lease_timeout_at: z.string().nullable(),
  idempotency_key: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
});

// ---------------------------------------------------------------------------
// 1. Zoho OAuth Access Token Refresh
// ---------------------------------------------------------------------------

/**
 * Refreshes an expired access token using the decrypted Zoho refresh token.
 *
 * Endpoint: POST https://accounts.zoho.com/oauth/v2/token
 * Form params: grant_type=refresh_token, client_id, client_secret, refresh_token
 *
 * Never logs access tokens, refresh tokens, or client secrets.
 */
export async function refreshZohoAccessToken(
  input: RefreshZohoTokenInput
): Promise<RefreshZohoTokenResult> {
  const authHost = input.authHost ?? ZOHO_AUTH_HOST;
  const endpoint = `${authHost}/oauth/v2/token`;
  const fetcher = input.fetcher ?? fetch;

  const formParams = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: input.clientId,
    client_secret: input.clientSecret,
    refresh_token: input.refreshToken,
  });

  let response: Response;
  try {
    response = await fetcher(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: formParams.toString(),
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
      cache: 'no-store',
    });
  } catch {
    return { success: false, error: 'NETWORK_ERROR' };
  }

  if (!response.ok) {
    return { success: false, error: 'REFRESH_FAILED', details: `HTTP ${response.status}` };
  }

  let body: Record<string, unknown>;
  try {
    body = (await response.json()) as Record<string, unknown>;
  } catch {
    return { success: false, error: 'REFRESH_FAILED', details: 'Invalid JSON response from Zoho token endpoint' };
  }

  if (body['error'] || typeof body['access_token'] !== 'string') {
    const errorStr = typeof body['error'] === 'string' ? body['error'] : 'unknown_error';
    if (errorStr === 'invalid_code' || errorStr === 'invalid_token' || errorStr === 'access_denied') {
      return { success: false, error: 'INVALID_TOKEN', details: errorStr };
    }
    return { success: false, error: 'REFRESH_FAILED', details: errorStr };
  }

  const apiDomain = typeof body['api_domain'] === 'string' ? body['api_domain'] : ZOHO_DEFAULT_API_DOMAIN;
  if (!validateZohoApiDomain(apiDomain)) {
    return { success: false, error: 'REFRESH_FAILED', details: 'Invalid api_domain received from Zoho' };
  }

  return {
    success: true,
    accessToken: body['access_token'],
    apiDomain,
    expiresIn: typeof body['expires_in'] === 'number' ? body['expires_in'] : 3600,
  };
}

// ---------------------------------------------------------------------------
// 2. Field Mapping (Assistant Lead -> Zoho CRM Leads Module)
// ---------------------------------------------------------------------------

/**
 * Maps a real estate lead and its verified consent record into a Zoho CRM Lead payload.
 *
 * Zoho CRM Standard Fields:
 * - Last_Name: Mandatory standard field in Zoho CRM.
 * - First_Name: Extracted from full_name if available.
 * - Email: Prospect email address.
 * - Phone: Prospect phone number.
 * - Lead_Source: 'UqabAI Assistant'
 * - Description: Comprehensive structured breakdown of property intent, budget,
 *   locations, timeline, financing, qualification score, and consent verification.
 */
export function mapLeadToZohoPayload(
  lead: Lead,
  consent?: { notice_version?: string; occurred_at?: string }
): ZohoLeadPayload {
  let firstName: string | undefined;
  let lastName = 'Prospective Buyer';

  if (lead.full_name && lead.full_name.trim().length > 0) {
    const parts = lead.full_name.trim().split(/\s+/);
    if (parts.length === 1) {
      lastName = parts[0];
    } else {
      lastName = parts[parts.length - 1];
      firstName = parts.slice(0, -1).join(' ');
    }
  } else if (lead.phone) {
    lastName = `Lead (${lead.phone.slice(-4)})`;
  }

  // Build structured, human-readable Description for real estate agents
  const descLines: string[] = ['=== UqabAI Real Estate Lead ==='];

  if (lead.intent) {
    descLines.push(`• Intent: ${lead.intent.toUpperCase()}`);
  }

  if (lead.budget_min !== null || lead.budget_max !== null) {
    const currency = lead.currency ?? 'AED';
    const minStr = lead.budget_min !== null ? Number(lead.budget_min).toLocaleString() : '0';
    const maxStr = lead.budget_max !== null ? Number(lead.budget_max).toLocaleString() : 'Open';
    descLines.push(`• Budget Range: ${currency} ${minStr} - ${maxStr}`);
  }

  if (lead.target_locations && lead.target_locations.length > 0) {
    descLines.push(`• Preferred Locations: ${lead.target_locations.join(', ')}`);
  }

  if (lead.target_property_types && lead.target_property_types.length > 0) {
    descLines.push(`• Property Types: ${lead.target_property_types.join(', ')}`);
  }

  if (lead.bedrooms_preference !== null) {
    descLines.push(`• Bedrooms Preference: ${lead.bedrooms_preference}`);
  }

  if (lead.timeline) {
    descLines.push(`• Move-in Timeline: ${lead.timeline}`);
  }

  if (lead.financing_status) {
    descLines.push(`• Financing Status: ${lead.financing_status}`);
  }

  if (lead.preferred_contact_channel) {
    descLines.push(`• Preferred Contact Channel: ${lead.preferred_contact_channel}`);
  }

  descLines.push(`• Qualification: ${lead.qualification_status} (Score: ${lead.qualification_score ?? 0}/100)`);

  if (lead.qualification_notes) {
    descLines.push(`• Qualification Notes: ${lead.qualification_notes}`);
  }

  if (consent?.notice_version) {
    descLines.push(`• Consent Verified: Notice ${consent.notice_version} (Granted: ${consent.occurred_at ?? 'confirmed'})`);
  }

  return {
    Last_Name: lastName,
    First_Name: firstName,
    Email: lead.email ?? undefined,
    Phone: lead.phone ?? '',
    Lead_Source: 'UqabAI Assistant',
    Description: descLines.join('\n'),
  };
}

// ---------------------------------------------------------------------------
// 3. Consent Enforcement Check
// ---------------------------------------------------------------------------

/**
 * Strictly verifies that the lead has an explicit, unwithdrawn contact consent record.
 * Refuses external transmission if consent was never granted or was withdrawn.
 */
export async function verifyLeadContactConsent(
  leadId: string,
  databaseConfig: DemoAgencyDatabaseConfig,
  fetcher: typeof fetch = fetch
): Promise<{ consentGranted: boolean; consentRecord?: ConsentRecord }> {
  const endpoint = new URL('/rest/v1/lead_contact_consent_events', databaseConfig.supabaseUrl);
  endpoint.searchParams.set('lead_id', `eq.${leadId}`);
  endpoint.searchParams.set('purpose', 'eq.property_enquiry_follow_up');
  endpoint.searchParams.set('order', 'occurred_at.desc');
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
    return { consentGranted: false };
  }

  if (!response.ok) return { consentGranted: false };

  let rows: unknown;
  try {
    rows = await response.json();
  } catch {
    return { consentGranted: false };
  }

  if (!Array.isArray(rows) || rows.length === 0) {
    return { consentGranted: false };
  }

  const parsed = consentRecordSchema.safeParse(rows[0]);
  if (!parsed.success) return { consentGranted: false };

  if (parsed.data.action !== 'granted') {
    return { consentGranted: false };
  }

  return { consentGranted: true, consentRecord: parsed.data };
}

// ---------------------------------------------------------------------------
// 4. Zoho CRM Leads API Client
// ---------------------------------------------------------------------------

/**
 * Creates or de-duplicates a lead in Zoho CRM Leads module.
 *
 * Endpoint: POST {api_domain}/crm/v6/Leads
 * Handles duplicate detection, auth errors, and rate limits.
 */
export async function createZohoLead(
  input: CreateZohoLeadInput
): Promise<CreateZohoLeadResult> {
  const endpoint = new URL('/crm/v6/Leads', input.apiDomain);
  const fetcher = input.fetcher ?? fetch;

  const leadRecord: Record<string, unknown> = {
    Last_Name: input.payload.Last_Name,
    Phone: input.payload.Phone,
    Description: input.payload.Description,
  };

  if (input.payload.Lead_Source) {
    leadRecord['Lead_Source'] = input.payload.Lead_Source;
  }
  if (input.payload.First_Name) {
    leadRecord['First_Name'] = input.payload.First_Name;
  }
  if (input.payload.Email) {
    leadRecord['Email'] = input.payload.Email;
  }

  const requestBody = {
    data: [leadRecord],
    duplicate_check_fields: ['Email', 'Phone'],
    trigger: ['approval', 'workflow', 'blueprint'],
  };

  let response: Response;
  try {
    response = await fetcher(endpoint.toString(), {
      method: 'POST',
      headers: {
        Authorization: `Zoho-oauthtoken ${input.accessToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(requestBody),
      signal: AbortSignal.timeout(15_000),
      redirect: 'error',
      cache: 'no-store',
    });
  } catch {
    return { success: false, error: 'NETWORK_TIMEOUT', retryable: true };
  }

  if (response.status === 429) {
    return { success: false, error: 'RATE_LIMITED', statusCode: 429, retryable: true };
  }

  if (response.status === 401) {
    return { success: false, error: 'AUTH_EXPIRED', statusCode: 401, retryable: true };
  }

  let body: Record<string, unknown>;
  try {
    body = (await response.json()) as Record<string, unknown>;
  } catch {
    return { success: false, error: `HTTP_${response.status}`, statusCode: response.status, retryable: response.status >= 500 };
  }

  const dataArr = body['data'];
  if (!Array.isArray(dataArr) || dataArr.length === 0) {
    return { success: false, error: 'EMPTY_CRM_RESPONSE', retryable: true };
  }

  const firstResult = dataArr[0] as Record<string, unknown>;
  const status = typeof firstResult['status'] === 'string' ? firstResult['status'] : '';
  const code = typeof firstResult['code'] === 'string' ? firstResult['code'] : '';
  const details = (firstResult['details'] as Record<string, unknown>) ?? {};

  // Case 1: Successfully created
  if (status === 'success' || code === 'SUCCESS') {
    const leadId = typeof details['id'] === 'string' ? details['id'] : null;
    if (!leadId) {
      return { success: false, error: 'MISSING_LEAD_ID_IN_RESPONSE', retryable: false };
    }
    return { success: true, leadId, isDuplicate: false };
  }

  // Case 2: Existing duplicate found in Zoho CRM
  if (code === 'DUPLICATE_DATA') {
    const leadId = typeof details['id'] === 'string' ? details['id'] : null;
    if (leadId) {
      return { success: true, leadId, isDuplicate: true };
    }
  }

  // Case 3: Picklist rejection fallback for Lead_Source (retries once omitting Lead_Source)
  const isPicklistRejection =
    code === 'INVALID_DATA' &&
    (details['api_name'] === 'Lead_Source' ||
      String(firstResult['message'] ?? '').toLowerCase().includes('lead_source'));

  if (isPicklistRejection && input.payload.Lead_Source) {
    return createZohoLead({
      ...input,
      payload: {
        ...input.payload,
        Lead_Source: '',
      },
    });
  }

  const message = typeof firstResult['message'] === 'string' ? firstResult['message'] : code || 'CRM_REJECTED';
  return {
    success: false,
    error: message,
    statusCode: response.status,
    retryable: response.status >= 500,
  };
}

// ---------------------------------------------------------------------------
// 5. Complete End-to-End Lead Synchronizer
// ---------------------------------------------------------------------------

interface CachedZohoToken {
  accessToken: string;
  apiDomain: string;
  expiresAt: number;
}

let activeTokenCache: CachedZohoToken | null = null;

export function clearZohoTokenCache(): void {
  activeTokenCache = null;
}

export interface PersistLeadCrmSyncResultInput {
  leadId: string;
  externalLeadId: string;
  syncedAt: string;
  databaseConfig: DemoAgencyDatabaseConfig;
  fetcher?: typeof fetch;
}

/**
 * Persists the returned external CRM lead ID and sync timestamp.
 * Exclusively invokes the dedicated atomic RPC `record_lead_crm_sync` via PostgREST.
 *
 * Security: Direct table updates on `public.leads` are strictly revoked from service_role.
 * This RPC provides the sole audited write path for integration sync results.
 */
export async function persistLeadCrmSyncResult(
  input: PersistLeadCrmSyncResultInput
): Promise<{ success: boolean; error?: string }> {
  if (!input.leadId || !input.externalLeadId || !input.syncedAt) {
    return { success: false, error: 'INVALID_ARGUMENTS' };
  }

  const fetcher = input.fetcher ?? fetch;
  const rpcUrl = new URL('/rest/v1/rpc/record_lead_crm_sync', input.databaseConfig.supabaseUrl);

  let rpcRes: Response;
  try {
    rpcRes = await fetcher(rpcUrl.toString(), {
      method: 'POST',
      headers: createSupabaseRestHeaders(input.databaseConfig.serviceRoleKey, {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      }),
      body: JSON.stringify({
        p_lead_id: input.leadId,
        p_external_crm_lead_id: input.externalLeadId,
        p_synced_at: input.syncedAt,
      }),
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
      cache: 'no-store',
    });
  } catch {
    return { success: false, error: 'NETWORK_ERROR' };
  }

  if (rpcRes.ok) {
    return { success: true };
  }

  let errorMessage = `HTTP_${rpcRes.status}`;
  try {
    const errorBody = (await rpcRes.json()) as Record<string, unknown>;
    if (typeof errorBody['message'] === 'string' && errorBody['message'].trim().length > 0) {
      errorMessage = errorBody['message'];
    }
  } catch {
    // Non-JSON response or parse error; use HTTP status
  }

  return { success: false, error: errorMessage };
}

/**
 * Synchronizes a qualified assistant lead into Zoho CRM.
 *
 * Guarantees:
 * 1. Idempotency: If `lead.external_crm_lead_id` is already populated, returns immediately.
 * 2. Explicit Consent Check: Verifies contact consent before transmission.
 * 3. Tenant Isolation: Credentials loaded strictly per agency database; AAD bound to agencyId.
 * 4. Token Refresh: Automatically refreshes access tokens before API invocation.
 * 5. Atomic Update: Updates `external_crm_lead_id` and `last_synced_to_crm_at` only upon success.
 * 6. Zero Token Leakage: Never logs or exposes tokens or lead PII.
 */
export async function syncLeadToZohoCRM(
  input: SyncLeadToZohoInput
): Promise<SyncLeadToZohoResult> {
  const agencyId = input.agencyId ?? DEMO_AGENCY_ID;
  const fetcher = input.fetcher ?? fetch;
  const now = input.now ? input.now() : new Date();

  // Step 1: Read local lead record
  const leadEndpoint = new URL('/rest/v1/leads', input.databaseConfig.supabaseUrl);
  leadEndpoint.searchParams.set('id', `eq.${input.leadId}`);
  leadEndpoint.searchParams.set('limit', '1');

  let leadResponse: Response;
  try {
    leadResponse = await fetcher(leadEndpoint.toString(), {
      method: 'GET',
      headers: createSupabaseRestHeaders(input.databaseConfig.serviceRoleKey, {
        Accept: 'application/json',
      }),
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
      cache: 'no-store',
    });
  } catch {
    return { success: false, error: 'Database read failed.', code: 'DATABASE_ERROR', retryable: true };
  }

  if (!leadResponse.ok) {
    return { success: false, error: 'Failed to fetch lead record.', code: 'DATABASE_ERROR', retryable: true };
  }

  let leadRows: unknown;
  try {
    leadRows = await leadResponse.json();
  } catch {
    return { success: false, error: 'Invalid lead response.', code: 'DATABASE_ERROR', retryable: true };
  }

  if (!Array.isArray(leadRows) || leadRows.length === 0) {
    return { success: false, error: 'Lead not found.', code: 'LEAD_NOT_FOUND', retryable: false };
  }

  const lead = leadRows[0] as Lead;

  // Step 2: Idempotency Check — already synced?
  if (lead.external_crm_lead_id && lead.external_crm_lead_id.trim().length > 0) {
    return {
      success: true,
      externalLeadId: lead.external_crm_lead_id,
      alreadySynced: true,
    };
  }

  // Step 3: Explicit Contact Consent Check
  const consentCheck = await verifyLeadContactConsent(input.leadId, input.databaseConfig, fetcher);
  if (!consentCheck.consentGranted) {
    return {
      success: false,
      error: 'Explicit contact consent is required before external CRM transmission.',
      code: 'CONSENT_REQUIRED',
      retryable: false,
    };
  }

  // Step 4: Check Zoho CRM integration status
  const integrationRow = await getZohoIntegrationRow(input.databaseConfig, fetcher);
  if (!integrationRow || !integrationRow.is_enabled || !integrationRow.credentials_encrypted) {
    return {
      success: false,
      error: 'Zoho CRM integration is not configured or is disabled.',
      code: 'INTEGRATION_DISABLED',
      retryable: false,
    };
  }

  // Step 5: Decrypt credentials
  const decResult = decryptZohoCredentials(
    integrationRow.credentials_encrypted,
    agencyId,
    input.vaultKey
  );

  if (!decResult.success) {
    return {
      success: false,
      error: 'Failed to decrypt Zoho CRM credentials.',
      code: 'CREDENTIAL_DECRYPTION_FAILED',
      retryable: false,
    };
  }

  // Step 6: Refresh access token (with in-memory reuse to prevent rate-limiting accounts.zoho.com)
  let accessToken: string;
  let apiDomain: string;

  if (!input.skipTokenCache && activeTokenCache && activeTokenCache.expiresAt > now.getTime() + 60_000) {
    accessToken = activeTokenCache.accessToken;
    apiDomain = activeTokenCache.apiDomain;
  } else {
    const tokenResult = await refreshZohoAccessToken({
      clientId: decResult.data.clientId,
      clientSecret: input.zohoConfig.clientSecret,
      refreshToken: decResult.data.refreshToken,
      authHost: input.zohoConfig.authHost,
      fetcher,
    });

    if (!tokenResult.success) {
      return {
        success: false,
        error: 'Failed to refresh Zoho CRM access token.',
        code: 'TOKEN_REFRESH_FAILED',
        retryable: tokenResult.error !== 'INVALID_TOKEN',
      };
    }

    accessToken = tokenResult.accessToken;
    apiDomain = tokenResult.apiDomain;
    activeTokenCache = {
      accessToken,
      apiDomain,
      expiresAt: now.getTime() + tokenResult.expiresIn * 1000,
    };
  }

  // Step 7: Map lead and transmit to Zoho CRM
  const payload = mapLeadToZohoPayload(lead, consentCheck.consentRecord);
  let createResult = await createZohoLead({
    accessToken,
    apiDomain,
    payload,
    fetcher,
  });

  // Handle transient 401 token expiry retry once
  if (!createResult.success && createResult.error === 'AUTH_EXPIRED') {
    activeTokenCache = null;
    const retryToken = await refreshZohoAccessToken({
      clientId: decResult.data.clientId,
      clientSecret: input.zohoConfig.clientSecret,
      refreshToken: decResult.data.refreshToken,
      authHost: input.zohoConfig.authHost,
      fetcher,
    });
    if (retryToken.success) {
      activeTokenCache = {
        accessToken: retryToken.accessToken,
        apiDomain: retryToken.apiDomain,
        expiresAt: now.getTime() + retryToken.expiresIn * 1000,
      };
      createResult = await createZohoLead({
        accessToken: retryToken.accessToken,
        apiDomain: retryToken.apiDomain,
        payload,
        fetcher,
      });
    }
  }

  if (!createResult.success) {
    return {
      success: false,
      error: createResult.error,
      code: 'CRM_API_ERROR',
      retryable: createResult.retryable,
    };
  }

  // Step 8: Update lead record with Zoho Lead ID and timestamp via dedicated atomic RPC
  const persistResult = await persistLeadCrmSyncResult({
    leadId: input.leadId,
    externalLeadId: createResult.leadId,
    syncedAt: now.toISOString(),
    databaseConfig: input.databaseConfig,
    fetcher,
  });

  if (!persistResult.success) {
    return {
      success: false,
      error: persistResult.error ?? 'Failed to persist external CRM lead ID.',
      code: 'DATABASE_PATCH_FAILED',
      retryable: true,
    };
  }

  return {
    success: true,
    externalLeadId: createResult.leadId,
    alreadySynced: false,
  };
}

// ---------------------------------------------------------------------------
// 6. Outbox Event Queueing & Worker Dispatcher
// ---------------------------------------------------------------------------

export interface EnqueueLeadEventInput {
  leadId: string;
  conversationId: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
  databaseConfig: DemoAgencyDatabaseConfig;
  fetcher?: typeof fetch;
}

/**
 * Enqueues a lead capture event into the `lead_events` outbox table.
 * Uses `Prefer: resolution=ignore-duplicates` on `idempotency_key` to avoid duplicate queue entries.
 */
export async function enqueueLeadEvent(
  input: EnqueueLeadEventInput
): Promise<{ success: boolean; error?: string }> {
  const endpoint = new URL('/rest/v1/lead_events', input.databaseConfig.supabaseUrl);
  const fetcher = input.fetcher ?? fetch;

  try {
    const response = await fetcher(endpoint.toString(), {
      method: 'POST',
      headers: createSupabaseRestHeaders(input.databaseConfig.serviceRoleKey, {
        'Content-Type': 'application/json',
        Prefer: 'resolution=ignore-duplicates,return=minimal',
      }),
      body: JSON.stringify({
        lead_id: input.leadId,
        conversation_id: input.conversationId,
        event_type: 'lead.captured',
        payload: input.payload,
        status: 'pending',
        attempt_count: 0,
        max_attempts: 5,
        idempotency_key: `crm-sync-${input.idempotencyKey}`,
      }),
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
      cache: 'no-store',
    });

    return { success: response.ok };
  } catch {
    return { success: false, error: 'QUEUE_ENQUEUE_FAILED' };
  }
}

export interface ClaimLeadEventsInput {
  databaseConfig: DemoAgencyDatabaseConfig;
  workerId?: string;
  batchSize?: number;
  leaseSeconds?: number;
  fetcher?: typeof fetch;
}

/**
 * Atomically claims eligible `lead_events` rows for processing via the
 * `claim_lead_events` database RPC, which uses `FOR UPDATE SKIP LOCKED`
 * to prevent concurrent workers from claiming the same event.
 *
 * Also recovers abandoned `processing` events whose leases have expired,
 * and dead-letters any whose `max_attempts` are exhausted.
 *
 * Returns the claimed rows — already set to `status = 'processing'` with a
 * bounded worker lease — ready for immediate CRM synchronization.
 */
export async function claimLeadEvents(
  input: ClaimLeadEventsInput
): Promise<LeadEvent[]> {
  const fetcher = input.fetcher ?? fetch;
  const rpcUrl = new URL('/rest/v1/rpc/claim_lead_events', input.databaseConfig.supabaseUrl);

  let response: Response;
  try {
    response = await fetcher(rpcUrl.toString(), {
      method: 'POST',
      headers: createSupabaseRestHeaders(input.databaseConfig.serviceRoleKey, {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      }),
      body: JSON.stringify({
        p_worker_id: input.workerId ?? 'zoho-sync-worker',
        p_batch_size: input.batchSize ?? 10,
        p_lease_seconds: input.leaseSeconds ?? 60,
      }),
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
      cache: 'no-store',
    });
  } catch {
    return [];
  }

  if (!response.ok) return [];

  let rows: unknown;
  try {
    rows = await response.json();
  } catch {
    return [];
  }

  if (!Array.isArray(rows)) return [];

  const events: LeadEvent[] = [];
  for (const row of rows) {
    const parsed = leadEventSchema.safeParse(row);
    if (parsed.success) events.push(parsed.data);
  }
  return events;
}

export interface DispatchPendingEventsInput {
  databaseConfig: DemoAgencyDatabaseConfig;
  vaultKey: string;
  zohoConfig: ZohoOAuthConfig;
  batchSize?: number;
  workerId?: string;
  leaseSeconds?: number;
  agencyId?: string;
  fetcher?: typeof fetch;
  now?: () => Date;
}

export interface DispatchSummary {
  processed: number;
  synced: number;
  failed: number;
  deadLettered: number;
}

/**
 * Dispatches pending lead events from the `lead_events` outbox table.
 *
 * Uses the atomic `claim_lead_events` RPC (FOR UPDATE SKIP LOCKED) to claim
 * a batch of eligible events. Events are set to `status = 'processing'` with a
 * bounded worker lease before this function receives them, eliminating the race
 * condition of the previous GET + unconditional PATCH approach.
 *
 * Recovery of abandoned processing events and dead-lettering of exhausted ones
 * is performed inside the RPC before the claim query runs.
 *
 * On success: marks event `dispatched`, clears lock metadata.
 * On failure: marks event `failed` or `dead_letter`, sets exponential backoff,
 *             clears lock metadata so the lease is released immediately.
 */
export async function dispatchPendingLeadEvents(
  input: DispatchPendingEventsInput
): Promise<DispatchSummary> {
  const fetcher = input.fetcher ?? fetch;
  const now = input.now ? input.now() : new Date();

  // Step 1: Atomically claim a batch of eligible events via the database RPC.
  // Events returned are already in `status = 'processing'` with an active lease.
  const events = await claimLeadEvents({
    databaseConfig: input.databaseConfig,
    workerId: input.workerId ?? 'zoho-sync-worker',
    batchSize: input.batchSize ?? 10,
    leaseSeconds: input.leaseSeconds ?? 60,
    fetcher,
  });

  if (events.length === 0) {
    return { processed: 0, synced: 0, failed: 0, deadLettered: 0 };
  }

  const summary: DispatchSummary = {
    processed: 0,
    synced: 0,
    failed: 0,
    deadLettered: 0,
  };

  for (const event of events) {
    const { lead_id: leadId } = event;
    if (!leadId) continue;

    summary.processed++;
    // attempt_count is already incremented by the claim RPC; use it directly.
    const currentAttempts = event.attempt_count;

    const patchUrl = new URL('/rest/v1/lead_events', input.databaseConfig.supabaseUrl);
    patchUrl.searchParams.set('id', `eq.${event.id}`);

    // Step 2: Attempt CRM synchronization
    const syncResult = await syncLeadToZohoCRM({
      leadId,
      agencyId: input.agencyId,
      databaseConfig: input.databaseConfig,
      vaultKey: input.vaultKey,
      zohoConfig: input.zohoConfig,
      fetcher,
      now: input.now,
    });

    if (syncResult.success) {
      summary.synced++;
      // Mark dispatched and clear lock metadata to release the lease immediately.
      await fetcher(patchUrl.toString(), {
        method: 'PATCH',
        headers: createSupabaseRestHeaders(input.databaseConfig.serviceRoleKey, {
          'Content-Type': 'application/json',
          Prefer: 'return=minimal',
        }),
        body: JSON.stringify({
          status: 'dispatched',
          dispatched_at: now.toISOString(),
          last_error: null,
          locked_at: null,
          locked_by: null,
          lease_timeout_at: null,
          updated_at: now.toISOString(),
        }),
        signal: AbortSignal.timeout(10_000),
        redirect: 'error',
        cache: 'no-store',
      }).catch(() => {});
    } else {
      const isDeadLetter = !syncResult.retryable || currentAttempts >= event.max_attempts;
      if (isDeadLetter) {
        summary.deadLettered++;
      } else {
        summary.failed++;
      }

      // Exponential backoff: attempt_count ^ 3 * 30 seconds
      const backoffSeconds = Math.pow(currentAttempts, 3) * 30;
      const nextRetry = new Date(now.getTime() + backoffSeconds * 1000).toISOString();

      // Mark failed/dead_letter and clear lock metadata to release the lease immediately.
      await fetcher(patchUrl.toString(), {
        method: 'PATCH',
        headers: createSupabaseRestHeaders(input.databaseConfig.serviceRoleKey, {
          'Content-Type': 'application/json',
          Prefer: 'return=minimal',
        }),
        body: JSON.stringify({
          status: isDeadLetter ? 'dead_letter' : 'failed',
          next_retry_at: nextRetry,
          last_error: syncResult.error,
          locked_at: null,
          locked_by: null,
          lease_timeout_at: null,
          updated_at: now.toISOString(),
        }),
        signal: AbortSignal.timeout(10_000),
        redirect: 'error',
        cache: 'no-store',
      }).catch(() => {});
    }
  }

  return summary;
}

