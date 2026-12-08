/**
 * Automated tests for Zoho CRM OAuth Integration & Security Remediation
 *
 * Covers:
 * 1. Authorization URL generation (scopes, offline, prompt=consent, accounts.zoho.com)
 * 2. Dedicated ZOHO_OAUTH_STATE_SECRET validation (entropy, prefix decoding, < 32 bytes rejection)
 * 3. State generation and cryptographic signature (HMAC-SHA256)
 * 4. State binding (operator ID & Demo Agency ID)
 * 5. State validation: state mismatch, expired state, tampered signature
 * 6. Durable single-use state store (atomic consumption, concurrency collision, replay prevention)
 * 7. Strict .com domain validation (protocol, exact hostname, port, credentials, path, query)
 * 8. Server-side token exchange (timeouts, redirect: 'error', error responses, missing refresh_token)
 * 9. Organization verification (successful lookup, missing/empty org data)
 * 10. Remote refresh token revocation (revocation API, status checking)
 * 11. Resilient disconnect (local DB cleanup succeeds even when remote revocation fails or times out)
 * 12. Refresh token encryption via Credential Vault (AES-256-GCM with AAD binding)
 * 13. Decryption and safe status output (zero token leakage)
 * 14. Route handlers (authorize, callback, status, disconnect) with operator auth
 * 15. Callback outer error boundary (gracefully catches unexpected errors, clears cookie, redirects)
 * 16. Preservation of existing database connection on failed reconnect
 * 17. Production route wiring: durable Central Registry store mandatory in both routes
 *
 * Run with:
 *   node --no-warnings --experimental-strip-types \
 *        --experimental-loader ./scripts/server-only-test-loader.mjs \
 *        scripts/test-zoho-oauth.ts
 */

import assert from 'node:assert/strict';
import {
  ZOHO_AUTH_HOST,
  ZOHO_DEFAULT_API_DOMAIN,
  generateZohoAuthUrl,
  createZohoOAuthState,
  verifyAndConsumeZohoOAuthState,
  exchangeZohoAuthCode,
  verifyZohoOrganization,
  revokeZohoRefreshToken,
  validateZohoApiDomain,
  validateZohoAccountsServer,
  InMemoryOAuthStateStore,
  createCentralRegistryOAuthStateStore,
  CentralRegistryOAuthStateStore,
} from '../src/lib/integrations/zoho/zoho-oauth.ts';
import {
  encryptZohoCredentials,
  decryptZohoCredentials,
  getSafeZohoStatus,
  disconnectZohoIntegration,
  saveZohoCredentials,
} from '../src/lib/integrations/zoho/zoho-storage.ts';
import {
  createZohoAuthorizeHandler,
  createZohoCallbackHandler,
  createZohoStatusHandler,
  createZohoDisconnectHandler,
  ZOHO_OAUTH_STATE_COOKIE,
} from '../src/lib/api/admin-zoho-handlers.ts';
import { getZohoOAuthConfig, getCentralRegistryDatabaseConfig } from '../src/lib/env.ts';
import { DEMO_AGENCY_ID } from '../src/modules/demo/demo-agency-identity.ts';
import type { OperatorAuthorization } from '../src/lib/security/operator-auth.ts';
import type { DemoAgencyDatabaseConfig, ZohoOAuthConfig, VaultEncryptionConfig, ServerEnv } from '../src/lib/env.ts';

// ---------------------------------------------------------------------------
// Synthetic Test Fixtures (No Real Secrets)
// ---------------------------------------------------------------------------

const SYNTHETIC_STATE_SECRET =
  'hex:0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20';

const SYNTHETIC_VAULT_KEY =
  'hex:a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebfc0';

const TEST_OPERATOR_ID = '2c5d0a18-740e-4c0a-96ef-e4a4f56a9c20';
const OTHER_OPERATOR_ID = '7eb93e8c-35c8-4510-8d34-047801d1b210';
const OTHER_AGENCY_ID = '00000000-0000-0000-0000-000000000099';

const TEST_ZOHO_CONFIG: ZohoOAuthConfig = {
  clientId: '1000.TESTCLIENTID1234567890',
  clientSecret: 'synthetic_client_secret_value',
  stateSecret: SYNTHETIC_STATE_SECRET,
  redirectUri: 'http://localhost:3000/api/admin/integrations/zoho/callback',
  authHost: ZOHO_AUTH_HOST,
  apiDomain: ZOHO_DEFAULT_API_DOMAIN,
};

const TEST_VAULT_CONFIG: VaultEncryptionConfig = {
  rawKey: SYNTHETIC_VAULT_KEY,
  keyVersion: 'v1',
};

const TEST_DB_CONFIG: DemoAgencyDatabaseConfig = {
  supabaseUrl: 'https://demo-test.supabase.co',
  serviceRoleKey: 'test-service-role-key',
};

const AUTHORIZED_OPERATOR: OperatorAuthorization = {
  authorized: true,
  operator: { id: TEST_OPERATOR_ID, email: 'operator@example.test' },
};

const UNAUTHORIZED_OPERATOR: OperatorAuthorization = {
  authorized: false,
  reason: 'unauthenticated',
};

// ---------------------------------------------------------------------------
// Test Runner Harness
// ---------------------------------------------------------------------------

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    process.stdout.write(`  ✓  ${name}\n`);
    passed++;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stdout.write(`  ✗  ${name}\n     → ${msg}\n`);
    failed++;
  }
}

async function runAllTests(): Promise<void> {
  // =========================================================================
  // Suite 1: Authorization URL Generation
  // =========================================================================
  process.stdout.write('\n── Suite 1: Authorization URL Generation ─────────────────────────────\n');

  await test('generates valid Zoho OAuth URL with approved host and required params', () => {
    const state = 'mock-secure-state-123';
    const urlString = generateZohoAuthUrl({
      clientId: TEST_ZOHO_CONFIG.clientId,
      redirectUri: TEST_ZOHO_CONFIG.redirectUri,
      state,
    });

    const parsed = new URL(urlString);
    assert.equal(parsed.origin, 'https://accounts.zoho.com');
    assert.equal(parsed.pathname, '/oauth/v2/auth');
    assert.equal(parsed.searchParams.get('response_type'), 'code');
    assert.equal(parsed.searchParams.get('client_id'), TEST_ZOHO_CONFIG.clientId);
    assert.equal(parsed.searchParams.get('redirect_uri'), TEST_ZOHO_CONFIG.redirectUri);
    assert.equal(parsed.searchParams.get('access_type'), 'offline');
    assert.equal(parsed.searchParams.get('prompt'), 'consent');
    assert.equal(parsed.searchParams.get('state'), state);

    // Verify minimum required scopes
    const scopes = parsed.searchParams.get('scope')?.split(',') ?? [];
    assert.ok(scopes.includes('ZohoCRM.modules.leads.CREATE'));
    assert.ok(scopes.includes('ZohoCRM.modules.leads.READ'));
    assert.ok(scopes.includes('ZohoCRM.org.READ'));
    assert.equal(scopes.length, 3);
  });

  // =========================================================================
  // Suite 2: Dedicated ZOHO_OAUTH_STATE_SECRET Validation
  // =========================================================================
  process.stdout.write('\n── Suite 2: Dedicated ZOHO_OAUTH_STATE_SECRET Validation ─────────────\n');

  await test('getZohoOAuthConfig validates dedicated ZOHO_OAUTH_STATE_SECRET (>= 32 bytes)', () => {
    const validMockEnv = {
      NODE_ENV: 'test',
      APP_URL: 'http://localhost:3000',
      ZOHO_CLIENT_ID: 'test-client-id',
      ZOHO_CLIENT_SECRET: 'test-client-secret',
      ZOHO_OAUTH_STATE_SECRET: SYNTHETIC_STATE_SECRET,
      DEMO_MODE_ENABLED: false,
      RATE_LIMIT_PER_MINUTE: 60,
      AI_MODEL_NAME: 'gemini-2.5-flash',
      TENANT_VAULT_KEY_VERSION: 'v1',
    } as unknown as ServerEnv;

    const config = getZohoOAuthConfig(validMockEnv);
    assert.equal(config.stateSecret, SYNTHETIC_STATE_SECRET);
    assert.equal(config.clientId, 'test-client-id');
  });

  await test('getZohoOAuthConfig throws when ZOHO_OAUTH_STATE_SECRET is missing or < 32 bytes', () => {
    const missingSecretEnv = {
      NODE_ENV: 'test',
      APP_URL: 'http://localhost:3000',
      ZOHO_CLIENT_ID: 'test-client-id',
      ZOHO_CLIENT_SECRET: 'test-client-secret',
      DEMO_MODE_ENABLED: false,
      RATE_LIMIT_PER_MINUTE: 60,
      AI_MODEL_NAME: 'gemini-2.5-flash',
      TENANT_VAULT_KEY_VERSION: 'v1',
    } as unknown as ServerEnv;

    assert.throws(
      () => getZohoOAuthConfig(missingSecretEnv),
      /ZOHO_OAUTH_STATE_SECRET must be set/
    );

    const shortSecretEnv = {
      ...missingSecretEnv,
      ZOHO_OAUTH_STATE_SECRET: 'hex:010203', // Only 3 bytes
    } as unknown as ServerEnv;

    assert.throws(
      () => getZohoOAuthConfig(shortSecretEnv),
      /must decode to at least 32 bytes/
    );
  });

  // =========================================================================
  // Suite 3: Cryptographic State Binding & Durable State Store
  // =========================================================================
  process.stdout.write('\n── Suite 3: Cryptographic State Binding & Durable State Store ────────\n');

  await test('creates HMAC-signed state and successfully verifies with state store', async () => {
    const store = new InMemoryOAuthStateStore();
    const now = 1000000;
    const state = await createZohoOAuthState(TEST_OPERATOR_ID, DEMO_AGENCY_ID, SYNTHETIC_STATE_SECRET, store, now);
    assert.ok(typeof state === 'string' && state.includes('.'));

    const verification = await verifyAndConsumeZohoOAuthState(
      state,
      TEST_OPERATOR_ID,
      DEMO_AGENCY_ID,
      SYNTHETIC_STATE_SECRET,
      store,
      now + 5000
    );

    assert.equal(verification.valid, true);
    if (verification.valid) {
      assert.equal(verification.payload.operatorId, TEST_OPERATOR_ID.toLowerCase());
      assert.equal(verification.payload.agencyId, DEMO_AGENCY_ID);
    }
  });

  await test('rejects tampered state signature', async () => {
    const store = new InMemoryOAuthStateStore();
    const now = 1000000;
    const state = await createZohoOAuthState(TEST_OPERATOR_ID, DEMO_AGENCY_ID, SYNTHETIC_STATE_SECRET, store, now);
    const [payload, sig] = state.split('.');
    const tampered = `${payload}.${sig.slice(0, -4)}XXXX`;

    const result = await verifyAndConsumeZohoOAuthState(
      tampered,
      TEST_OPERATOR_ID,
      DEMO_AGENCY_ID,
      SYNTHETIC_STATE_SECRET,
      store,
      now
    );

    assert.equal(result.valid, false);
    if (!result.valid) assert.equal(result.reason, 'INVALID_SIGNATURE');
  });

  await test('rejects state when requested by a different operator', async () => {
    const store = new InMemoryOAuthStateStore();
    const now = 1000000;
    const state = await createZohoOAuthState(TEST_OPERATOR_ID, DEMO_AGENCY_ID, SYNTHETIC_STATE_SECRET, store, now);

    const result = await verifyAndConsumeZohoOAuthState(
      state,
      OTHER_OPERATOR_ID,
      DEMO_AGENCY_ID,
      SYNTHETIC_STATE_SECRET,
      store,
      now
    );

    assert.equal(result.valid, false);
    if (!result.valid) assert.equal(result.reason, 'OPERATOR_MISMATCH');
  });

  await test('rejects state when agency binding does not match Demo Agency', async () => {
    const store = new InMemoryOAuthStateStore();
    const now = 1000000;
    const state = await createZohoOAuthState(TEST_OPERATOR_ID, OTHER_AGENCY_ID, SYNTHETIC_STATE_SECRET, store, now);

    const result = await verifyAndConsumeZohoOAuthState(
      state,
      TEST_OPERATOR_ID,
      DEMO_AGENCY_ID,
      SYNTHETIC_STATE_SECRET,
      store,
      now
    );

    assert.equal(result.valid, false);
    if (!result.valid) assert.equal(result.reason, 'AGENCY_MISMATCH');
  });

  await test('rejects expired state (> 10 minutes)', async () => {
    const store = new InMemoryOAuthStateStore();
    const now = 1000000;
    const state = await createZohoOAuthState(TEST_OPERATOR_ID, DEMO_AGENCY_ID, SYNTHETIC_STATE_SECRET, store, now);

    const result = await verifyAndConsumeZohoOAuthState(
      state,
      TEST_OPERATOR_ID,
      DEMO_AGENCY_ID,
      SYNTHETIC_STATE_SECRET,
      store,
      now + 11 * 60 * 1000
    );

    assert.equal(result.valid, false);
    if (!result.valid) assert.equal(result.reason, 'EXPIRED');
  });

  await test('prevents state replay: consumed state cannot be used a second time', async () => {
    const store = new InMemoryOAuthStateStore();
    const now = 1000000;
    const state = await createZohoOAuthState(TEST_OPERATOR_ID, DEMO_AGENCY_ID, SYNTHETIC_STATE_SECRET, store, now);

    const firstResult = await verifyAndConsumeZohoOAuthState(
      state,
      TEST_OPERATOR_ID,
      DEMO_AGENCY_ID,
      SYNTHETIC_STATE_SECRET,
      store,
      now + 1000
    );
    assert.equal(firstResult.valid, true);

    const secondResult = await verifyAndConsumeZohoOAuthState(
      state,
      TEST_OPERATOR_ID,
      DEMO_AGENCY_ID,
      SYNTHETIC_STATE_SECRET,
      store,
      now + 2000
    );
    assert.equal(secondResult.valid, false);
    if (!secondResult.valid) assert.equal(secondResult.reason, 'REPLAYED');
  });

  await test('concurrent callback requests: only one request successfully consumes state', async () => {
    const store = new InMemoryOAuthStateStore();
    const now = 1000000;
    const state = await createZohoOAuthState(TEST_OPERATOR_ID, DEMO_AGENCY_ID, SYNTHETIC_STATE_SECRET, store, now);

    const [res1, res2] = await Promise.all([
      verifyAndConsumeZohoOAuthState(state, TEST_OPERATOR_ID, DEMO_AGENCY_ID, SYNTHETIC_STATE_SECRET, store, now + 500),
      verifyAndConsumeZohoOAuthState(state, TEST_OPERATOR_ID, DEMO_AGENCY_ID, SYNTHETIC_STATE_SECRET, store, now + 500),
    ]);

    const validCount = (res1.valid ? 1 : 0) + (res2.valid ? 1 : 0);
    assert.equal(validCount, 1, 'Exactly one concurrent verification must succeed');
    const replayedResult = !res1.valid ? res1 : res2;
    assert.equal(replayedResult.valid, false);
    if (!replayedResult.valid) assert.equal(replayedResult.reason, 'REPLAYED');
  });

  // =========================================================================
  // Suite 4: Strict Domain & Endpoint Security Validation
  // =========================================================================
  process.stdout.write('\n── Suite 4: Strict Domain & Endpoint Security ───────────────────────\n');

  await test('validates approved .com API domain strictly', () => {
    assert.equal(validateZohoApiDomain('https://www.zohoapis.com'), true);
    assert.equal(validateZohoApiDomain('https://www.zohoapis.com/'), true);
  });

  await test('strictly rejects non-approved subdomains, custom ports, credentials, paths, and query parameters', () => {
    assert.equal(validateZohoApiDomain('https://crm.zohoapis.com'), false);
    assert.equal(validateZohoApiDomain('https://evil.zohoapis.com'), false);
    assert.equal(validateZohoApiDomain('https://attacker.com/www.zohoapis.com'), false);
    assert.equal(validateZohoApiDomain('http://www.zohoapis.com'), false);
    assert.equal(validateZohoApiDomain('https://www.zohoapis.eu'), false);
    assert.equal(validateZohoApiDomain('https://www.zohoapis.in'), false);
    assert.equal(validateZohoApiDomain('https://www.zohoapis.com:8443'), false);
    assert.equal(validateZohoApiDomain('https://user:pass@www.zohoapis.com'), false);
    assert.equal(validateZohoApiDomain('https://www.zohoapis.com/some/path'), false);
    assert.equal(validateZohoApiDomain('https://www.zohoapis.com?query=1'), false);
    assert.equal(validateZohoApiDomain('https://www.zohoapis.com#hash'), false);
    assert.equal(validateZohoApiDomain('not-a-url'), false);
  });

  await test('validates approved accounts.zoho.com server strictly', () => {
    assert.equal(validateZohoAccountsServer('https://accounts.zoho.com'), true);
    assert.equal(validateZohoAccountsServer('https://accounts.zoho.com/'), true);
    assert.equal(validateZohoAccountsServer('https://accounts.zoho.eu'), false);
    assert.equal(validateZohoAccountsServer('http://accounts.zoho.com'), false);
    assert.equal(validateZohoAccountsServer('https://accounts.zoho.com:8080'), false);
    assert.equal(validateZohoAccountsServer('https://accounts.zoho.com/path'), false);
  });

  // =========================================================================
  // Suite 5: Code Exchange, Org Verification & Revocation
  // =========================================================================
  process.stdout.write('\n── Suite 5: Code Exchange, Org Verification & Revocation ─────────────\n');

  await test('exchanges code for tokens with timeouts and redirect: error', async () => {
    const mockFetcher: typeof fetch = async (input, init) => {
      assert.equal(init?.method, 'POST');
      assert.equal(init?.redirect, 'error');
      assert.ok(init?.signal !== undefined, 'AbortSignal timeout must be present');
      return new Response(
        JSON.stringify({
          access_token: 'synthetic-access-token',
          refresh_token: 'synthetic-refresh-token',
          api_domain: 'https://www.zohoapis.com',
          token_type: 'Bearer',
          expires_in: 3600,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const result = await exchangeZohoAuthCode({
      code: 'mock-auth-code',
      clientId: TEST_ZOHO_CONFIG.clientId,
      clientSecret: TEST_ZOHO_CONFIG.clientSecret,
      redirectUri: TEST_ZOHO_CONFIG.redirectUri,
      fetcher: mockFetcher,
    });

    assert.equal(result.success, true);
    if (result.success) {
      assert.equal(result.data.accessToken, 'synthetic-access-token');
      assert.equal(result.data.refreshToken, 'synthetic-refresh-token');
      assert.equal(result.data.apiDomain, 'https://www.zohoapis.com');
    }
  });

  await test('rejects token exchange when refresh_token is missing', async () => {
    const mockFetcher: typeof fetch = async () => {
      return new Response(
        JSON.stringify({
          access_token: 'synthetic-access-token',
          api_domain: 'https://www.zohoapis.com',
          expires_in: 3600,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const result = await exchangeZohoAuthCode({
      code: 'mock-auth-code',
      clientId: TEST_ZOHO_CONFIG.clientId,
      clientSecret: TEST_ZOHO_CONFIG.clientSecret,
      redirectUri: TEST_ZOHO_CONFIG.redirectUri,
      fetcher: mockFetcher,
    });

    assert.equal(result.success, false);
    if (!result.success) assert.equal(result.error, 'REFRESH_TOKEN_MISSING');
  });

  await test('rejects token exchange when api_domain fails strict validation', async () => {
    const mockFetcher: typeof fetch = async () => {
      return new Response(
        JSON.stringify({
          access_token: 'synthetic-access-token',
          refresh_token: 'synthetic-refresh-token',
          api_domain: 'https://crm.zohoapis.com',
          expires_in: 3600,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const result = await exchangeZohoAuthCode({
      code: 'mock-auth-code',
      clientId: TEST_ZOHO_CONFIG.clientId,
      clientSecret: TEST_ZOHO_CONFIG.clientSecret,
      redirectUri: TEST_ZOHO_CONFIG.redirectUri,
      fetcher: mockFetcher,
    });

    assert.equal(result.success, false);
    if (!result.success) assert.equal(result.error, 'INVALID_API_DOMAIN');
  });

  await test('verifies connected organization with timeouts and authorization header', async () => {
    const mockFetcher: typeof fetch = async (input, init) => {
      assert.equal(init?.method, 'GET');
      assert.equal(init?.redirect, 'error');
      assert.ok(init?.signal !== undefined);
      assert.equal(
        init?.headers && (init.headers as Record<string, string>)['Authorization'],
        'Zoho-oauthtoken valid-access-token'
      );
      return new Response(
        JSON.stringify({
          org: [
            {
              id: 'org-test-123',
              company_name: 'Uqab Real Estate',
              primary_email: 'admin@uqab.test',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const result = await verifyZohoOrganization('valid-access-token', 'https://www.zohoapis.com', mockFetcher);
    assert.equal(result.success, true);
    if (result.success) {
      assert.equal(result.org.id, 'org-test-123');
      assert.equal(result.org.companyName, 'Uqab Real Estate');
      assert.equal(result.org.primaryEmail, 'admin@uqab.test');
    }
  });

  await test('fails organization verification when org array is empty', async () => {
    const mockFetcher: typeof fetch = async () => {
      return new Response(JSON.stringify({ org: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const result = await verifyZohoOrganization('valid-access-token', 'https://www.zohoapis.com', mockFetcher);
    assert.equal(result.success, false);
    if (!result.success) assert.equal(result.error, 'ORG_VERIFICATION_FAILED');
  });

  await test('revokes refresh token remotely on Zoho authorization server', async () => {
    let revocationEndpointCalled = false;
    const mockFetcher: typeof fetch = async (input, init) => {
      const urlStr = String(input);
      if (urlStr.includes('/oauth/v2/token/revoke')) {
        revocationEndpointCalled = true;
        assert.equal(init?.method, 'POST');
        assert.equal(init?.redirect, 'error');
        assert.ok(init?.signal !== undefined);
        return new Response(JSON.stringify({ status: 'success' }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const result = await revokeZohoRefreshToken('test-refresh-token', mockFetcher);
    assert.equal(result.success, true);
    assert.equal(revocationEndpointCalled, true);
  });

  await test('handles remote token revocation error safely without crashing', async () => {
    const mockFetcher: typeof fetch = async () => {
      return new Response(JSON.stringify({ error: 'invalid_token' }), { status: 400 });
    };

    const result = await revokeZohoRefreshToken('bad-refresh-token', mockFetcher);
    assert.equal(result.success, false);
    assert.equal(result.error, 'REVOCATION_FAILED');
  });

  // =========================================================================
  // Suite 6: Credential Vault Encryption & Zero Leakage
  // =========================================================================
  process.stdout.write('\n── Suite 6: Credential Vault Encryption & Zero Leakage ───────────────\n');

  await test('encrypts refresh token with credential vault bound to DEMO_AGENCY_ID and zoho_crm', () => {
    const rawVaultKey = SYNTHETIC_VAULT_KEY;
    const tokens = { refreshToken: '1000.synthetic-refresh-secret', clientId: TEST_ZOHO_CONFIG.clientId };

    const encResult = encryptZohoCredentials(tokens, DEMO_AGENCY_ID, rawVaultKey, 'v1');
    assert.equal(encResult.success, true);
    if (encResult.success) {
      assert.ok(encResult.encrypted.includes('"v":1'));
      assert.ok(encResult.encrypted.includes('"kid":"v1"'));

      const decResult = decryptZohoCredentials(encResult.encrypted, DEMO_AGENCY_ID, rawVaultKey);
      assert.equal(decResult.success, true);
      if (decResult.success) {
        assert.equal(decResult.data.refreshToken, tokens.refreshToken);
        assert.equal(decResult.data.clientId, tokens.clientId);
      }

      // Cross-tenant tampering fails
      const wrongAgencyResult = decryptZohoCredentials(encResult.encrypted, OTHER_AGENCY_ID, rawVaultKey);
      assert.equal(wrongAgencyResult.success, false);
    }
  });

  await test('safe status reporting never leaks tokens or encrypted ciphertext', async () => {
    const mockFetcher: typeof fetch = async () => {
      return new Response(
        JSON.stringify([
          {
            id: 'b209970e-76fc-4cd1-88f0-a053e6b06a2a',
            integration_type: 'zoho_crm',
            name: 'Zoho CRM',
            is_enabled: true,
            endpoint_url: 'https://www.zohoapis.com',
            credentials_encrypted: '{"v":1,"kid":"v1","iv":"...","tag":"...","ciphertext":"..."}',
            encryption_key_version: 'v1',
            credentials_updated_at: '2026-11-13T20:00:00Z',
            config: {
              zoho_org_id: 'org-999',
              company_name: 'Luxury Estates Demo',
              primary_email: 'demo@uqabai.test',
              api_domain: 'https://www.zohoapis.com',
              data_center: '.com',
              scopes: ['ZohoCRM.modules.leads.CREATE'],
            },
            last_status: 'connected',
            created_at: '2026-11-13T20:00:00Z',
            updated_at: '2026-11-13T20:00:00Z',
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const status = await getSafeZohoStatus(TEST_DB_CONFIG, mockFetcher);
    assert.equal(status.connected, true);
    assert.equal(status.status, 'connected');
    assert.equal(status.orgId, 'org-999');
    assert.equal(status.companyName, 'Luxury Estates Demo');
    assert.equal(status.dataCenter, '.com');

    const statusKeys = Object.keys(status);
    assert.ok(!statusKeys.includes('refreshToken'));
    assert.ok(!statusKeys.includes('accessToken'));
    assert.ok(!statusKeys.includes('credentials_encrypted'));
    assert.ok(!statusKeys.includes('clientSecret'));
  });

  await test('safe status parser accepts real PostgREST row with last_dispatched_at column', async () => {
    const mockFetcherWithNullDispatch: typeof fetch = async () => {
      return new Response(
        JSON.stringify([
          {
            id: 'b209970e-76fc-4cd1-88f0-a053e6b06a2a',
            integration_type: 'zoho_crm',
            name: 'Zoho CRM',
            is_enabled: true,
            endpoint_url: 'https://www.zohoapis.com',
            credentials_encrypted: '{"v":1,"kid":"v1","iv":"...","tag":"...","ciphertext":"..."}',
            encryption_key_version: 'v1',
            credentials_updated_at: '2026-11-13T20:00:00Z',
            config: {
              zoho_org_id: 'org-999',
              company_name: 'Luxury Estates Demo',
              primary_email: 'demo@uqabai.test',
              api_domain: 'https://www.zohoapis.com',
              data_center: '.com',
              scopes: ['ZohoCRM.modules.leads.CREATE'],
            },
            last_dispatched_at: null,
            last_status: 'connected',
            created_at: '2026-11-13T20:00:00Z',
            updated_at: '2026-11-13T20:00:00Z',
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const statusWithNull = await getSafeZohoStatus(TEST_DB_CONFIG, mockFetcherWithNullDispatch);
    assert.equal(statusWithNull.connected, true);
    assert.equal(statusWithNull.status, 'connected');
    assert.equal(statusWithNull.companyName, 'Luxury Estates Demo');

    const mockFetcherWithIsoDispatch: typeof fetch = async () => {
      return new Response(
        JSON.stringify([
          {
            id: 'b209970e-76fc-4cd1-88f0-a053e6b06a2a',
            integration_type: 'zoho_crm',
            name: 'Zoho CRM',
            is_enabled: true,
            endpoint_url: 'https://www.zohoapis.com',
            credentials_encrypted: '{"v":1,"kid":"v1","iv":"...","tag":"...","ciphertext":"..."}',
            encryption_key_version: 'v1',
            credentials_updated_at: '2026-11-13T20:00:00Z',
            config: {
              zoho_org_id: 'org-999',
              company_name: 'Luxury Estates Demo',
            },
            last_dispatched_at: '2026-11-14T10:00:00Z',
            last_status: 'connected',
            created_at: '2026-11-13T20:00:00Z',
            updated_at: '2026-11-13T20:00:00Z',
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const statusWithIso = await getSafeZohoStatus(TEST_DB_CONFIG, mockFetcherWithIsoDispatch);
    assert.equal(statusWithIso.connected, true);
    assert.equal(statusWithIso.status, 'connected');
  });

  // =========================================================================
  // Suite 7: Disconnect & Resilient Token Revocation
  // =========================================================================
  process.stdout.write('\n── Suite 7: Disconnect & Resilient Token Revocation ─────────────────\n');

  await test('disconnect attempts remote revocation and updates local database', async () => {
    let revoked = false;
    let patchedDb = false;

    const encResult = encryptZohoCredentials(
      { refreshToken: '1000.revoke-test-token', clientId: TEST_ZOHO_CONFIG.clientId },
      DEMO_AGENCY_ID,
      SYNTHETIC_VAULT_KEY,
      'v1'
    );
    assert.equal(encResult.success, true);
    const encryptedJson = (encResult as { success: true; encrypted: string }).encrypted;

    const mockFetcher: typeof fetch = async (input, init) => {
      const urlStr = String(input);
      if (urlStr.includes('/oauth/v2/token/revoke')) {
        revoked = true;
        return new Response(JSON.stringify({ status: 'success' }), { status: 200 });
      }
      if (urlStr.includes('/rest/v1/integrations')) {
        if (init?.method === 'GET') {
          return new Response(
            JSON.stringify([
              {
                id: 'b209970e-76fc-4cd1-88f0-a053e6b06a2a',
                integration_type: 'zoho_crm',
                name: 'Zoho CRM',
                is_enabled: true,
                endpoint_url: 'https://www.zohoapis.com',
                credentials_encrypted: encryptedJson,
                encryption_key_version: 'v1',
                credentials_updated_at: '2026-11-13T20:00:00Z',
                config: {},
                last_status: 'connected',
                created_at: '2026-11-13T20:00:00Z',
                updated_at: '2026-11-13T20:00:00Z',
              },
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (init?.method === 'PATCH') {
          patchedDb = true;
          return new Response(null, { status: 204 });
        }
      }
      return new Response('not found', { status: 404 });
    };

    const result = await disconnectZohoIntegration({
      databaseConfig: TEST_DB_CONFIG,
      rawVaultKey: SYNTHETIC_VAULT_KEY,
      fetcher: mockFetcher,
    });

    assert.equal(result.success, true);
    assert.equal(result.localDisconnected, true);
    assert.equal(result.remoteRevoked, true);
    assert.equal(revoked, true);
    assert.equal(patchedDb, true);
  });

  await test('disconnect succeeds locally even when remote revocation network call fails', async () => {
    let patchedDb = false;

    const encResult = encryptZohoCredentials(
      { refreshToken: '1000.revoke-fail-token', clientId: TEST_ZOHO_CONFIG.clientId },
      DEMO_AGENCY_ID,
      SYNTHETIC_VAULT_KEY,
      'v1'
    );
    const encryptedJson = (encResult as { success: true; encrypted: string }).encrypted;

    const mockFetcher: typeof fetch = async (input, init) => {
      const urlStr = String(input);
      if (urlStr.includes('/oauth/v2/token/revoke')) {
        throw new Error('Network timeout contacting Zoho accounts');
      }
      if (urlStr.includes('/rest/v1/integrations')) {
        if (init?.method === 'GET') {
          return new Response(
            JSON.stringify([
              {
                id: 'b209970e-76fc-4cd1-88f0-a053e6b06a2a',
                integration_type: 'zoho_crm',
                name: 'Zoho CRM',
                is_enabled: true,
                endpoint_url: 'https://www.zohoapis.com',
                credentials_encrypted: encryptedJson,
                encryption_key_version: 'v1',
                credentials_updated_at: '2026-11-13T20:00:00Z',
                config: {},
                last_status: 'connected',
                created_at: '2026-11-13T20:00:00Z',
                updated_at: '2026-11-13T20:00:00Z',
              },
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (init?.method === 'PATCH') {
          patchedDb = true;
          return new Response(null, { status: 204 });
        }
      }
      return new Response('not found', { status: 404 });
    };

    const result = await disconnectZohoIntegration({
      databaseConfig: TEST_DB_CONFIG,
      rawVaultKey: SYNTHETIC_VAULT_KEY,
      fetcher: mockFetcher,
    });

    assert.equal(result.success, true);
    assert.equal(result.localDisconnected, true);
    assert.equal(result.remoteRevoked, false, 'Remote revocation failed gracefully');
    assert.equal(result.revocationError, 'NETWORK_ERROR');
    assert.equal(patchedDb, true, 'Local database was still updated successfully');
  });

  await test('disconnect is idempotent when no credentials exist', async () => {
    const mockFetcher: typeof fetch = async () => {
      return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const result = await disconnectZohoIntegration({
      databaseConfig: TEST_DB_CONFIG,
      rawVaultKey: SYNTHETIC_VAULT_KEY,
      fetcher: mockFetcher,
    });

    assert.equal(result.success, true);
    assert.equal(result.localDisconnected, true);
    assert.equal(result.remoteRevoked, false);
  });

  // =========================================================================
  // Suite 8: Route Handlers & Callback Error Boundary
  // =========================================================================
  process.stdout.write('\n── Suite 8: Route Handlers & Error Boundary ─────────────────────────\n');

  await test('authorize handler rejects unauthenticated operator with HTTP 401', async () => {
    const handler = createZohoAuthorizeHandler({
      requireOperator: async () => UNAUTHORIZED_OPERATOR,
      getZohoConfig: () => TEST_ZOHO_CONFIG,
      getStateSecret: () => SYNTHETIC_STATE_SECRET,
      stateStore: new InMemoryOAuthStateStore(),
    });

    const response = await handler(new Request('http://localhost:3000/api/admin/integrations/zoho/authorize'));
    assert.equal(response.status, 401);
  });

  await test('authorize handler redirects to Zoho with state cookie for authenticated operator', async () => {
    const handler = createZohoAuthorizeHandler({
      requireOperator: async () => AUTHORIZED_OPERATOR,
      getZohoConfig: () => TEST_ZOHO_CONFIG,
      getStateSecret: () => SYNTHETIC_STATE_SECRET,
      stateStore: new InMemoryOAuthStateStore(),
    });

    const response = await handler(new Request('http://localhost:3000/api/admin/integrations/zoho/authorize'));
    assert.equal(response.status, 303);
    const location = response.headers.get('Location');
    assert.ok(location?.startsWith('https://accounts.zoho.com/oauth/v2/auth'));
    const setCookie = response.headers.get('Set-Cookie');
    assert.ok(setCookie?.includes(ZOHO_OAUTH_STATE_COOKIE));
    assert.ok(setCookie?.includes('HttpOnly'));
  });

  await test('callback handler rejects state mismatch between cookie and query param', async () => {
    const handler = createZohoCallbackHandler({
      requireOperator: async () => AUTHORIZED_OPERATOR,
      getZohoConfig: () => TEST_ZOHO_CONFIG,
      getVaultConfig: () => TEST_VAULT_CONFIG,
      getDatabaseConfig: () => TEST_DB_CONFIG,
      getStateSecret: () => SYNTHETIC_STATE_SECRET,
      stateStore: new InMemoryOAuthStateStore(),
    });

    const req = new Request('http://localhost:3000/api/admin/integrations/zoho/callback?code=mock-code&state=state-in-query', {
      headers: {
        Cookie: `${ZOHO_OAUTH_STATE_COOKIE}=different-state-in-cookie`,
      },
    });

    const response = await handler(req);
    assert.equal(response.status, 303);
    assert.ok(response.headers.get('Location')?.includes('zoho_error=state_mismatch'));
  });

  await test('callback handler error boundary catches unexpected throws and safely redirects', async () => {
    const sensitiveMarkers = [
      'raw-error-message-secret',
      'oauth-code-secret',
      'oauth-state-secret',
      'cookie-token-secret',
      'access-token-secret',
      'refresh-token-secret',
      'client-credential-secret',
      'visitor@example.test',
      'private-request-body-secret',
    ];
    const handler = createZohoCallbackHandler({
      requireOperator: async () => {
        throw new TypeError(`Unexpected runtime exception ${sensitiveMarkers.join(' ')}`);
      },
      getZohoConfig: () => TEST_ZOHO_CONFIG,
      getVaultConfig: () => TEST_VAULT_CONFIG,
      getDatabaseConfig: () => TEST_DB_CONFIG,
      getStateSecret: () => SYNTHETIC_STATE_SECRET,
      stateStore: new InMemoryOAuthStateStore(),
    });

    const req = new Request(
      `http://localhost:3000/api/admin/integrations/zoho/callback?code=${sensitiveMarkers[1]}&state=${sensitiveMarkers[2]}`,
      { headers: { Cookie: `${ZOHO_OAUTH_STATE_COOKIE}=${sensitiveMarkers[3]}` } }
    );
    const originalConsoleError = console.error;
    let diagnosticArgs: unknown[] = [];
    console.error = (...args) => {
      diagnosticArgs = args;
    };
    let response: Response;
    try {
      response = await handler(req);
    } finally {
      console.error = originalConsoleError;
    }

    assert.equal(response.status, 303);
    const location = response.headers.get('Location');
    assert.ok(location?.includes('zoho_error=callback_failed'));
    const setCookie = response.headers.get('Set-Cookie');
    assert.ok(setCookie?.includes('Max-Age=0'));

    assert.equal(diagnosticArgs[0], '[ZohoCallback] Unexpected callback exception');
    const diagnostic = diagnosticArgs[1] as {
      stage: string;
      exceptionClass: string;
      sourceLocation: string | null;
      isBuildPhase: boolean;
    };
    assert.deepEqual(Object.keys(diagnostic).sort(), ['exceptionClass', 'isBuildPhase', 'sourceLocation', 'stage']);
    assert.equal(diagnostic.stage, 'operator_authentication');
    assert.equal(diagnostic.exceptionClass, 'TypeError');
    assert.equal(typeof diagnostic.isBuildPhase, 'boolean');
    assert.ok(
      diagnostic.sourceLocation === null ||
        /^(?:src\/lib\/api\/admin-zoho-handlers\.ts|src\/lib\/integrations\/zoho\/zoho-oauth\.ts|src\/lib\/integrations\/zoho\/zoho-storage\.ts|src\/lib\/security\/operator-auth\.ts|src\/lib\/supabase\/central-registry-auth\.ts):\d+:\d+$/.test(
          diagnostic.sourceLocation
        ),
      'source location must be null or a sanitized allowlisted app location'
    );
    const serializedDiagnostics = JSON.stringify(diagnosticArgs);
    for (const marker of sensitiveMarkers) {
      assert.ok(!serializedDiagnostics.includes(marker), `diagnostic leaked sensitive marker: ${marker}`);
    }
    assert.ok(!serializedDiagnostics.includes('callback?code='), 'diagnostic leaked a request URL');
  });

  await test('callback diagnostic attributes state validation failures to a fixed stage', async () => {
    const sensitiveMessage = 'state-validation-error-with-token-secret visitor@example.test';
    const handler = createZohoCallbackHandler({
      requireOperator: async () => AUTHORIZED_OPERATOR,
      getZohoConfig: () => TEST_ZOHO_CONFIG,
      getVaultConfig: () => TEST_VAULT_CONFIG,
      getDatabaseConfig: () => TEST_DB_CONFIG,
      getStateSecret: () => SYNTHETIC_STATE_SECRET,
      stateStore: new InMemoryOAuthStateStore(),
      now: () => {
        const error = new Error(sensitiveMessage);
        error.name = 'credential-secret-class-name';
        throw error;
      },
    });
    const stateMarker = 'state-value-never-log';
    const request = new Request(
      `http://localhost:3000/api/admin/integrations/zoho/callback?code=code-value-never-log&state=${stateMarker}`,
      { headers: { Cookie: `${ZOHO_OAUTH_STATE_COOKIE}=${stateMarker}` } }
    );
    const originalConsoleError = console.error;
    let diagnosticArgs: unknown[] = [];
    console.error = (...args) => {
      diagnosticArgs = args;
    };
    let response: Response;
    try {
      response = await handler(request);
    } finally {
      console.error = originalConsoleError;
    }

    assert.equal(response.status, 303);
    assert.ok(response.headers.get('Location')?.includes('zoho_error=callback_failed'));
    assert.ok(response.headers.get('Set-Cookie')?.includes('Max-Age=0'));
    const diagnostic = diagnosticArgs[1] as { stage: string; exceptionClass: string };
    assert.equal(diagnostic.stage, 'state_validation_and_consumption');
    assert.equal(diagnostic.exceptionClass, 'OtherError');
    const serializedDiagnostics = JSON.stringify(diagnosticArgs);
    for (const marker of [sensitiveMessage, stateMarker, 'code-value-never-log', 'callback?code=']) {
      assert.ok(!serializedDiagnostics.includes(marker), `diagnostic leaked sensitive marker: ${marker}`);
    }
  });

  await test('callback handler completes end-to-end exchange, encryption, and redirect', async () => {
    const store = new InMemoryOAuthStateStore();
    const now = 2000000;
    const validState = await createZohoOAuthState(TEST_OPERATOR_ID, DEMO_AGENCY_ID, SYNTHETIC_STATE_SECRET, store, now);

    let savedRecord = false;
    const mockFetcher: typeof fetch = async (input, init) => {
      const urlStr = String(input);
      if (urlStr.includes('/oauth/v2/token')) {
        return new Response(
          JSON.stringify({
            access_token: 'valid-access-token',
            refresh_token: 'valid-refresh-token',
            api_domain: 'https://www.zohoapis.com',
            expires_in: 3600,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (urlStr.includes('/crm/v6/org')) {
        return new Response(
          JSON.stringify({
            org: [{ id: 'org-test-123', company_name: 'Uqab Real Estate', primary_email: 'admin@uqab.test' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (urlStr.includes('/rest/v1/integrations')) {
        if (init?.method === 'GET') {
          return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (init?.method === 'POST') {
          savedRecord = true;
          return new Response(null, { status: 201 });
        }
      }
      return new Response('not found', { status: 404 });
    };

    const handler = createZohoCallbackHandler({
      requireOperator: async () => AUTHORIZED_OPERATOR,
      getZohoConfig: () => TEST_ZOHO_CONFIG,
      getVaultConfig: () => TEST_VAULT_CONFIG,
      getDatabaseConfig: () => TEST_DB_CONFIG,
      getStateSecret: () => SYNTHETIC_STATE_SECRET,
      stateStore: store,
      fetcher: mockFetcher,
      now: () => now + 1000,
    });

    const req = new Request(`http://localhost:3000/api/admin/integrations/zoho/callback?code=good-code&state=${encodeURIComponent(validState)}`, {
      headers: {
        Cookie: `${ZOHO_OAUTH_STATE_COOKIE}=${encodeURIComponent(validState)}`,
      },
    });

    const response = await handler(req);
    assert.equal(response.status, 303);
    assert.ok(response.headers.get('Location')?.includes('zoho_status=connected'));
    assert.equal(savedRecord, true, 'persisted encrypted integration to database');
  });

  await test('failed reconnect does not overwrite or wipe existing database record', async () => {
    let patchCalled = false;
    const mockFetcher: typeof fetch = async (input, init) => {
      const urlStr = String(input);
      if (urlStr.includes('/rest/v1/integrations')) {
        if (init?.method === 'GET') {
          return new Response(
            JSON.stringify([
              {
                id: 'b209970e-76fc-4cd1-88f0-a053e6b06a2a',
                integration_type: 'zoho_crm',
                name: 'Zoho CRM',
                is_enabled: true,
                endpoint_url: 'https://www.zohoapis.com',
                credentials_encrypted: '{"v":1,"kid":"v1","iv":"...","tag":"...","ciphertext":"..."}',
                encryption_key_version: 'v1',
                credentials_updated_at: '2026-11-13T20:00:00Z',
                config: {},
                last_status: 'connected',
                created_at: '2026-11-13T20:00:00Z',
                updated_at: '2026-11-13T20:00:00Z',
              },
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (init?.method === 'PATCH') {
          patchCalled = true;
          return new Response(null, { status: 500 });
        }
      }
      return new Response('not found', { status: 404 });
    };

    const result = await saveZohoCredentials({
      refreshToken: 'new-refresh-token',
      clientId: TEST_ZOHO_CONFIG.clientId,
      apiDomain: 'https://www.zohoapis.com',
      orgId: 'org-123',
      companyName: 'Test Org',
      primaryEmail: null,
      scopes: ['ZohoCRM.modules.leads.CREATE'],
      rawVaultKey: SYNTHETIC_VAULT_KEY,
      vaultKeyVersion: 'v1',
      databaseConfig: TEST_DB_CONFIG,
      fetcher: mockFetcher,
    });

    assert.equal(result.success, false);
    assert.equal(patchCalled, true);
  });

  await test('status handler returns safe JSON for authorized operator', async () => {
    const mockFetcher: typeof fetch = async () => {
      return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const handler = createZohoStatusHandler({
      requireOperator: async () => AUTHORIZED_OPERATOR,
      getDatabaseConfig: () => TEST_DB_CONFIG,
      fetcher: mockFetcher,
    });

    const response = await handler(new Request('http://localhost:3000/api/admin/integrations/zoho/status'));
    assert.equal(response.status, 200);
    const data = (await response.json()) as { connected: boolean };
    assert.equal(data.connected, false);
  });

  await test('disconnect handler enforces trusted origin, operator auth, and returns revocation status', async () => {
    const handler = createZohoDisconnectHandler({
      requireOperator: async () => AUTHORIZED_OPERATOR,
      hasTrustedOrigin: (origin) => origin === 'http://localhost:3000',
      getDatabaseConfig: () => TEST_DB_CONFIG,
      getVaultConfig: () => TEST_VAULT_CONFIG,
    });

    const untrustedReq = new Request('http://localhost:3000/api/admin/integrations/zoho/disconnect', {
      method: 'POST',
      headers: { Origin: 'http://evil.com' },
    });
    const untrustedRes = await handler(untrustedReq);
    assert.equal(untrustedRes.status, 403);

    const trustedReq = new Request('http://localhost:3000/api/admin/integrations/zoho/disconnect', {
      method: 'POST',
      headers: { Origin: 'http://localhost:3000' },
    });
    const trustedRes = await handler(trustedReq);
    assert.equal(trustedRes.status, 200);
    const json = (await trustedRes.json()) as { success: boolean; localDisconnected: boolean; remoteRevoked: boolean };
    assert.equal(json.success, true);
    assert.equal(json.localDisconnected, true);
  });

  // =========================================================================
  // Suite 9: Production Route Wiring — Durable State Store Mandatory
  // =========================================================================
  process.stdout.write('\n── Suite 9: Production Route Wiring ──────────────────────────────────\n');

  await test('createCentralRegistryOAuthStateStore returns CentralRegistryOAuthStateStore instance', () => {
    // Inject a valid synthetic config — does not contact any real Supabase.
    const store = createCentralRegistryOAuthStateStore(
      { supabaseUrl: 'https://test-registry.supabase.co', serviceRoleKey: 'synthetic-service-role-key' }
    );
    assert.ok(store instanceof CentralRegistryOAuthStateStore, 'must be a CentralRegistryOAuthStateStore');
  });

  await test('getCentralRegistryDatabaseConfig throws when CENTRAL_REGISTRY_SUPABASE_SERVICE_ROLE_KEY is missing', () => {
    // Test the underlying config function that createCentralRegistryOAuthStateStore delegates to
    // when no explicit config is passed. Using a mock env without the service role key.
    const envWithoutKey = {
      NODE_ENV: 'test',
      APP_URL: 'http://localhost:3000',
      CENTRAL_REGISTRY_SUPABASE_URL: 'https://test-registry.supabase.co',
      // CENTRAL_REGISTRY_SUPABASE_SERVICE_ROLE_KEY deliberately omitted
      DEMO_MODE_ENABLED: false,
      RATE_LIMIT_PER_MINUTE: 60,
      AI_MODEL_NAME: 'gemini-2.5-flash',
      TENANT_VAULT_KEY_VERSION: 'v1',
    } as unknown as ServerEnv;

    assert.throws(
      () => getCentralRegistryDatabaseConfig(envWithoutKey),
      /Central Registry database is not configured/,
      'must throw when service role key is absent'
    );
  });

  await test('authorize handler returns 503 when getStateStore throws (Central Registry unavailable)', async () => {
    const handler = createZohoAuthorizeHandler({
      requireOperator: async () => AUTHORIZED_OPERATOR,
      getZohoConfig: () => TEST_ZOHO_CONFIG,
      getStateSecret: () => SYNTHETIC_STATE_SECRET,
      getStateStore: () => {
        throw new Error('Central Registry unavailable');
      },
    });

    const response = await handler(new Request('http://localhost:3000/api/admin/integrations/zoho/authorize'));
    assert.equal(response.status, 503);
    const body = (await response.json()) as { error: string };
    assert.ok(body.error.length > 0, 'error message must be present');
  });

  await test('callback handler redirects to zoho_error=server_misconfigured when getStateStore throws', async () => {
    const handler = createZohoCallbackHandler({
      requireOperator: async () => AUTHORIZED_OPERATOR,
      getZohoConfig: () => TEST_ZOHO_CONFIG,
      getVaultConfig: () => TEST_VAULT_CONFIG,
      getDatabaseConfig: () => TEST_DB_CONFIG,
      getStateSecret: () => SYNTHETIC_STATE_SECRET,
      getStateStore: () => {
        throw new Error('Central Registry unavailable');
      },
    });

    const store = new InMemoryOAuthStateStore();
    const now = 3000000;
    const validState = await createZohoOAuthState(TEST_OPERATOR_ID, DEMO_AGENCY_ID, SYNTHETIC_STATE_SECRET, store, now);

    const req = new Request(
      `http://localhost:3000/api/admin/integrations/zoho/callback?code=mock-code&state=${encodeURIComponent(validState)}`,
      { headers: { Cookie: `${ZOHO_OAUTH_STATE_COOKIE}=${encodeURIComponent(validState)}` } }
    );
    const response = await handler(req);
    assert.equal(response.status, 303);
    assert.ok(
      response.headers.get('Location')?.includes('zoho_error=server_misconfigured'),
      'must redirect with server_misconfigured error'
    );
  });

  await test('authorize handler returns 503 when neither stateStore nor getStateStore is provided', async () => {
    // Directly construct handler without any store — simulates old unpatched route behavior.
    const handler = createZohoAuthorizeHandler({
      requireOperator: async () => AUTHORIZED_OPERATOR,
      getZohoConfig: () => TEST_ZOHO_CONFIG,
      getStateSecret: () => SYNTHETIC_STATE_SECRET,
      // No stateStore, no getStateStore
    });

    const response = await handler(new Request('http://localhost:3000/api/admin/integrations/zoho/authorize'));
    // Handler must reject because no durable store is configured.
    assert.equal(response.status, 503);
  });

  await test('InMemoryOAuthStateStore works correctly when explicitly injected as stateStore', async () => {
    // Verify that explicitly injecting InMemoryOAuthStateStore into the handler works end-to-end:
    // the handler writes a new state entry and that state can be consumed via verifyAndConsumeZohoOAuthState.
    const store = new InMemoryOAuthStateStore();
    const fakeNow = Date.now();

    const handler = createZohoAuthorizeHandler({
      requireOperator: async () => AUTHORIZED_OPERATOR,
      getZohoConfig: () => TEST_ZOHO_CONFIG,
      getStateSecret: () => SYNTHETIC_STATE_SECRET,
      stateStore: store,
      now: () => fakeNow,
    });

    const response = await handler(new Request('http://localhost:3000/api/admin/integrations/zoho/authorize'));
    assert.equal(response.status, 303);

    // Extract the state token from the Location header
    const location = response.headers.get('Location') ?? '';
    const authUrl = new URL(location);
    const stateToken = authUrl.searchParams.get('state');
    assert.ok(stateToken, 'Location must contain a state parameter');

    // The handler-generated state must be consumable from the same injected store
    const result = await verifyAndConsumeZohoOAuthState(
      stateToken!, TEST_OPERATOR_ID, DEMO_AGENCY_ID, SYNTHETIC_STATE_SECRET, store, fakeNow + 1000
    );
    assert.equal(result.valid, true, 'handler-generated state must be consumable from the injected InMemoryOAuthStateStore');
  });

  await test('CentralRegistryOAuthStateStore.consumeState returns false on non-200 RPC response', async () => {
    const failFetcher: typeof fetch = async () => new Response('Internal Server Error', { status: 500 });
    const store = new CentralRegistryOAuthStateStore(
      { supabaseUrl: 'https://test-registry.supabase.co', serviceRoleKey: 'synthetic-key' },
      failFetcher
    );

    const consumed = await store.consumeState({
      stateHash: 'abc123',
      operatorId: TEST_OPERATOR_ID,
      agencyId: DEMO_AGENCY_ID,
      provider: 'zoho_crm',
    });
    assert.equal(consumed, false, 'must return false (not throw) on RPC failure — consistent REPLAYED result');
  });

  await test('CentralRegistryOAuthStateStore.savePendingState throws on non-2xx POST response', async () => {
    const failFetcher: typeof fetch = async () => new Response('Conflict', { status: 409 });
    const store = new CentralRegistryOAuthStateStore(
      { supabaseUrl: 'https://test-registry.supabase.co', serviceRoleKey: 'synthetic-key' },
      failFetcher
    );

    await assert.rejects(
      () => store.savePendingState({
        stateHash: 'abc123',
        operatorId: TEST_OPERATOR_ID,
        agencyId: DEMO_AGENCY_ID,
        provider: 'zoho_crm',
        expiresAt: new Date(Date.now() + 600_000),
      }),
      /HTTP 409/,
      'must throw with HTTP status on save failure'
    );
  });

  await test('operator binding is enforced: state created for operator A cannot be consumed by operator B', async () => {
    const store = new InMemoryOAuthStateStore();
    const now = 5000000;
    const state = await createZohoOAuthState(TEST_OPERATOR_ID, DEMO_AGENCY_ID, SYNTHETIC_STATE_SECRET, store, now);

    const result = await verifyAndConsumeZohoOAuthState(
      state, OTHER_OPERATOR_ID, DEMO_AGENCY_ID, SYNTHETIC_STATE_SECRET, store, now + 1000
    );
    assert.equal(result.valid, false);
    if (!result.valid) {
      assert.ok(
        result.reason === 'OPERATOR_MISMATCH' || result.reason === 'REPLAYED',
        `expected OPERATOR_MISMATCH or REPLAYED, got ${result.reason}`
      );
    }
  });

  await test('agency binding is enforced: state created for Demo Agency cannot be consumed with wrong agency', async () => {
    const store = new InMemoryOAuthStateStore();
    const now = 6000000;
    const state = await createZohoOAuthState(TEST_OPERATOR_ID, DEMO_AGENCY_ID, SYNTHETIC_STATE_SECRET, store, now);

    const result = await verifyAndConsumeZohoOAuthState(
      state, TEST_OPERATOR_ID, OTHER_AGENCY_ID, SYNTHETIC_STATE_SECRET, store, now + 1000
    );
    assert.equal(result.valid, false);
    if (!result.valid) assert.equal(result.reason, 'AGENCY_MISMATCH');
  });

  // =========================================================================
  // Summary
  // =========================================================================
  const total = passed + failed;
  process.stdout.write(`\n${'─'.repeat(70)}\n`);
  process.stdout.write(`Tests: ${passed}/${total} passed`);
  if (failed > 0) {
    process.stdout.write(`, ${failed} FAILED`);
  }
  process.stdout.write('\n');

  if (failed > 0) {
    process.exit(1);
  }
}

runAllTests().catch((err) => {
  console.error('Fatal error in test suite:', err);
  process.exit(1);
});
