import assert from 'node:assert/strict';
import {
  createCronZohoDispatchHandler,
  extractBearerToken,
  verifyCronAuthorization,
  type CronDispatchResponse,
} from '../src/lib/api/cron-zoho-dispatch-handler.ts';
import { encryptZohoCredentials } from '../src/lib/integrations/zoho/zoho-storage.ts';
import { DEMO_AGENCY_ID } from '../src/modules/demo/demo-agency-identity.ts';
import type { DemoAgencyDatabaseConfig, ZohoOAuthConfig } from '../src/lib/env.ts';

const MOCK_CRON_SECRET = 'a'.repeat(32); // 32 characters

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const MOCK_DB_CONFIG: DemoAgencyDatabaseConfig = {
  supabaseUrl: 'https://test-demo.supabase.co',
  serviceRoleKey: 'test-service-role-key',
};
const MOCK_VAULT_KEY = 'hex:' + 'b'.repeat(64);
const MOCK_ZOHO_CONFIG: ZohoOAuthConfig = {
  clientId: 'mock-client-id',
  clientSecret: 'mock-client-secret',
  stateSecret: 'hex:' + 'c'.repeat(64),
  redirectUri: 'https://app.example/api/admin/integrations/zoho/callback',
  authHost: 'https://accounts.zoho.com',
  apiDomain: 'https://www.zohoapis.com',
};

const encResult = encryptZohoCredentials(
  { refreshToken: '1000.mock-refresh-token', clientId: MOCK_ZOHO_CONFIG.clientId },
  DEMO_AGENCY_ID,
  MOCK_VAULT_KEY,
  'v1'
);
if (!encResult.success) throw new Error('Mock fixture encryption failed');
const MOCK_ENCRYPTED_CREDS = encResult.encrypted;

function mockIntegrationRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'bbbcccdd-1111-4000-8000-000000000001',
    integration_type: 'zoho_crm',
    name: 'Zoho CRM',
    is_enabled: true,
    endpoint_url: 'https://www.zohoapis.com',
    credentials_encrypted: MOCK_ENCRYPTED_CREDS,
    encryption_key_version: 'v1',
    credentials_updated_at: '2026-11-14T08:00:00Z',
    config: { zoho_org_id: 'org-123', data_center: '.com', scopes: ['ZohoCRM.modules.leads.CREATE'] },
    last_dispatched_at: null,
    last_status: 'connected',
    created_at: '2026-11-14T08:00:00Z',
    updated_at: '2026-11-14T08:00:00Z',
    ...overrides,
  };
}

function mockConsentRow(leadId: string, overrides: Record<string, unknown> = {}) {
  return {
    id: '44444444-4444-4444-8444-444444444444',
    lead_id: leadId,
    action: 'granted',
    purpose: 'property_enquiry_follow_up',
    contact_channel: 'whatsapp',
    notice_version: 'contact-follow-up-v1',
    occurred_at: '2026-11-14T08:00:00Z',
    ...overrides,
  };
}

async function test(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`  ✓  ${name}`);
  } catch (err) {
    console.error(`  ✗  ${name}`);
    throw err;
  }
}

async function runAllTests() {
  console.log('======================================================================');
  console.log('Milestone 9M: Scheduled Zoho Outbox Dispatcher Route Test Suite');
  console.log('======================================================================\n');

  // ─────────────────────────────────────────────────────────────────────────────
  // Suite 1: Authentication & Authorization Unit Tests
  // ─────────────────────────────────────────────────────────────────────────────
  console.log('── Suite 1: Bearer Token Extraction & Constant-Time Verification ─────');

  await test('extractBearerToken extracts token from valid Bearer header', async () => {
    assert.equal(extractBearerToken('Bearer my-secret-token'), 'my-secret-token');
    assert.equal(extractBearerToken('bearer my-secret-token'), 'my-secret-token');
    assert.equal(extractBearerToken('BEARER   my-secret-token  '), 'my-secret-token');
  });

  await test('extractBearerToken rejects null, Basic, or malformed headers', async () => {
    assert.equal(extractBearerToken(null), null);
    assert.equal(extractBearerToken(''), null);
    assert.equal(extractBearerToken('Basic dXNlcjpwYXNz'), null);
    assert.equal(extractBearerToken('Bearer'), null);
  });

  await test('verifyCronAuthorization returns true for valid secret', async () => {
    assert.equal(verifyCronAuthorization(`Bearer ${MOCK_CRON_SECRET}`, MOCK_CRON_SECRET), true);
  });

  await test('verifyCronAuthorization returns false for wrong secret or length mismatch', async () => {
    assert.equal(verifyCronAuthorization('Bearer wrong-secret', MOCK_CRON_SECRET), false);
    assert.equal(verifyCronAuthorization(`Bearer ${MOCK_CRON_SECRET}extra`, MOCK_CRON_SECRET), false);
    assert.equal(verifyCronAuthorization(null, MOCK_CRON_SECRET), false);
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // Suite 2: Route Endpoint Security & Auth Enforcement (Phase 7 Tests 1–4)
  // ─────────────────────────────────────────────────────────────────────────────
  console.log('\n── Suite 2: Cron Route Authentication Enforcement ───────────────────');

  await test('Test 1: Unauthorized invocation (missing Authorization header) returns 401', async () => {
    const handler = createCronZohoDispatchHandler({
      cronSecret: MOCK_CRON_SECRET,
      databaseConfig: MOCK_DB_CONFIG,
      vaultKey: MOCK_VAULT_KEY,
      zohoConfig: MOCK_ZOHO_CONFIG,
    });

    const request = new Request('https://app.example/api/internal/cron/zoho-dispatch', {
      method: 'GET',
    });
    const response = await handler(request);
    assert.equal(response.status, 401);
    const body: CronDispatchResponse = await response.json();
    assert.equal(body.success, false);
    if (!body.success) {
      assert.equal(body.error.code, 'UNAUTHORIZED');
    }
  });

  await test('Test 2: Missing cron secret configuration returns 503', async () => {
    const handler = createCronZohoDispatchHandler({
      cronSecret: '', // Unconfigured
      databaseConfig: MOCK_DB_CONFIG,
      vaultKey: MOCK_VAULT_KEY,
      zohoConfig: MOCK_ZOHO_CONFIG,
    });

    const request = new Request('https://app.example/api/internal/cron/zoho-dispatch', {
      method: 'GET',
      headers: { Authorization: `Bearer ${MOCK_CRON_SECRET}` },
    });
    const response = await handler(request);
    assert.equal(response.status, 503);
    const body: CronDispatchResponse = await response.json();
    assert.equal(body.success, false);
    if (!body.success) {
      assert.equal(body.error.code, 'CRON_NOT_CONFIGURED');
    }
  });

  await test('Test 3: Valid authenticated invocation passes auth gate', async () => {
    const handler = createCronZohoDispatchHandler({
      cronSecret: MOCK_CRON_SECRET,
      databaseConfig: MOCK_DB_CONFIG,
      vaultKey: MOCK_VAULT_KEY,
      zohoConfig: MOCK_ZOHO_CONFIG,
      checkDbAvailability: async () => true,
      fetcher: async (input) => {
        // claim_lead_events returns empty array
        if (String(input).includes('/rpc/claim_lead_events')) {
          return Response.json([]);
        }
        return new Response('Not found', { status: 404 });
      },
    });

    const request = new Request('https://app.example/api/internal/cron/zoho-dispatch', {
      method: 'GET',
      headers: { Authorization: `Bearer ${MOCK_CRON_SECRET}` },
    });
    const response = await handler(request);
    assert.equal(response.status, 200);
    const body: CronDispatchResponse = await response.json();
    assert.equal(body.success, true);
  });

  await test('Test 4: Invalid authentication returns 401', async () => {
    const handler = createCronZohoDispatchHandler({
      cronSecret: MOCK_CRON_SECRET,
      databaseConfig: MOCK_DB_CONFIG,
      vaultKey: MOCK_VAULT_KEY,
      zohoConfig: MOCK_ZOHO_CONFIG,
    });

    const request = new Request('https://app.example/api/internal/cron/zoho-dispatch', {
      method: 'GET',
      headers: { Authorization: 'Bearer totally-invalid-token-1234567890' },
    });
    const response = await handler(request);
    assert.equal(response.status, 401);
    const body: CronDispatchResponse = await response.json();
    assert.equal(body.success, false);
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // Suite 3: Infrastructure & Availability Guards (Phase 7 Tests 5–6)
  // ─────────────────────────────────────────────────────────────────────────────
  console.log('\n── Suite 3: Infrastructure & Database Availability Guards ───────────');

  await test('Test 5: Runtime initialization failure (missing vault key) returns 503', async () => {
    const handler = createCronZohoDispatchHandler({
      cronSecret: MOCK_CRON_SECRET,
      databaseConfig: MOCK_DB_CONFIG,
      vaultKey: undefined, // Missing vault key
      zohoConfig: MOCK_ZOHO_CONFIG,
    });

    const request = new Request('https://app.example/api/internal/cron/zoho-dispatch', {
      method: 'GET',
      headers: { Authorization: `Bearer ${MOCK_CRON_SECRET}` },
    });
    const response = await handler(request);
    assert.equal(response.status, 503);
    const body: CronDispatchResponse = await response.json();
    assert.equal(body.success, false);
    if (!body.success) {
      assert.ok(
        body.error.code === 'VAULT_NOT_CONFIGURED' || body.error.code === 'RUNTIME_INIT_FAILED',
        `Expected VAULT_NOT_CONFIGURED or RUNTIME_INIT_FAILED, got ${body.error.code}`
      );
    }
  });

  await test('Test 6: RPC/database unavailable returns 503 and reports failure', async () => {
    const handler = createCronZohoDispatchHandler({
      cronSecret: MOCK_CRON_SECRET,
      databaseConfig: MOCK_DB_CONFIG,
      vaultKey: MOCK_VAULT_KEY,
      zohoConfig: MOCK_ZOHO_CONFIG,
      checkDbAvailability: async () => false, // Database check fails
    });

    const request = new Request('https://app.example/api/internal/cron/zoho-dispatch', {
      method: 'GET',
      headers: { Authorization: `Bearer ${MOCK_CRON_SECRET}` },
    });
    const response = await handler(request);
    assert.equal(response.status, 503);
    const body: CronDispatchResponse = await response.json();
    assert.equal(body.success, false);
    if (!body.success) {
      assert.equal(body.error.code, 'DATABASE_UNAVAILABLE');
    }
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // Suite 4: Dispatch Execution & Batch Processing (Phase 7 Tests 7–10)
  // ─────────────────────────────────────────────────────────────────────────────
  console.log('\n── Suite 4: Dispatch Execution, Batch Processing & Aggregates ───────');

  const sampleLead = {
    id: '11111111-1111-4111-8111-111111111111',
    full_name: 'Sara Khan',
    email: 'sara@example.com',
    phone: '+971501112233',
    preferred_contact_channel: 'whatsapp',
    created_at: new Date().toISOString(),
    external_crm_lead_id: null,
  };

  const sampleEvent = {
    id: '22222222-2222-4222-8222-222222222222',
    lead_id: sampleLead.id,
    conversation_id: '33333333-3333-4333-8333-333333333333',
    event_type: 'lead.captured',
    payload: { lead_id: sampleLead.id },
    status: 'processing',
    attempt_count: 1,
    max_attempts: 5,
    next_retry_at: new Date().toISOString(),
    locked_at: new Date().toISOString(),
    locked_by: 'cron-zoho-dispatcher',
    lease_timeout_at: new Date(Date.now() + 60_000).toISOString(),
    last_error: null,
    dispatched_at: null,
    idempotency_key: 'lead_event_capture_test',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  await test('Test 7: Successful batch dispatch returns 200 with aggregate metrics', async () => {
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);

      if (url.includes('/rest/v1/lead_events?select=id&limit=1')) {
        return new Response(null, { status: 200 });
      }
      if (url.includes('/rpc/claim_lead_events')) {
        return Response.json([sampleEvent]);
      }
      if (url.includes('/lead_contact_consent_events')) {
        return Response.json([mockConsentRow(sampleLead.id)]);
      }
      if (url.includes('/leads')) {
        return Response.json([sampleLead]);
      }
      if (url.includes('/integrations')) {
        return Response.json([mockIntegrationRow()]);
      }
      if (url.includes('/oauth/v2/token')) {
        return Response.json({ access_token: 'fresh-zoho-token', api_domain: 'https://www.zohoapis.com', expires_in: 3600 });
      }
      if (url.includes('/crm/v6/Leads')) {
        return Response.json({ data: [{ code: 'SUCCESS', details: { id: 'zoho-lead-123' } }] });
      }
      if (url.includes('/rpc/record_lead_crm_sync')) {
        return Response.json(true);
      }
      if (url.includes('/lead_events')) {
        return new Response(null, { status: 204 });
      }
      return new Response('Not found', { status: 404 });
    };

    const handler = createCronZohoDispatchHandler({
      cronSecret: MOCK_CRON_SECRET,
      databaseConfig: MOCK_DB_CONFIG,
      vaultKey: MOCK_VAULT_KEY,
      zohoConfig: MOCK_ZOHO_CONFIG,
      checkDbAvailability: async () => true,
      fetcher,
    });

    const request = new Request('https://app.example/api/internal/cron/zoho-dispatch', {
      method: 'GET',
      headers: { Authorization: `Bearer ${MOCK_CRON_SECRET}` },
    });
    const response = await handler(request);
    assert.equal(response.status, 200);
    const body: CronDispatchResponse = await response.json();
    assert.equal(body.success, true);
    if (body.success) {
      assert.equal(body.data.processed, 1);
      assert.equal(body.data.synced, 1);
      assert.equal(body.data.failed, 0);
      assert.equal(body.data.deadLettered, 0);
      assert.equal(body.data.workerId, 'cron-zoho-dispatcher');
      assert.equal(body.data.batchSize, 10);
      assert.ok(typeof body.data.durationMs === 'number');
    }
  });

  await test('Test 8: Partial batch failure reports accurate counts', async () => {
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);

      if (url.includes('/rpc/claim_lead_events')) {
        return Response.json([sampleEvent]);
      }
      if (url.includes('/lead_contact_consent_events')) {
        return Response.json([mockConsentRow(sampleLead.id)]);
      }
      if (url.includes('/leads')) {
        return Response.json([sampleLead]);
      }
      if (url.includes('/integrations')) {
        return Response.json([mockIntegrationRow()]);
      }
      if (url.includes('/oauth/v2/token')) {
        return Response.json({ access_token: 'fresh-zoho-token', api_domain: 'https://www.zohoapis.com', expires_in: 3600 });
      }
      if (url.includes('/crm/v6/Leads')) {
        // Return retryable 500 error from Zoho
        return new Response('Zoho internal error', { status: 500 });
      }
      if (url.includes('/lead_events')) {
        return new Response(null, { status: 204 });
      }
      return new Response('Not found', { status: 404 });
    };

    const handler = createCronZohoDispatchHandler({
      cronSecret: MOCK_CRON_SECRET,
      databaseConfig: MOCK_DB_CONFIG,
      vaultKey: MOCK_VAULT_KEY,
      zohoConfig: MOCK_ZOHO_CONFIG,
      checkDbAvailability: async () => true,
      fetcher,
    });

    const request = new Request('https://app.example/api/internal/cron/zoho-dispatch', {
      method: 'GET',
      headers: { Authorization: `Bearer ${MOCK_CRON_SECRET}` },
    });
    const response = await handler(request);
    assert.equal(response.status, 200);
    const body: CronDispatchResponse = await response.json();
    assert.equal(body.success, true);
    if (body.success) {
      assert.equal(body.data.processed, 1);
      assert.equal(body.data.synced, 0);
      assert.equal(body.data.failed, 1, 'Failed count must record the failed lead event');
      assert.equal(body.data.deadLettered, 0);
    }
  });

  await test('Test 9: Empty queue returns 200 with zero metrics', async () => {
    const handler = createCronZohoDispatchHandler({
      cronSecret: MOCK_CRON_SECRET,
      databaseConfig: MOCK_DB_CONFIG,
      vaultKey: MOCK_VAULT_KEY,
      zohoConfig: MOCK_ZOHO_CONFIG,
      checkDbAvailability: async () => true,
      fetcher: async (input) => {
        if (String(input).includes('/rpc/claim_lead_events')) {
          return Response.json([]);
        }
        return new Response('Not found', { status: 404 });
      },
    });

    const request = new Request('https://app.example/api/internal/cron/zoho-dispatch', {
      method: 'GET',
      headers: { Authorization: `Bearer ${MOCK_CRON_SECRET}` },
    });
    const response = await handler(request);
    assert.equal(response.status, 200);
    const body: CronDispatchResponse = await response.json();
    assert.equal(body.success, true);
    if (body.success) {
      assert.equal(body.data.processed, 0);
      assert.equal(body.data.synced, 0);
      assert.equal(body.data.failed, 0);
      assert.equal(body.data.deadLettered, 0);
    }
  });

  await test('Test 10: Aggregate response matches contract strictly', async () => {
    const handler = createCronZohoDispatchHandler({
      cronSecret: MOCK_CRON_SECRET,
      databaseConfig: MOCK_DB_CONFIG,
      vaultKey: MOCK_VAULT_KEY,
      zohoConfig: MOCK_ZOHO_CONFIG,
      checkDbAvailability: async () => true,
      batchSize: 20,
      workerId: 'custom-worker-id',
      fetcher: async (input) => {
        if (String(input).includes('/rpc/claim_lead_events')) return Response.json([]);
        return new Response('Not found', { status: 404 });
      },
    });

    const request = new Request('https://app.example/api/internal/cron/zoho-dispatch', {
      method: 'POST',
      headers: { Authorization: `Bearer ${MOCK_CRON_SECRET}` },
    });
    const response = await handler(request);
    assert.equal(response.status, 200);
    const body: unknown = await response.json();
    assert.ok(isRecord(body));
    assert.deepEqual(Object.keys(body).sort(), ['data', 'success']);
    const data = body['data'];
    assert.ok(isRecord(data));
    assert.deepEqual(Object.keys(data).sort(), [
      'batchSize',
      'deadLettered',
      'durationMs',
      'failed',
      'processed',
      'synced',
      'workerId',
    ]);
    assert.equal(data['workerId'], 'custom-worker-id');
    assert.equal(data['batchSize'], 20);
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // Suite 5: Zero PII and Secrets Leakage Audit (Phase 7 Test 11)
  // ─────────────────────────────────────────────────────────────────────────────
  console.log('\n── Suite 5: PII, Credential & Header Leakage Audit ──────────────────');

  await test('Test 11: No PII, bearer tokens, or credentials in response or logs', async () => {
    const loggedMessages: string[] = [];
    const originalLog = console.log;
    const originalError = console.error;
    console.log = (...args) => loggedMessages.push(args.map(String).join(' '));
    console.error = (...args) => loggedMessages.push(args.map(String).join(' '));

    try {
      const handler = createCronZohoDispatchHandler({
        cronSecret: MOCK_CRON_SECRET,
        databaseConfig: MOCK_DB_CONFIG,
        vaultKey: MOCK_VAULT_KEY,
        zohoConfig: MOCK_ZOHO_CONFIG,
        checkDbAvailability: async () => true,
        fetcher: async (input) => {
          if (String(input).includes('/rpc/claim_lead_events')) return Response.json([]);
          return new Response('Not found', { status: 404 });
        },
      });

      const request = new Request('https://app.example/api/internal/cron/zoho-dispatch', {
        method: 'GET',
        headers: { Authorization: `Bearer ${MOCK_CRON_SECRET}` },
      });
      const response = await handler(request);
      const rawBody = await response.text();

      // Check that response contains NO secret, no token, no PII
      assert.ok(!rawBody.includes(MOCK_CRON_SECRET), 'Response must not contain CRON_SECRET');
      assert.ok(!rawBody.includes('sara@example.com'), 'Response must not contain lead email');
      assert.ok(!rawBody.includes('+971501112233'), 'Response must not contain lead phone');

      // Check logs
      const combinedLogs = loggedMessages.join('\n');
      assert.ok(!combinedLogs.includes(MOCK_CRON_SECRET), 'Logs must not contain CRON_SECRET');
      assert.ok(!combinedLogs.includes('Bearer'), 'Logs must not contain Authorization Bearer header');
      assert.ok(!combinedLogs.includes('sara@example.com'), 'Logs must not contain visitor email');
      assert.ok(!combinedLogs.includes('+971501112233'), 'Logs must not contain visitor phone');
      assert.ok(!combinedLogs.includes(MOCK_VAULT_KEY), 'Logs must not contain vault key');
    } finally {
      console.log = originalLog;
      console.error = originalError;
    }
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // Suite 6: Concurrent Dispatch Safety via Atomic Claiming (Phase 7 Test 12)
  // ─────────────────────────────────────────────────────────────────────────────
  console.log('\n── Suite 6: Concurrent Invocations Safety via Atomic RPC ────────────');

  await test('Test 12: Concurrent cron invocations safely partition work via atomic claim', async () => {
    // Both cron instances share the same database; simulate the database claiming distinct events
    let claimCounter = 0;
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/rest/v1/lead_events?select=id&limit=1')) return new Response(null, { status: 200 });

      if (url.includes('/rpc/claim_lead_events')) {
        claimCounter++;
        // First worker gets event 1, second worker gets event 2 (atomic claim partition)
        const eventId = claimCounter === 1
          ? 'aaaaaaaa-1111-4000-8000-000000000001'
          : 'bbbbbbbb-2222-4000-8000-000000000002';
        return Response.json([{ ...sampleEvent, id: eventId, idempotency_key: `key-${eventId}` }]);
      }
      if (url.includes('/lead_contact_consent_events')) return Response.json([mockConsentRow(sampleLead.id)]);
      if (url.includes('/leads')) return Response.json([sampleLead]);
      if (url.includes('/integrations')) {
        return Response.json([mockIntegrationRow()]);
      }
      if (url.includes('/oauth/v2/token')) {
        return Response.json({ access_token: 'fresh-zoho-token', api_domain: 'https://www.zohoapis.com', expires_in: 3600 });
      }
      if (url.includes('/crm/v6/Leads')) {
        return Response.json({ data: [{ code: 'SUCCESS', details: { id: `crm-${claimCounter}` } }] });
      }
      if (url.includes('/rpc/record_lead_crm_sync')) return Response.json(true);
      if (url.includes('/lead_events')) return new Response(null, { status: 204 });
      return new Response('Not found', { status: 404 });
    };

    const handlerA = createCronZohoDispatchHandler({
      cronSecret: MOCK_CRON_SECRET,
      databaseConfig: MOCK_DB_CONFIG,
      vaultKey: MOCK_VAULT_KEY,
      zohoConfig: MOCK_ZOHO_CONFIG,
      checkDbAvailability: async () => true,
      workerId: 'cron-worker-A',
      fetcher,
    });

    const handlerB = createCronZohoDispatchHandler({
      cronSecret: MOCK_CRON_SECRET,
      databaseConfig: MOCK_DB_CONFIG,
      vaultKey: MOCK_VAULT_KEY,
      zohoConfig: MOCK_ZOHO_CONFIG,
      checkDbAvailability: async () => true,
      workerId: 'cron-worker-B',
      fetcher,
    });

    // Run both handlers concurrently
    const [resA, resB] = await Promise.all([
      handlerA(new Request('https://app.example/api/internal/cron/zoho-dispatch', {
        method: 'GET',
        headers: { Authorization: `Bearer ${MOCK_CRON_SECRET}` },
      })),
      handlerB(new Request('https://app.example/api/internal/cron/zoho-dispatch', {
        method: 'GET',
        headers: { Authorization: `Bearer ${MOCK_CRON_SECRET}` },
      })),
    ]);

    assert.equal(resA.status, 200);
    assert.equal(resB.status, 200);

    const bodyA: CronDispatchResponse = await resA.json();
    const bodyB: CronDispatchResponse = await resB.json();

    assert.equal(bodyA.success, true);
    assert.equal(bodyB.success, true);
    if (bodyA.success && bodyB.success) {
      assert.equal(bodyA.data.synced, 1);
      assert.equal(bodyB.data.synced, 1);
      assert.equal(bodyA.data.workerId, 'cron-worker-A');
      assert.equal(bodyB.data.workerId, 'cron-worker-B');
    }
  });

  console.log('\n======================================================================');
  console.log('ALL 12 CRON ROUTE TESTS PASSED');
  console.log('======================================================================');
}

runAllTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('\n❌ Cron route tests failed:', err);
    process.exit(1);
  });
