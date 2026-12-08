import 'server-only';

import {
  createZohoOAuthState,
  verifyAndConsumeZohoOAuthState,
  generateZohoAuthUrl,
  exchangeZohoAuthCode,
  verifyZohoOrganization,
  ZOHO_DEFAULT_SCOPES,
  OAUTH_STATE_MAX_AGE_MS,
  type IOAuthStateStore,
} from '../integrations/zoho/zoho-oauth.ts';
import {
  saveZohoCredentials,
  getSafeZohoStatus,
  disconnectZohoIntegration,
  type ZohoSafeStatus,
} from '../integrations/zoho/zoho-storage.ts';
import { DEMO_AGENCY_ID } from '../../modules/demo/demo-agency-identity.ts';
import type { OperatorAuthorization } from '../security/operator-auth.ts';
import type { DemoAgencyDatabaseConfig, ZohoOAuthConfig, VaultEncryptionConfig } from '../env.ts';

// ---------------------------------------------------------------------------
// Cookie Constants
// ---------------------------------------------------------------------------

export const ZOHO_OAUTH_STATE_COOKIE = 'uqab_zoho_oauth_state' as const;

const NO_CACHE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate',
  'Referrer-Policy': 'no-referrer',
};

// ---------------------------------------------------------------------------
// Dependency Injection Interfaces
// ---------------------------------------------------------------------------

export interface ZohoAuthorizeDependencies {
  requireOperator: () => Promise<OperatorAuthorization>;
  getZohoConfig: () => ZohoOAuthConfig;
  getStateSecret?: () => string;
  getSigningKey?: () => string; // Backward compatibility fallback
  getStateStore?: () => IOAuthStateStore;
  stateStore?: IOAuthStateStore;
  now?: () => number;
}

export interface ZohoCallbackDependencies {
  requireOperator: () => Promise<OperatorAuthorization>;
  getZohoConfig: () => ZohoOAuthConfig;
  getVaultConfig: () => VaultEncryptionConfig;
  getDatabaseConfig: () => DemoAgencyDatabaseConfig | null;
  getStateSecret?: () => string;
  getSigningKey?: () => string; // Backward compatibility fallback
  getStateStore?: () => IOAuthStateStore;
  stateStore?: IOAuthStateStore;
  fetcher?: typeof fetch;
  now?: () => number;
  redirectBaseUrl?: string;
}

export interface ZohoStatusDependencies {
  requireOperator: () => Promise<OperatorAuthorization>;
  getDatabaseConfig: () => DemoAgencyDatabaseConfig | null;
  fetcher?: typeof fetch;
}

export interface ZohoDisconnectDependencies {
  requireOperator: () => Promise<OperatorAuthorization>;
  hasTrustedOrigin: (origin: string | null) => boolean;
  getDatabaseConfig: () => DemoAgencyDatabaseConfig | null;
  getVaultConfig?: () => VaultEncryptionConfig;
  fetcher?: typeof fetch;
}

// ---------------------------------------------------------------------------
// Helper: Parse Cookie Header
// ---------------------------------------------------------------------------

function getCookieValue(request: Request, name: string): string | null {
  const cookieHeader = request.headers.get('cookie');
  if (!cookieHeader) return null;
  const match = cookieHeader
    .split(';')
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.slice(name.length + 1)) : null;
}

function resolveStateSecret(dependencies: { getStateSecret?: () => string; getSigningKey?: () => string }): string {
  if (dependencies.getStateSecret) {
    return dependencies.getStateSecret();
  }
  if (dependencies.getSigningKey) {
    return dependencies.getSigningKey();
  }
  throw new Error('No state secret provider configured.');
}

// ---------------------------------------------------------------------------
// 1. Authorize Handler
// ---------------------------------------------------------------------------

export function createZohoAuthorizeHandler(dependencies: ZohoAuthorizeDependencies) {
  return async function GET(request: Request): Promise<Response> {
    const auth = await dependencies.requireOperator();
    if (!auth.authorized) {
      if (auth.reason === 'unavailable') {
        return Response.json({ error: 'Operator authorization is temporarily unavailable.' }, { status: 503, headers: NO_CACHE_HEADERS });
      }
      return Response.json({ error: 'Authentication required.' }, { status: 401, headers: NO_CACHE_HEADERS });
    }

    let zohoConfig: ZohoOAuthConfig;
    let stateSecret: string;
    let stateStore: IOAuthStateStore;
    try {
      zohoConfig = dependencies.getZohoConfig();
      stateSecret = resolveStateSecret(dependencies);
      if (dependencies.stateStore) {
        stateStore = dependencies.stateStore;
      } else if (dependencies.getStateStore) {
        stateStore = dependencies.getStateStore();
      } else {
        throw new Error('Durable OAuth state store is not configured.');
      }
    } catch {
      return Response.json({ error: 'Zoho CRM integration is not configured on this server.' }, { status: 503, headers: NO_CACHE_HEADERS });
    }

    const now = dependencies.now ? dependencies.now() : Date.now();
    let state: string;
    try {
      state = await createZohoOAuthState(
        auth.operator.id,
        DEMO_AGENCY_ID,
        stateSecret,
        stateStore,
        now
      );
    } catch {
      return Response.json({ error: 'Failed to initialize secure OAuth state.' }, { status: 500, headers: NO_CACHE_HEADERS });
    }

    const authUrl = generateZohoAuthUrl({
      clientId: zohoConfig.clientId,
      redirectUri: zohoConfig.redirectUri,
      state,
      scopes: ZOHO_DEFAULT_SCOPES,
      authHost: zohoConfig.authHost,
    });

    const isJson = request.headers.get('accept')?.includes('application/json');
    const isProduction = process.env.NODE_ENV === 'production';
    const cookieDirectives = [
      `${ZOHO_OAUTH_STATE_COOKIE}=${encodeURIComponent(state)}`,
      'Path=/api/admin/integrations/zoho/callback',
      'HttpOnly',
      'SameSite=Lax',
      `Max-Age=${Math.floor(OAUTH_STATE_MAX_AGE_MS / 1000)}`,
      ...(isProduction ? ['Secure'] : []),
    ].join('; ');

    if (isJson) {
      return Response.json(
        { authorizationUrl: authUrl },
        {
          status: 200,
          headers: {
            ...NO_CACHE_HEADERS,
            'Set-Cookie': cookieDirectives,
          },
        }
      );
    }

    return new Response(null, {
      status: 303,
      headers: {
        Location: authUrl,
        ...NO_CACHE_HEADERS,
        'Set-Cookie': cookieDirectives,
      },
    });
  };
}

// ---------------------------------------------------------------------------
// 2. Callback Handler (Hardened with Top-Level Error Boundary)
// ---------------------------------------------------------------------------

type ZohoCallbackOperationStage =
  | 'operator_authentication'
  | 'request_parsing'
  | 'state_cookie_validation'
  | 'configuration_resolution'
  | 'state_validation_and_consumption'
  | 'authorization_code_exchange'
  | 'organization_verification'
  | 'credential_persistence'
  | 'redirect_response';

const SAFE_CALLBACK_ERROR_CLASSES = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'URIError',
  'EvalError',
  'AggregateError',
  'AbortError',
]);

const ALLOWED_CALLBACK_SOURCE_PATHS = [
  'src/lib/api/admin-zoho-handlers.ts',
  'src/lib/integrations/zoho/zoho-oauth.ts',
  'src/lib/integrations/zoho/zoho-storage.ts',
  'src/lib/security/operator-auth.ts',
  'src/lib/supabase/central-registry-auth.ts',
] as const;

function getSafeCallbackExceptionClass(error: unknown): string {
  try {
    if (!(error instanceof Error)) return 'UnknownError';
    return SAFE_CALLBACK_ERROR_CLASSES.has(error.name) ? error.name : 'OtherError';
  } catch {
    return 'UnknownError';
  }
}

function getSafeCallbackSourceLocation(error: unknown): string | null {
  try {
    if (!(error instanceof Error) || typeof error.stack !== 'string') return null;

    for (const frame of error.stack.split('\n')) {
      for (const sourcePath of ALLOWED_CALLBACK_SOURCE_PATHS) {
        const escapedPath = sourcePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\//g, '[/\\\\]');
        const match = frame.match(new RegExp(`(?:^|[/\\\\])${escapedPath}:(\\d+):(\\d+)\\)?$`));
        if (match) return `${sourcePath}:${match[1]}:${match[2]}`;
      }
    }
  } catch {
    // Diagnostics must never affect the callback's existing error handling.
  }

  return null;
}

export function createZohoCallbackHandler(dependencies: ZohoCallbackDependencies) {
  return async function GET(request: Request): Promise<Response> {
    const clearCookieHeader = `${ZOHO_OAUTH_STATE_COOKIE}=; Path=/api/admin/integrations/zoho/callback; HttpOnly; SameSite=Lax; Max-Age=0`;
    let operationStage: ZohoCallbackOperationStage = 'operator_authentication';

    const makeRedirect = (path: string) => {
      operationStage = 'redirect_response';
      const baseUrl = dependencies.redirectBaseUrl ?? new URL(request.url).origin;
      const target = new URL(path, baseUrl);
      return new Response(null, {
        status: 303,
        headers: {
          Location: target.toString(),
          ...NO_CACHE_HEADERS,
          'Set-Cookie': clearCookieHeader,
        },
      });
    };

    // Outer Error Boundary: Guarantees operator is never stranded on an unhandled
    // 500 page or left with dangling state cookies if an unexpected error occurs.
    try {
      // 1. Verify operator authentication
      operationStage = 'operator_authentication';
      const auth = await dependencies.requireOperator();
      if (!auth.authorized) {
        return makeRedirect('/admin/login?error=unauthorized');
      }

      operationStage = 'request_parsing';
      const url = new URL(request.url);

      // 2. Check for denied authorization / errors from Zoho
      if (url.searchParams.has('error')) {
        return makeRedirect('/admin?zoho_error=access_denied');
      }

      const code = url.searchParams.get('code');
      const stateParam = url.searchParams.get('state');

      if (!code || !stateParam) {
        return makeRedirect('/admin?zoho_error=missing_parameters');
      }

      // 3. Verify state with cookie and cryptographic signature
      operationStage = 'state_cookie_validation';
      const stateCookie = getCookieValue(request, ZOHO_OAUTH_STATE_COOKIE);
      if (!stateCookie || stateCookie !== stateParam) {
        return makeRedirect('/admin?zoho_error=state_mismatch');
      }

      let stateSecret: string;
      let zohoConfig: ZohoOAuthConfig;
      let vaultConfig: VaultEncryptionConfig;
      let databaseConfig: DemoAgencyDatabaseConfig | null;
      let stateStore: IOAuthStateStore;

      try {
        operationStage = 'configuration_resolution';
        stateSecret = resolveStateSecret(dependencies);
        zohoConfig = dependencies.getZohoConfig();
        vaultConfig = dependencies.getVaultConfig();
        databaseConfig = dependencies.getDatabaseConfig();
        if (dependencies.stateStore) {
          stateStore = dependencies.stateStore;
        } else if (dependencies.getStateStore) {
          stateStore = dependencies.getStateStore();
        } else {
          throw new Error('Durable OAuth state store is not configured.');
        }
      } catch {
        return makeRedirect('/admin?zoho_error=server_misconfigured');
      }

      if (!databaseConfig) {
        return makeRedirect('/admin?zoho_error=database_unavailable');
      }

      operationStage = 'state_validation_and_consumption';
      const now = dependencies.now ? dependencies.now() : Date.now();
      const stateValidation = await verifyAndConsumeZohoOAuthState(
        stateParam,
        auth.operator.id,
        DEMO_AGENCY_ID,
        stateSecret,
        stateStore,
        now
      );

      if (!stateValidation.valid) {
        return makeRedirect(`/admin?zoho_error=invalid_state_${stateValidation.reason.toLowerCase()}`);
      }

      // 4. Server-to-server authorization code exchange
      operationStage = 'authorization_code_exchange';
      const exchangeResult = await exchangeZohoAuthCode({
        code,
        clientId: zohoConfig.clientId,
        clientSecret: zohoConfig.clientSecret,
        redirectUri: zohoConfig.redirectUri,
        fetcher: dependencies.fetcher,
      });

      if (!exchangeResult.success) {
        return makeRedirect('/admin?zoho_error=token_exchange_failed');
      }

      const tokens = exchangeResult.data;

      // 5. Verify connected organization
      operationStage = 'organization_verification';
      const orgResult = await verifyZohoOrganization(
        tokens.accessToken,
        tokens.apiDomain,
        dependencies.fetcher
      );

      if (!orgResult.success) {
        return makeRedirect('/admin?zoho_error=org_verification_failed');
      }

      // 6. Encrypt refresh token with credential vault & save to Demo Agency database
      operationStage = 'credential_persistence';
      const saveResult = await saveZohoCredentials({
        refreshToken: tokens.refreshToken,
        clientId: zohoConfig.clientId,
        apiDomain: tokens.apiDomain,
        orgId: orgResult.org.id,
        companyName: orgResult.org.companyName,
        primaryEmail: orgResult.org.primaryEmail,
        scopes: ZOHO_DEFAULT_SCOPES,
        rawVaultKey: vaultConfig.rawKey,
        vaultKeyVersion: vaultConfig.keyVersion,
        agencyId: DEMO_AGENCY_ID,
        databaseConfig,
        fetcher: dependencies.fetcher,
      });

      if (!saveResult.success) {
        return makeRedirect('/admin?zoho_error=storage_failed');
      }

      // 7. Successful redirect with no sensitive tokens in URL or response
      return makeRedirect('/admin?zoho_status=connected');
    } catch (err: unknown) {
      // Diagnostic logging strictly avoids secrets, tokens, codes, or state
      console.error('[ZohoCallback] Unexpected callback exception', {
        stage: operationStage,
        exceptionClass: getSafeCallbackExceptionClass(err),
        sourceLocation: getSafeCallbackSourceLocation(err),
        isBuildPhase: process.env.NEXT_PHASE === 'phase-production-build',
      });
      return makeRedirect('/admin?zoho_error=callback_failed');
    }
  };
}

// ---------------------------------------------------------------------------
// 3. Status Handler
// ---------------------------------------------------------------------------

export function createZohoStatusHandler(dependencies: ZohoStatusDependencies) {
  return async function GET(request?: Request): Promise<Response> {
    void request;
    const auth = await dependencies.requireOperator();
    if (!auth.authorized) {
      if (auth.reason === 'unavailable') {
        return Response.json({ error: 'Operator authorization is temporarily unavailable.' }, { status: 503, headers: NO_CACHE_HEADERS });
      }
      return Response.json({ error: 'Authentication required.' }, { status: 401, headers: NO_CACHE_HEADERS });
    }

    const databaseConfig = dependencies.getDatabaseConfig();
    if (!databaseConfig) {
      return Response.json(
        {
          connected: false,
          status: 'not_configured',
          orgId: null,
          companyName: null,
          primaryEmail: null,
          apiDomain: null,
          dataCenter: null,
          connectedAt: null,
          scopes: [],
        } satisfies ZohoSafeStatus,
        { headers: NO_CACHE_HEADERS }
      );
    }

    const status = await getSafeZohoStatus(databaseConfig, dependencies.fetcher);
    return Response.json(status, { headers: NO_CACHE_HEADERS });
  };
}

// ---------------------------------------------------------------------------
// 4. Disconnect Handler
// ---------------------------------------------------------------------------

export function createZohoDisconnectHandler(dependencies: ZohoDisconnectDependencies) {
  return async function POST(request: Request): Promise<Response> {
    if (!dependencies.hasTrustedOrigin(request.headers.get('origin'))) {
      return Response.json({ error: 'Request could not be verified.' }, { status: 403, headers: NO_CACHE_HEADERS });
    }

    const auth = await dependencies.requireOperator();
    if (!auth.authorized) {
      if (auth.reason === 'unavailable') {
        return Response.json({ error: 'Operator authorization is temporarily unavailable.' }, { status: 503, headers: NO_CACHE_HEADERS });
      }
      return Response.json({ error: 'Authentication required.' }, { status: 401, headers: NO_CACHE_HEADERS });
    }

    const databaseConfig = dependencies.getDatabaseConfig();
    if (!databaseConfig) {
      return Response.json({ success: true, localDisconnected: true, remoteRevoked: false }, { headers: NO_CACHE_HEADERS });
    }

    let rawVaultKey: string | undefined;
    if (dependencies.getVaultConfig) {
      try {
        rawVaultKey = dependencies.getVaultConfig().rawKey;
      } catch {
        // Vault may be unconfigured; continue with local disconnect
      }
    }

    const result = await disconnectZohoIntegration({
      databaseConfig,
      rawVaultKey,
      agencyId: DEMO_AGENCY_ID,
      fetcher: dependencies.fetcher,
    });

    return Response.json({
      success: result.success,
      localDisconnected: result.localDisconnected,
      remoteRevoked: result.remoteRevoked,
    }, { headers: NO_CACHE_HEADERS });
  };
}
