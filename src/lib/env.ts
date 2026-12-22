/**
 * UqabAI Real Estate AI Assistant - Server Environment Configuration & Validation
 *
 * Validates server-side environment variables using Zod.
 * Guaranteed to be server-only: secrets are never bundled into client-side code.
 *
 * Usage: always call getServerEnv() explicitly from server-side code.
 * There is no module-level singleton export to prevent silent client-side access.
 */

import { z } from 'zod';

/**
 * Decodes key material from an explicit encoding prefix (`hex:`, `base64:`, `utf8:`)
 * or an unambiguous raw key representation.
 * Returns the decoded Buffer if it contains at least 32 bytes (256 bits), or null otherwise.
 *
 * Supported Explicit Encodings:
 * 1. `hex:<hex_string>`: Must contain only hex characters with even length (>= 64 hex chars).
 *    Decoded buffer must contain >= 32 bytes.
 *    Malformed or short hex keys are strictly rejected (NEVER reinterpreted as UTF-8).
 * 2. `base64:<base64_string>`: Must contain valid base64 or base64url characters (>= 43 chars).
 *    Decoded buffer must contain >= 32 bytes.
 *    Malformed or short base64 keys are strictly rejected (NEVER reinterpreted as UTF-8).
 * 3. `utf8:<utf8_string>`: Raw string whose UTF-8 byte length is >= 32 bytes.
 *
 * Un-prefixed Fallback (Backward Compatibility):
 * - Pure hex strings (>= 64 chars, even length) are decoded as hex.
 * - Undersized or odd-length hex strings (< 64 chars) are strictly rejected and NOT reinterpreted as UTF-8.
 * - Strings with explicit base64 punctuation (`+`, `/`, `=`) and >= 43 chars are decoded as base64.
 * - General raw UTF-8 strings (non-hex, non-base64) require at least 32 UTF-8 bytes.
 *
 * IMPORTANT SECURITY NOTE:
 * This check verifies the decoded byte length (>= 32 bytes / 256 bits), not mere string length.
 * Meeting the length requirement alone does NOT guarantee cryptographic randomness.
 * Keys MUST be generated using a cryptographically secure random generator (CSRNG), e.g.:
 *   - `openssl rand -hex 32` (produces 64 hex characters = 32 bytes)
 *   - `openssl rand -base64 32` (produces 44 base64 characters = 32 bytes)
 *   - `crypto.randomBytes(32).toString('hex')` (Node.js)
 *
 * Predictable phrases, dictionary words, and repeated patterns must never be used as signing keys.
 */
export function decodeKeyMaterial(key: string): Buffer | null {
  if (!key || typeof key !== 'string') return null;

  // 1. Explicit prefix: hex:
  if (key.startsWith('hex:')) {
    const raw = key.slice(4);
    if (!/^[0-9a-fA-F]+$/.test(raw) || raw.length % 2 !== 0) {
      // Malformed hex encoding: strictly reject, never reinterpret as UTF-8
      return null;
    }
    const buf = Buffer.from(raw, 'hex');
    return buf.length >= 32 ? buf : null;
  }

  // 2. Explicit prefix: base64:
  if (key.startsWith('base64:')) {
    const raw = key.slice(7);
    if (!/^[A-Za-z0-9+/=_-]+$/.test(raw)) {
      // Malformed base64 encoding: strictly reject, never reinterpret as UTF-8
      return null;
    }
    try {
      const isBase64Url = raw.includes('-') || raw.includes('_');
      const buf = Buffer.from(raw, isBase64Url ? 'base64url' : 'base64');
      return buf.length >= 32 ? buf : null;
    } catch {
      return null;
    }
  }

  // 3. Explicit prefix: utf8:
  if (key.startsWith('utf8:')) {
    const raw = key.slice(5);
    const buf = Buffer.from(raw, 'utf8');
    return buf.length >= 32 ? buf : null;
  }

  // 4. Reject unrecognized prefixes (e.g. "binary:...", "random:...")
  if (/^[a-zA-Z0-9_-]+:/.test(key)) {
    return null;
  }

  // 5. Un-prefixed keys (backward compatibility):
  // Pure hex string: 64+ hex characters with even length
  if (/^[0-9a-fA-F]{64,}$/.test(key) && key.length % 2 === 0) {
    const buf = Buffer.from(key, 'hex');
    return buf.length >= 32 ? buf : null;
  }

  // Undersized or malformed hex: if it consists solely of hex characters but is < 64 chars or odd length,
  // do NOT silently reinterpret as UTF-8!
  if (/^[0-9a-fA-F]+$/.test(key)) {
    return null;
  }

  // Explicit base64 punctuation (+, /, =) with 43+ characters
  if (/^[A-Za-z0-9+/=_-]{43,}$/.test(key) && (key.includes('+') || key.includes('/') || key.includes('='))) {
    try {
      const isBase64Url = key.includes('-') || key.includes('_');
      const buf = Buffer.from(key, isBase64Url ? 'base64url' : 'base64');
      return buf.length >= 32 ? buf : null;
    } catch {
      return null;
    }
  }

  // Raw UTF-8 bytes: only for strings that are not hex or base64 candidates
  const utf8Buf = Buffer.from(key, 'utf8');
  if (utf8Buf.length >= 32) {
    return utf8Buf;
  }

  return null;
}

/**
 * Validates that a key contains at least 32 bytes (256 bits) of decoded key material.
 */
export function isValidKeyMaterial(key: string): boolean {
  return decodeKeyMaterial(key) !== null;
}

export interface SessionSigningConfig {
  activeKid: string;
  keys: Record<string, string>;
}

type AppNodeEnv = 'development' | 'production' | 'test';

/** HTTPS is mandatory except for loopback URLs in non-production environments. */
export function isAppUrlValidForEnvironment(nodeEnv: AppNodeEnv, value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:') return true;
    return nodeEnv !== 'production' && url.protocol === 'http:' &&
      (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
  } catch {
    return false;
  }
}

const serverEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),

  // Base public application URL
  APP_URL: z.string().url().default('http://localhost:3000'),

  // Central Registry PostgreSQL TCP connection URI (Port 5432).
  // Optional: not required to start or build the application in the current milestone.
  CENTRAL_REGISTRY_DATABASE_URL: z
    .string()
    .min(1, 'CENTRAL_REGISTRY_DATABASE_URL must not be empty when set')
    .optional(),

  // Central Registry Supabase Auth is used only for internal operator identity.
  CENTRAL_REGISTRY_SUPABASE_URL: z.string().trim().url().refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && !url.username && !url.password &&
        url.pathname === '/' && !url.search && !url.hash;
    } catch {
      return false;
    }
  }, 'CENTRAL_REGISTRY_SUPABASE_URL must be an HTTPS Supabase project URL without credentials or a path').optional(),
  CENTRAL_REGISTRY_SUPABASE_ANON_KEY: z.string().trim().min(1).optional(),
  // Central Registry Supabase Service Role Key for server-side PostgREST operations
  // (e.g. durable OAuth state transactions). Never exposed to browser clients or Supabase Auth.
  CENTRAL_REGISTRY_SUPABASE_SERVICE_ROLE_KEY: z.string().trim().min(1).optional(),
  // Deployment-local enforcement database credentials. Server-only; this is
  // the dedicated agency database that hosts atomic rate-limit/quota RPCs.
  AGENCY_DEPLOYMENT_SUPABASE_URL: z.string().trim().url().refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && !url.username && !url.password &&
        url.pathname === '/' && !url.search && !url.hash &&
        /^[a-z0-9]{20}\.supabase\.co$/.test(url.hostname);
    } catch { return false; }
  }, 'AGENCY_DEPLOYMENT_SUPABASE_URL must be a valid HTTPS Supabase project URL').optional(),
  AGENCY_DEPLOYMENT_SUPABASE_SERVICE_ROLE_KEY: z.string().trim().min(1).optional(),
  // Deployment-pinned tenant identity and policy. These values are server-only;
  // the embed token is a public routing identifier, never a database credential.
  AGENCY_DEPLOYMENT_AGENCY_ID: z.string().uuid().optional(),
  AGENCY_DEPLOYMENT_EMBED_TOKEN: z.string().trim().min(8).max(128).optional(),
  AGENCY_DEPLOYMENT_VERIFIED_DOMAINS_JSON: z.string().min(1).optional(),
  AGENCY_DEPLOYMENT_STATUS: z.enum(['active', 'suspended', 'revoked', 'pending_setup']).optional(),
  AGENCY_DEPLOYMENT_RATE_LIMIT_RPM: z.string().regex(/^[1-9][0-9]{0,6}$/).transform(Number).refine((value) => value <= 1_000_000).optional(),
  AGENCY_DEPLOYMENT_MONTHLY_MESSAGE_QUOTA: z.string().regex(/^(0|[1-9][0-9]{0,8})$/).transform(Number).optional(),
  AGENCY_DEPLOYMENT_SLUG: z.string().trim().min(1).max(120).optional(),
  AGENCY_DEPLOYMENT_NAME: z.string().trim().min(1).max(255).optional(),
  AGENCY_DEPLOYMENT_TIMEZONE: z.string().trim().min(1).max(100).optional(),
  UQABAI_OPERATOR_USER_IDS: z.string().optional(),

  // Fixed Demo Agency PostgREST credentials. These remain server-only and are
  // required only when the explicitly opt-in demo database path is enabled.
  DEMO_AGENCY_SUPABASE_URL: z.string().trim().url().refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && !url.username && !url.password &&
        url.pathname === '/' && !url.search && !url.hash;
    } catch {
      return false;
    }
  }, 'DEMO_AGENCY_SUPABASE_URL must be an HTTPS Supabase project URL without credentials or a path')
    .optional(),
  DEMO_AGENCY_SUPABASE_SERVICE_ROLE_KEY: z.string().trim().min(1).optional(),
  DEMO_MODE_ENABLED: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),

  // Master encryption key for the agency credentials vault (AES-256-GCM, exactly 32 decoded bytes).
  // Optional: not required until the credential vault is used at runtime.
  // Must decode to exactly 32 bytes via decodeKeyMaterial() (hex:, base64:, or utf8: prefix).
  // Generate: openssl rand -hex 32  →  set as  hex:<64-hex-chars>
  TENANT_VAULT_ENCRYPTION_KEY: z.string().min(1).optional(),

  // Active key version tag for the vault (e.g. 'v1'). Stored in the ciphertext envelope.
  // Increment to 'v2' etc. when rotating keys; keep old entry in a key map for decryption.
  TENANT_VAULT_KEY_VERSION: z.string().default('v1'),

  // Independent keyring for credentials stored in the Central Tenant Registry.
  // Never reuse legacy integration vault key.
  TENANT_DATABASE_CREDENTIAL_KEYRING_JSON: z.string().min(1).optional(),

  // Dedicated HMAC key for pseudonymizing distributed rate-limit bucket identifiers.
  DISTRIBUTED_RATE_LIMIT_HMAC_KEY: z.string().min(1).optional(),

  // Legacy provider configuration retained for compatibility with existing code.
  AI_PROVIDER_API_KEY: z.string().optional(),
  AI_MODEL_NAME: z.string().default('gemini-2.5-flash'),
  // Active AI provider — Gemini is the only supported provider.
  AI_PROVIDER: z
    .preprocess(
      (val) => (typeof val === 'string' && val.trim() ? val.trim().toLowerCase() : val === '' ? undefined : val),
      z.enum(['gemini']).default('gemini')
    ),

  // Google Gemini credentials are server-only and optional until its provider is used.
  GEMINI_API_KEY: z.string().trim().min(1).optional(),
  GEMINI_MODEL: z.string().trim().min(1).default('gemini-2.5-flash'),

  // Zoho CRM OAuth credentials (server-only, required when initiating Zoho integration)
  ZOHO_CLIENT_ID: z.string().trim().min(1).optional(),
  ZOHO_CLIENT_SECRET: z.string().trim().min(1).optional(),
  // Dedicated secret for HMAC-SHA256 signing of OAuth state tokens (must decode to >= 32 bytes)
  ZOHO_OAUTH_STATE_SECRET: z.string().trim().min(1).optional(),

  // Resend transactional email provider. Server-only; validated for presence and
  // format by the integration when email delivery is enabled.
  RESEND_API_KEY: z.string().optional(),
  RESEND_FROM_EMAIL: z.string().optional(),

  // Rate limiting default (requests per minute per client IP).
  RATE_LIMIT_PER_MINUTE: z
    .string()
    .transform((val) => parseInt(val, 10))
    .pipe(z.number().positive())
    .default(60),

  // Session Token HMAC signing configuration (build-safe optional in base schema;
  // strictly required at runtime in production by getSessionSigningConfig).
  SESSION_ACTIVE_KID: z.string().min(1).optional(),
  SESSION_SIGNING_KEYS: z.string().min(1).optional(),

  // Secret for securing scheduled internal cron endpoints (e.g. Vercel Cron).
  // Server-only. Must be at least 32 characters.
  CRON_SECRET: z.string().trim().min(32, 'CRON_SECRET must be at least 32 characters').optional(),
}).superRefine((env, ctx) => {
  if (!isAppUrlValidForEnvironment(env.NODE_ENV, env.APP_URL)) {
    ctx.addIssue({
      code: 'custom',
      path: ['APP_URL'],
      message: 'APP_URL must use HTTPS, except HTTP localhost or 127.0.0.1 in non-production environments.',
    });
  }

  if (!env.DEMO_MODE_ENABLED) return;
  if (!env.DEMO_AGENCY_SUPABASE_URL) {
    ctx.addIssue({ code: 'custom', path: ['DEMO_AGENCY_SUPABASE_URL'], message: 'is required when DEMO_MODE_ENABLED is true' });
  }
  if (!env.DEMO_AGENCY_SUPABASE_SERVICE_ROLE_KEY) {
    ctx.addIssue({ code: 'custom', path: ['DEMO_AGENCY_SUPABASE_SERVICE_ROLE_KEY'], message: 'is required when DEMO_MODE_ENABLED is true' });
  }
});

export type ServerEnv = z.infer<typeof serverEnvSchema>;

export interface DemoAgencyDatabaseConfig {
  supabaseUrl: string;
  serviceRoleKey: string;
}

export interface CentralRegistryAuthConfig {
  supabaseUrl: string;
  anonKey: string;
  appUrl: string;
  isProduction: boolean;
  operatorUserIds: string;
}

export interface CentralRegistryDatabaseConfig {
  supabaseUrl: string;
  serviceRoleKey: string;
}

export type AgencyDeploymentConfigurationFailureCategory = 'missing_configuration' | 'invalid_configuration';

export class AgencyDeploymentConfigurationError extends Error {
  readonly category: AgencyDeploymentConfigurationFailureCategory;

  constructor(category: AgencyDeploymentConfigurationFailureCategory) {
    super('Agency deployment configuration is unavailable or invalid.');
    this.name = 'AgencyDeploymentConfigurationError';
    this.category = category;
  }
}

export interface AgencyDeploymentDatabaseConfig {
  supabaseUrl: string;
  serviceRoleKey: string;
}

export interface AgencyDeploymentTenantConfig {
  agencyId: string;
  embedToken: string;
  verifiedDomains: string[];
  status: 'active' | 'suspended' | 'revoked' | 'pending_setup';
  rateLimitRpm: number;
  monthlyMessageQuota: number;
  slug: string;
  name: string;
  timezone: string;
}

/** Reads only validated, server-side values that pin this deployment to one agency. */
export function getAgencyDeploymentTenantConfig(env?: ServerEnv): AgencyDeploymentTenantConfig {
  const currentEnv = env ?? getServerEnv();
  const agencyId = currentEnv.AGENCY_DEPLOYMENT_AGENCY_ID;
  const embedToken = currentEnv.AGENCY_DEPLOYMENT_EMBED_TOKEN;
  const domainsJson = currentEnv.AGENCY_DEPLOYMENT_VERIFIED_DOMAINS_JSON;
  const status = currentEnv.AGENCY_DEPLOYMENT_STATUS;
  const rateLimitRpm = currentEnv.AGENCY_DEPLOYMENT_RATE_LIMIT_RPM;
  const monthlyMessageQuota = currentEnv.AGENCY_DEPLOYMENT_MONTHLY_MESSAGE_QUOTA;
  const slug = currentEnv.AGENCY_DEPLOYMENT_SLUG;
  const name = currentEnv.AGENCY_DEPLOYMENT_NAME;
  const timezone = currentEnv.AGENCY_DEPLOYMENT_TIMEZONE;
  if (!agencyId || !embedToken || !domainsJson || !status || !rateLimitRpm ||
      monthlyMessageQuota === undefined || !slug || !name || !timezone) {
    throw new AgencyDeploymentConfigurationError('missing_configuration');
  }
  let domains: unknown;
  try { domains = JSON.parse(domainsJson) as unknown; }
  catch { throw new AgencyDeploymentConfigurationError('invalid_configuration'); }
  if (!Array.isArray(domains) || domains.length < 1 || domains.length > 100 ||
      domains.some((domain) => typeof domain !== 'string' || domain.length > 253 ||
        !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(domain))) {
    throw new AgencyDeploymentConfigurationError('invalid_configuration');
  }
  if (timezone !== 'UTC' && !Intl.supportedValuesOf('timeZone').includes(timezone)) {
    throw new AgencyDeploymentConfigurationError('invalid_configuration');
  }
  return {
    agencyId: agencyId.toLowerCase(),
    embedToken,
    verifiedDomains: [...domains] as string[],
    status,
    rateLimitRpm,
    monthlyMessageQuota,
    slug,
    name,
    timezone,
  };
}

/**
 * Resolves server-only Central Registry PostgREST database configuration.
 *
 * Guaranteed to be server-only: the service-role key is never exposed to browser clients.
 * Throws if CENTRAL_REGISTRY_SUPABASE_URL or CENTRAL_REGISTRY_SUPABASE_SERVICE_ROLE_KEY is missing.
 */
export function getCentralRegistryDatabaseConfig(env?: ServerEnv): CentralRegistryDatabaseConfig {
  const currentEnv = env ?? getServerEnv();
  const supabaseUrl = currentEnv.CENTRAL_REGISTRY_SUPABASE_URL;
  const serviceRoleKey = currentEnv.CENTRAL_REGISTRY_SUPABASE_SERVICE_ROLE_KEY;

  if (!supabaseUrl || !serviceRoleKey || !serviceRoleKey.trim()) {
    throw new Error(
      'Central Registry database is not configured: CENTRAL_REGISTRY_SUPABASE_URL and CENTRAL_REGISTRY_SUPABASE_SERVICE_ROLE_KEY must be set.'
    );
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(supabaseUrl);
  } catch {
    throw new Error('Central Registry database configuration is invalid: URL could not be parsed.');
  }

  if (
    parsedUrl.protocol !== 'https:' ||
    parsedUrl.username ||
    parsedUrl.password ||
    parsedUrl.pathname !== '/' ||
    parsedUrl.search ||
    parsedUrl.hash
  ) {
    throw new Error('Central Registry database configuration is invalid: URL must be an HTTPS root project URL without path.');
  }

  return {
    supabaseUrl: parsedUrl.origin,
    serviceRoleKey: serviceRoleKey.trim(),
  };
}

/** Resolves the server-only database used by this deployment's enforcement RPCs. */
export function getAgencyDeploymentDatabaseConfig(env?: ServerEnv): AgencyDeploymentDatabaseConfig {
  const currentEnv = env ?? getServerEnv();
  const supabaseUrl = currentEnv.AGENCY_DEPLOYMENT_SUPABASE_URL;
  const serviceRoleKey = currentEnv.AGENCY_DEPLOYMENT_SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRoleKey?.trim()) {
    throw new AgencyDeploymentConfigurationError('missing_configuration');
  }
  let parsedUrl: URL;
  try { parsedUrl = new URL(supabaseUrl); }
  catch { throw new AgencyDeploymentConfigurationError('invalid_configuration'); }
  if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password || parsedUrl.port ||
      parsedUrl.pathname !== '/' || parsedUrl.search || parsedUrl.hash ||
      !/^[a-z0-9]{20}\.supabase\.co$/.test(parsedUrl.hostname)) {
    throw new AgencyDeploymentConfigurationError('invalid_configuration');
  }
  return { supabaseUrl: parsedUrl.origin, serviceRoleKey: serviceRoleKey.trim() };
}

/** Resolves server-only Central Registry Auth configuration; no service-role key is used. */
export function getCentralRegistryAuthConfig(): CentralRegistryAuthConfig {
  const env = getServerEnv();
  const supabaseUrl = env.CENTRAL_REGISTRY_SUPABASE_URL;
  const anonKey = env.CENTRAL_REGISTRY_SUPABASE_ANON_KEY;
  const operatorUserIds = env.UQABAI_OPERATOR_USER_IDS;

  if (!supabaseUrl || !anonKey || !operatorUserIds?.trim()) {
    throw new Error('Internal operator authentication is not configured.');
  }

  const appUrl = new URL(env.APP_URL);
  if (env.NODE_ENV === 'production' && appUrl.protocol !== 'https:') {
    throw new Error('Internal operator authentication requires an HTTPS production APP_URL.');
  }

  return {
    supabaseUrl,
    anonKey,
    appUrl: appUrl.origin,
    isProduction: env.NODE_ENV === 'production',
    operatorUserIds,
  };
}

/** Returns null when the isolated fixed-agency demo path is disabled. */
export function resolveDemoAgencyDatabaseConfig(
  enabled: boolean,
  supabaseUrl?: string,
  serviceRoleKey?: string
): DemoAgencyDatabaseConfig | null {
  if (!enabled) return null;
  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error('Demo Agency database configuration is incomplete.');
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(supabaseUrl);
  } catch {
    throw new Error('Demo Agency database configuration is invalid.');
  }
  if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password ||
      parsedUrl.pathname !== '/' || parsedUrl.search || parsedUrl.hash || !serviceRoleKey.trim()) {
    throw new Error('Demo Agency database configuration is invalid.');
  }
  return { supabaseUrl: parsedUrl.origin, serviceRoleKey: serviceRoleKey.trim() };
}

/** Resolves fixed demo database credentials without exposing them to callers' clients. */
export function getDemoAgencyDatabaseConfig(): DemoAgencyDatabaseConfig | null {
  const env = getServerEnv();
  return resolveDemoAgencyDatabaseConfig(
    env.DEMO_MODE_ENABLED,
    env.DEMO_AGENCY_SUPABASE_URL,
    env.DEMO_AGENCY_SUPABASE_SERVICE_ROLE_KEY
  );
}

// ---------------------------------------------------------------------------
// Tenant Credential Vault
// ---------------------------------------------------------------------------

export interface VaultEncryptionConfig {
  /** Raw key string — callers pass this directly to encryptCredential / decryptCredential. */
  rawKey: string;
  /** Version tag stored in ciphertext envelopes (e.g. 'v1'). */
  keyVersion: string;
}

/**
 * Resolves the tenant credential vault encryption configuration.
 *
 * Validates that TENANT_VAULT_ENCRYPTION_KEY decodes to exactly 32 bytes
 * using the shared `decodeKeyMaterial()` logic.
 *
 * Throws if:
 * - TENANT_VAULT_ENCRYPTION_KEY is absent or empty.
 * - The key fails decoding or is below 32 bytes.
 * - In production, always throws when the key is missing.
 *
 * Keys are never logged or included in error messages.
 */
export function getVaultEncryptionConfig(): VaultEncryptionConfig {
  const env = getServerEnv();
  const rawKey = env.TENANT_VAULT_ENCRYPTION_KEY;

  if (!rawKey || rawKey.trim().length === 0) {
    throw new Error(
      'Credential vault is not configured: TENANT_VAULT_ENCRYPTION_KEY must be set.'
    );
  }

  // Validate that the key decodes to exactly 32 bytes.
  // Keys longer than 32 bytes are rejected — not truncated — so that the stored
  // key string unambiguously represents the effective key material used by AES-256-GCM.
  // Keys shorter than 32 bytes are also rejected (insufficient entropy for AES-256).
  const decoded = decodeKeyMaterial(rawKey);
  if (!decoded || decoded.length !== 32) {
    throw new Error(
      'Credential vault key is invalid: TENANT_VAULT_ENCRYPTION_KEY must decode to ' +
      'exactly 32 bytes (256 bits). ' +
      (decoded && decoded.length > 32
        ? `Key decoded to ${decoded.length} bytes; truncation is not allowed — re-encode to exactly 32 bytes. `
        : '') +
      'Generate a correct key: openssl rand -hex 32  →  set as: hex:<64 hex chars>'
    );
  }

  return {
    rawKey,
    keyVersion: env.TENANT_VAULT_KEY_VERSION,
  };
}

// ---------------------------------------------------------------------------
// Zoho CRM OAuth Configuration
// ---------------------------------------------------------------------------

export interface ZohoOAuthConfig {
  clientId: string;
  clientSecret: string;
  stateSecret: string;
  redirectUri: string;
  authHost: string;
  apiDomain: string;
}

/**
 * Resolves server-only Zoho CRM OAuth configuration.
 *
 * Invariant: Credentials remain strictly server-side.
 * Throws if ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET, or ZOHO_OAUTH_STATE_SECRET is missing or invalid.
 */
export function getZohoOAuthConfig(env?: ServerEnv): ZohoOAuthConfig {
  const currentEnv = env ?? getServerEnv();
  const clientId = currentEnv.ZOHO_CLIENT_ID;
  const clientSecret = currentEnv.ZOHO_CLIENT_SECRET;
  const stateSecret = currentEnv.ZOHO_OAUTH_STATE_SECRET;

  if (!clientId || !clientSecret) {
    throw new Error('Zoho CRM OAuth is not configured: ZOHO_CLIENT_ID and ZOHO_CLIENT_SECRET must be set.');
  }

  if (!stateSecret || stateSecret.trim().length === 0) {
    throw new Error('Zoho CRM OAuth is not configured: ZOHO_OAUTH_STATE_SECRET must be set.');
  }

  const decodedStateSecret = decodeKeyMaterial(stateSecret);
  if (!decodedStateSecret || decodedStateSecret.length < 32) {
    throw new Error(
      'ZOHO_OAUTH_STATE_SECRET is invalid: must decode to at least 32 bytes (256 bits). ' +
      'Generate with: openssl rand -hex 32  →  set as: hex:<64 hex chars>'
    );
  }

  const appUrl = new URL(currentEnv.APP_URL);
  const redirectUri = new URL('/api/admin/integrations/zoho/callback', appUrl.origin).toString();

  return {
    clientId,
    clientSecret,
    stateSecret,
    redirectUri,
    authHost: 'https://accounts.zoho.com',
    apiDomain: 'https://www.zohoapis.com',
  };
}

/**
 * Resolves the server-only secret used to authenticate scheduled cron invocations.
 * Throws if CRON_SECRET is not configured or is under 32 characters.
 */
export function getCronSecret(env?: ServerEnv): string {
  const currentEnv = env ?? getServerEnv();
  const secret = currentEnv.CRON_SECRET;
  if (!secret || !secret.trim() || secret.trim().length < 32) {
    throw new Error('CRON_SECRET is not configured or is under 32 characters.');
  }
  return secret.trim();
}

/**
 * Parses and validates server-side environment variables on every call
 * (result is cached in memory after the first successful parse).
 *
 * Must only be called from server-side code (API routes, server components,
 * middleware). Throws immediately if called from a browser context.
 */
let cachedEnv: ServerEnv | null = null;

export function getServerEnv(): ServerEnv {
  if (typeof window !== 'undefined') {
    throw new Error(
      'Security Violation: getServerEnv() was called from client-side code. ' +
        'Server environment variables containing secrets must never be accessed in the browser.'
    );
  }

  if (cachedEnv) {
    return cachedEnv;
  }

  const parsed = serverEnvSchema.safeParse(process.env);

  if (!parsed.success) {
    console.error('Invalid server environment configuration:');
    for (const issue of parsed.error.issues) {
      console.error(` - ${issue.path.join('.')}: ${issue.message}`);
    }
    throw new Error(
      `Invalid server environment variables: ${parsed.error.issues
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join(', ')}`
    );
  }

  cachedEnv = parsed.data;
  return cachedEnv;
}

/**
 * Validates and extracts the session signing configuration from the server environment.
 *
 * Runtime Security Invariants:
 * - In production: throws if SESSION_SIGNING_KEYS or SESSION_ACTIVE_KID is missing.
 * - Every key in the map must contain at least 32 bytes of decoded key material.
 * - Keys MUST be generated using a cryptographically secure random generator (CSRNG).
 *   Passing the length check alone does not prove the key has sufficient randomness.
 * - The active key ID (SESSION_ACTIVE_KID) must exist in the keys map.
 * - Build-Safe: Static compilation (next build) does not execute this check unless session logic is called.
 */
export function getSessionSigningConfig(env?: ServerEnv): SessionSigningConfig {
  const currentEnv = env ?? getServerEnv();

  const { SESSION_ACTIVE_KID, SESSION_SIGNING_KEYS, NODE_ENV } = currentEnv;

  if (!SESSION_SIGNING_KEYS || !SESSION_ACTIVE_KID) {
    if (NODE_ENV === 'production') {
      throw new Error(
        'Security Violation: SESSION_SIGNING_KEYS and SESSION_ACTIVE_KID must be configured in production with at least 32 bytes of key material.'
      );
    }
    throw new Error(
      'Session signing configuration is missing. SESSION_SIGNING_KEYS and SESSION_ACTIVE_KID must be provided.'
    );
  }

  let parsedKeys: Record<string, unknown>;
  try {
    parsedKeys = JSON.parse(SESSION_SIGNING_KEYS) as Record<string, unknown>;
  } catch {
    throw new Error('Invalid SESSION_SIGNING_KEYS: must be a valid JSON string mapping key IDs to secrets.');
  }

  if (!parsedKeys || typeof parsedKeys !== 'object' || Array.isArray(parsedKeys)) {
    throw new Error('Invalid SESSION_SIGNING_KEYS: must be a JSON object mapping key IDs to secrets.');
  }

  const keys: Record<string, string> = {};
  for (const [kid, keyVal] of Object.entries(parsedKeys)) {
    if (typeof keyVal !== 'string') {
      throw new Error(`Invalid signing key for kid '${kid}': key value must be a string.`);
    }
    if (!isValidKeyMaterial(keyVal)) {
      throw new Error(
        `Insufficient entropy or malformed encoding for signing key '${kid}': each key must contain at least 32 bytes (256 bits) ` +
        `of decoded key material generated by a cryptographically secure random generator (e.g. openssl rand -hex 32). ` +
        `Supported explicit encodings: 'hex:<hex_chars>', 'base64:<base64_chars>', or 'utf8:<raw_text>'.`
      );
    }
    keys[kid] = keyVal;
  }

  if (!keys[SESSION_ACTIVE_KID]) {
    throw new Error(
      `SESSION_ACTIVE_KID '${SESSION_ACTIVE_KID}' does not exist in the configured SESSION_SIGNING_KEYS map.`
    );
  }

  return {
    activeKid: SESSION_ACTIVE_KID,
    keys,
  };
}

export interface GeminiProviderConfig {
  provider: 'gemini';
  apiKey: string;
  model: string;
}

export type AIProviderConfig = GeminiProviderConfig;

/**
 * Validates and resolves configuration for the Gemini AI provider.
 * Gemini is the only supported provider. Throws if GEMINI_API_KEY is missing.
 */
export function getAIProviderConfig(env?: ServerEnv): AIProviderConfig {
  const currentEnv = env ?? getServerEnv();

  const apiKey = currentEnv.GEMINI_API_KEY;
  if (!apiKey || !apiKey.trim()) {
    throw new Error(
      'Google Gemini is not configured: GEMINI_API_KEY must be set.'
    );
  }
  return {
    provider: 'gemini',
    apiKey: apiKey.trim(),
    model: currentEnv.GEMINI_MODEL.trim() || 'gemini-2.5-flash',
  };
}

/**
 * Resets the in-memory environment cache for testing purposes.
 */
export function resetEnvCacheForTesting(): void {
  cachedEnv = null;
}

