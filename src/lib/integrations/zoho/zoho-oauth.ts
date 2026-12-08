import 'server-only';

import crypto from 'node:crypto';
import {
  decodeKeyMaterial,
  getCentralRegistryDatabaseConfig,
  type CentralRegistryDatabaseConfig,
} from '../../env.ts';
import { createSupabaseRestHeaders } from '../../supabase-rest-headers.ts';

// ---------------------------------------------------------------------------
// Constants & Approved Endpoints (.com Data Center)
// ---------------------------------------------------------------------------

export const ZOHO_AUTH_HOST = 'https://accounts.zoho.com' as const;
export const ZOHO_DEFAULT_API_DOMAIN = 'https://www.zohoapis.com' as const;
export const ZOHO_DATA_CENTER = '.com' as const;

/**
 * Minimum required scopes for lead synchronization and organization verification.
 * Requesting offline access (access_type=offline & prompt=consent) guarantees a refresh token.
 */
export const ZOHO_DEFAULT_SCOPES: readonly string[] = [
  'ZohoCRM.modules.leads.CREATE',
  'ZohoCRM.modules.leads.READ',
  'ZohoCRM.org.READ',
] as const;

/** OAuth state expires after 10 minutes. */
export const OAUTH_STATE_MAX_AGE_MS = 10 * 60 * 1000;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ZohoOAuthStatePayload {
  operatorId: string;
  agencyId: string;
  nonce: string;
  createdAt: number;
  expiresAt: number;
}

export interface ZohoAuthUrlOptions {
  clientId: string;
  redirectUri: string;
  state: string;
  scopes?: readonly string[];
  authHost?: string;
}

export interface ZohoTokenExchangeOptions {
  code: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  tokenEndpoint?: string;
  fetcher?: typeof fetch;
}

export interface ZohoTokenSuccessResponse {
  accessToken: string;
  refreshToken: string;
  apiDomain: string;
  tokenType: string;
  expiresIn: number;
}

export type ZohoTokenExchangeResult =
  | { success: true; data: ZohoTokenSuccessResponse }
  | { success: false; error: 'TOKEN_EXCHANGE_FAILED' | 'REFRESH_TOKEN_MISSING' | 'INVALID_API_DOMAIN' };

export interface ZohoOrgDetails {
  id: string;
  companyName: string;
  primaryEmail: string | null;
}

export type ZohoOrgVerificationResult =
  | { success: true; org: ZohoOrgDetails }
  | { success: false; error: 'ORG_VERIFICATION_FAILED' };

export interface ZohoRevocationResult {
  success: boolean;
  error?: 'REVOCATION_FAILED' | 'NETWORK_ERROR' | 'INVALID_TOKEN';
}

// ---------------------------------------------------------------------------
// Durable OAuth State Store Interface & Implementations
// ---------------------------------------------------------------------------

export interface SavePendingOAuthStateParams {
  stateHash: string;
  operatorId: string;
  agencyId: string;
  provider: 'zoho_crm';
  expiresAt: Date;
  now?: number;
}

export interface ConsumeOAuthStateParams {
  stateHash: string;
  operatorId: string;
  agencyId: string;
  provider: 'zoho_crm';
  now?: number;
}

export interface IOAuthStateStore {
  savePendingState(params: SavePendingOAuthStateParams): Promise<void>;
  consumeState(params: ConsumeOAuthStateParams): Promise<boolean>;
}

/**
 * In-memory state store for development and testing.
 * Provides atomic single-use state consumption and expiration checks.
 */
export class InMemoryOAuthStateStore implements IOAuthStateStore {
  private states = new Map<string, {
    operatorId: string;
    agencyId: string;
    provider: string;
    status: 'pending' | 'consumed';
    expiresAt: number;
  }>();

  private pruneExpired(now: number): void {
    for (const [hash, entry] of this.states.entries()) {
      if (entry.expiresAt <= now) {
        this.states.delete(hash);
      }
    }
  }

  async savePendingState(params: SavePendingOAuthStateParams): Promise<void> {
    const now = params.now ?? Date.now();
    this.pruneExpired(now);
    this.states.set(params.stateHash, {
      operatorId: params.operatorId.toLowerCase(),
      agencyId: params.agencyId,
      provider: params.provider,
      status: 'pending',
      expiresAt: params.expiresAt.getTime(),
    });
  }

  async consumeState(params: ConsumeOAuthStateParams): Promise<boolean> {
    const now = params.now ?? Date.now();
    this.pruneExpired(now);
    const entry = this.states.get(params.stateHash);
    if (!entry) {
      return false;
    }
    if (entry.status !== 'pending') {
      return false;
    }
    if (entry.expiresAt <= now) {
      return false;
    }
    if (entry.operatorId.toLowerCase() !== params.operatorId.toLowerCase()) {
      return false;
    }
    if (entry.agencyId !== params.agencyId) {
      return false;
    }
    if (entry.provider !== params.provider) {
      return false;
    }

    entry.status = 'consumed';
    return true;
  }

  clear(): void {
    this.states.clear();
  }
}

/**
 * Central Registry PostgREST state store for durable, multi-instance production environments.
 * Calls the atomic `consume_operator_oauth_state` stored procedure via PostgREST RPC.
 */
export class CentralRegistryOAuthStateStore implements IOAuthStateStore {
  private readonly config: { supabaseUrl: string; serviceRoleKey: string };
  private readonly fetcher: typeof fetch;

  constructor(
    config: { supabaseUrl: string; serviceRoleKey: string },
    fetcher: typeof fetch = fetch
  ) {
    this.config = config;
    this.fetcher = fetcher;
  }

  async savePendingState(params: SavePendingOAuthStateParams): Promise<void> {
    const endpoint = new URL('/rest/v1/operator_oauth_states', this.config.supabaseUrl);
    const response = await this.fetcher(endpoint.toString(), {
      method: 'POST',
      headers: createSupabaseRestHeaders(this.config.serviceRoleKey, {
        'Content-Type': 'application/json',
        Prefer: 'return=minimal',
      }),
      body: JSON.stringify({
        state_hash: params.stateHash,
        operator_id: params.operatorId,
        agency_id: params.agencyId,
        provider: params.provider,
        status: 'pending',
        expires_at: params.expiresAt.toISOString(),
      }),
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
      cache: 'no-store',
    });

    if (!response.ok) {
      throw new Error(`Failed to record pending OAuth state: HTTP ${response.status}`);
    }
  }

  async consumeState(params: ConsumeOAuthStateParams): Promise<boolean> {
    const endpoint = new URL('/rest/v1/rpc/consume_operator_oauth_state', this.config.supabaseUrl);
    const response = await this.fetcher(endpoint.toString(), {
      method: 'POST',
      headers: createSupabaseRestHeaders(this.config.serviceRoleKey, {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      }),
      body: JSON.stringify({
        p_state_hash: params.stateHash,
        p_operator_id: params.operatorId,
        p_agency_id: params.agencyId,
        p_provider: params.provider,
      }),
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
      cache: 'no-store',
    });

    if (!response.ok) {
      return false;
    }

    const result = (await response.json()) as unknown;
    return result === true;
  }
}

/**
 * Single server-only factory for constructing CentralRegistryOAuthStateStore using
 * validated Central Registry PostgREST database credentials.
 * Throws if CENTRAL_REGISTRY_SUPABASE_URL or CENTRAL_REGISTRY_SUPABASE_SERVICE_ROLE_KEY is missing.
 */
export function createCentralRegistryOAuthStateStore(
  config?: CentralRegistryDatabaseConfig,
  fetcher?: typeof fetch
): CentralRegistryOAuthStateStore {
  const resolvedConfig = config ?? getCentralRegistryDatabaseConfig();
  return new CentralRegistryOAuthStateStore(resolvedConfig, fetcher);
}

// ---------------------------------------------------------------------------
// Cryptographic State Generation & Verification
// ---------------------------------------------------------------------------

/**
 * Computes a SHA-256 hash of a state nonce for indexing in durable storage.
 */
export function hashOAuthNonce(nonce: string): string {
  return crypto.createHash('sha256').update(nonce).digest('hex');
}

/**
 * Creates an HMAC-SHA256 signed OAuth state token bound to the operator ID and Demo Agency ID.
 * Persists the pending transaction to the provided durable OAuth state store.
 * Fails closed: an explicit stateStore must be provided; silent in-memory fallback is disabled.
 */
export async function createZohoOAuthState(
  operatorId: string,
  agencyId: string,
  stateSecretMaterial: string,
  stateStore: IOAuthStateStore,
  now = Date.now()
): Promise<string> {
  if (!stateStore) {
    throw new Error('Durable OAuth state store must be provided.');
  }

  const keyBuf = decodeKeyMaterial(stateSecretMaterial);
  if (!keyBuf || keyBuf.length < 32) {
    throw new Error('State secret material is insufficient for OAuth state protection.');
  }

  const nonce = crypto.randomBytes(32).toString('hex');
  const expiresAt = now + OAUTH_STATE_MAX_AGE_MS;
  const payload: ZohoOAuthStatePayload = {
    operatorId: operatorId.toLowerCase(),
    agencyId,
    nonce,
    createdAt: now,
    expiresAt,
  };

  const stateHash = hashOAuthNonce(nonce);
  await stateStore.savePendingState({
    stateHash,
    operatorId: payload.operatorId,
    agencyId: payload.agencyId,
    provider: 'zoho_crm',
    expiresAt: new Date(expiresAt),
    now,
  });

  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = crypto
    .createHmac('sha256', keyBuf)
    .update(payloadB64)
    .digest('base64url');

  return `${payloadB64}.${signature}`;
}

export type ZohoStateValidationResult =
  | { valid: true; payload: ZohoOAuthStatePayload }
  | { valid: false; reason: 'MALFORMED' | 'INVALID_SIGNATURE' | 'EXPIRED' | 'OPERATOR_MISMATCH' | 'AGENCY_MISMATCH' | 'REPLAYED' };

/**
 * Validates and atomically consumes an OAuth state token exactly once.
 * Rejects expired tokens, signature mismatches, wrong operators, wrong agencies, and replayed states.
 * Fails closed: an explicit stateStore must be provided; silent in-memory fallback is disabled.
 */
export async function verifyAndConsumeZohoOAuthState(
  stateString: string,
  expectedOperatorId: string,
  expectedAgencyId: string,
  stateSecretMaterial: string,
  stateStore: IOAuthStateStore,
  now = Date.now()
): Promise<ZohoStateValidationResult> {
  if (!stateStore) {
    throw new Error('Durable OAuth state store must be provided.');
  }

  if (!stateString || typeof stateString !== 'string') {
    return { valid: false, reason: 'MALFORMED' };
  }

  const parts = stateString.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { valid: false, reason: 'MALFORMED' };
  }

  const [payloadB64, signature] = parts;
  const keyBuf = decodeKeyMaterial(stateSecretMaterial);
  if (!keyBuf || keyBuf.length < 32) {
    return { valid: false, reason: 'INVALID_SIGNATURE' };
  }

  const expectedSig = crypto
    .createHmac('sha256', keyBuf)
    .update(payloadB64)
    .digest('base64url');

  // Constant-time signature comparison
  if (
    signature.length !== expectedSig.length ||
    !crypto.timingSafeEqual(Buffer.from(signature, 'utf8'), Buffer.from(expectedSig, 'utf8'))
  ) {
    return { valid: false, reason: 'INVALID_SIGNATURE' };
  }

  let payload: ZohoOAuthStatePayload;
  try {
    const jsonStr = Buffer.from(payloadB64, 'base64url').toString('utf8');
    payload = JSON.parse(jsonStr) as ZohoOAuthStatePayload;
  } catch {
    return { valid: false, reason: 'MALFORMED' };
  }

  if (
    typeof payload.operatorId !== 'string' ||
    typeof payload.agencyId !== 'string' ||
    typeof payload.nonce !== 'string' ||
    typeof payload.createdAt !== 'number' ||
    typeof payload.expiresAt !== 'number'
  ) {
    return { valid: false, reason: 'MALFORMED' };
  }

  // Check expiration
  if (now > payload.expiresAt || now < payload.createdAt) {
    return { valid: false, reason: 'EXPIRED' };
  }

  // Bind to exact operator ID
  if (payload.operatorId.toLowerCase() !== expectedOperatorId.toLowerCase()) {
    return { valid: false, reason: 'OPERATOR_MISMATCH' };
  }

  // Bind to exact agency ID
  if (payload.agencyId !== expectedAgencyId) {
    return { valid: false, reason: 'AGENCY_MISMATCH' };
  }

  // Atomic state consumption in durable store
  const stateHash = hashOAuthNonce(payload.nonce);
  const consumed = await stateStore.consumeState({
    stateHash,
    operatorId: expectedOperatorId,
    agencyId: expectedAgencyId,
    provider: 'zoho_crm',
    now,
  });

  if (!consumed) {
    return { valid: false, reason: 'REPLAYED' };
  }

  return { valid: true, payload };
}

// ---------------------------------------------------------------------------
// Authorization URL Generation
// ---------------------------------------------------------------------------

export function generateZohoAuthUrl(options: ZohoAuthUrlOptions): string {
  const host = options.authHost ?? ZOHO_AUTH_HOST;
  const url = new URL('/oauth/v2/auth', host);

  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', options.clientId);
  url.searchParams.set('scope', (options.scopes ?? ZOHO_DEFAULT_SCOPES).join(','));
  url.searchParams.set('redirect_uri', options.redirectUri);
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  url.searchParams.set('state', options.state);

  return url.toString();
}

// ---------------------------------------------------------------------------
// Endpoint & Domain Validation
// ---------------------------------------------------------------------------

/**
 * Validates that the returned API domain strictly adheres to the approved
 * https://www.zohoapis.com endpoint for the .com data center.
 *
 * Strict requirements:
 * - Protocol must be https:
 * - Hostname must be strictly 'www.zohoapis.com' (no arbitrary subdomains)
 * - Standard HTTPS port only (no custom ports)
 * - No credentials (username / password)
 * - Empty or root path only ('/' or '')
 * - No query parameters or URL fragments
 */
export function validateZohoApiDomain(apiDomain: string): boolean {
  if (!apiDomain || typeof apiDomain !== 'string') return false;
  try {
    const parsed = new URL(apiDomain);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.hostname.toLowerCase() !== 'www.zohoapis.com') return false;
    if (parsed.port !== '' && parsed.port !== '443') return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.pathname !== '/' && parsed.pathname !== '') return false;
    if (parsed.search || parsed.hash) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Validates that the accounts server strictly adheres to https://accounts.zoho.com.
 */
export function validateZohoAccountsServer(accountsServer?: string): boolean {
  if (!accountsServer) return true; // Optional field in responses
  if (typeof accountsServer !== 'string') return false;
  try {
    const parsed = new URL(accountsServer);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.hostname.toLowerCase() !== 'accounts.zoho.com') return false;
    if (parsed.port !== '' && parsed.port !== '443') return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.pathname !== '/' && parsed.pathname !== '') return false;
    if (parsed.search || parsed.hash) return false;
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Server-Side Authorization-Code Exchange
// ---------------------------------------------------------------------------

export async function exchangeZohoAuthCode(
  options: ZohoTokenExchangeOptions
): Promise<ZohoTokenExchangeResult> {
  const endpoint = options.tokenEndpoint ?? `${ZOHO_AUTH_HOST}/oauth/v2/token`;
  const fetcher = options.fetcher ?? fetch;

  const formParams = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: options.clientId,
    client_secret: options.clientSecret,
    redirect_uri: options.redirectUri,
    code: options.code,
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
    return { success: false, error: 'TOKEN_EXCHANGE_FAILED' };
  }

  if (!response.ok) {
    return { success: false, error: 'TOKEN_EXCHANGE_FAILED' };
  }

  let body: Record<string, unknown>;
  try {
    body = (await response.json()) as Record<string, unknown>;
  } catch {
    return { success: false, error: 'TOKEN_EXCHANGE_FAILED' };
  }

  if (body['error'] || typeof body['access_token'] !== 'string') {
    return { success: false, error: 'TOKEN_EXCHANGE_FAILED' };
  }

  // Refresh token is required for offline operation
  const refreshToken = body['refresh_token'];
  if (typeof refreshToken !== 'string' || refreshToken.trim().length === 0) {
    return { success: false, error: 'REFRESH_TOKEN_MISSING' };
  }

  const apiDomain = typeof body['api_domain'] === 'string' ? body['api_domain'] : ZOHO_DEFAULT_API_DOMAIN;
  if (!validateZohoApiDomain(apiDomain)) {
    return { success: false, error: 'INVALID_API_DOMAIN' };
  }

  return {
    success: true,
    data: {
      accessToken: body['access_token'],
      refreshToken,
      apiDomain,
      tokenType: typeof body['token_type'] === 'string' ? body['token_type'] : 'Bearer',
      expiresIn: typeof body['expires_in'] === 'number' ? body['expires_in'] : 3600,
    },
  };
}

// ---------------------------------------------------------------------------
// Connected Organization Verification
// ---------------------------------------------------------------------------

export async function verifyZohoOrganization(
  accessToken: string,
  apiDomain: string,
  fetcher: typeof fetch = fetch
): Promise<ZohoOrgVerificationResult> {
  if (!validateZohoApiDomain(apiDomain)) {
    return { success: false, error: 'ORG_VERIFICATION_FAILED' };
  }

  const orgEndpoint = new URL('/crm/v6/org', apiDomain);

  let response: Response;
  try {
    response = await fetcher(orgEndpoint.toString(), {
      method: 'GET',
      headers: {
        Authorization: `Zoho-oauthtoken ${accessToken}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
      cache: 'no-store',
    });
  } catch {
    return { success: false, error: 'ORG_VERIFICATION_FAILED' };
  }

  if (!response.ok) {
    return { success: false, error: 'ORG_VERIFICATION_FAILED' };
  }

  let body: Record<string, unknown>;
  try {
    body = (await response.json()) as Record<string, unknown>;
  } catch {
    return { success: false, error: 'ORG_VERIFICATION_FAILED' };
  }

  const orgs = body['org'];
  if (!Array.isArray(orgs) || orgs.length === 0) {
    return { success: false, error: 'ORG_VERIFICATION_FAILED' };
  }

  const firstOrg = orgs[0] as Record<string, unknown>;
  if (!firstOrg || typeof firstOrg['id'] !== 'string') {
    return { success: false, error: 'ORG_VERIFICATION_FAILED' };
  }

  return {
    success: true,
    org: {
      id: firstOrg['id'],
      companyName: typeof firstOrg['company_name'] === 'string' ? firstOrg['company_name'] : 'Unknown Organization',
      primaryEmail: typeof firstOrg['primary_email'] === 'string' ? firstOrg['primary_email'] : null,
    },
  };
}

// ---------------------------------------------------------------------------
// Remote Refresh Token Revocation
// ---------------------------------------------------------------------------

/**
 * Revokes an issued Zoho CRM OAuth refresh token on Zoho's authorization servers.
 *
 * Endpoint: POST https://accounts.zoho.com/oauth/v2/token/revoke
 * Form params: token=<refreshToken>
 *
 * Never logs or prints the token value.
 */
export async function revokeZohoRefreshToken(
  refreshToken: string,
  fetcher: typeof fetch = fetch
): Promise<ZohoRevocationResult> {
  if (!refreshToken || typeof refreshToken !== 'string' || refreshToken.trim().length === 0) {
    return { success: false, error: 'INVALID_TOKEN' };
  }

  const endpoint = `${ZOHO_AUTH_HOST}/oauth/v2/token/revoke`;
  const formParams = new URLSearchParams({
    token: refreshToken,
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
    return { success: false, error: 'REVOCATION_FAILED' };
  }

  try {
    const body = (await response.json()) as Record<string, unknown>;
    if (body['status'] === 'success') {
      return { success: true };
    }
    return { success: false, error: 'REVOCATION_FAILED' };
  } catch {
    // If response was 200 without JSON, consider it revoked
    return { success: true };
  }
}
