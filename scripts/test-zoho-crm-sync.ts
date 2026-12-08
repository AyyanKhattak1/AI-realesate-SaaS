/**
 * Test Suite: Zoho CRM Lead Synchronization (Milestone 9B)
 *
 * Covers:
 * 1.  refreshZohoAccessToken – success, network failure, invalid_token, rate limit
 * 2.  mapLeadToZohoPayload   – field mapping, name splitting, description content
 * 3.  verifyLeadContactConsent – granted, withdrawn, missing, network failure
 * 4.  createZohoLead         – success, duplicate de-duplication, auth expiry, rate limit, 500
 * 5.  syncLeadToZohoCRM      – happy path, idempotency guard, consent gate, token refresh, DB patch
 * 6.  enqueueLeadEvent       – insert on success, ignore-duplicates behaviour
 * 7.  dispatchPendingLeadEvents – synced, dead-letter on non-retryable error, exponential backoff
 * 8.  SupabaseLeadService    – captureLead fires sync + enqueue; consent gate propagates
 *
 * Run with:
 *   node --no-warnings --experimental-strip-types \
 *        --experimental-loader ./scripts/server-only-test-loader.mjs \
 *        scripts/test-zoho-crm-sync.ts
 */

import assert from 'node:assert/strict';
import {
  refreshZohoAccessToken,
  mapLeadToZohoPayload,
  verifyLeadContactConsent,
  createZohoLead,
  syncLeadToZohoCRM,
  enqueueLeadEvent,
  dispatchPendingLeadEvents,
  claimLeadEvents,
  clearZohoTokenCache,
  persistLeadCrmSyncResult,
} from '../src/lib/integrations/zoho/zoho-sync.ts';
import {
  encryptZohoCredentials,
} from '../src/lib/integrations/zoho/zoho-storage.ts';
import { ZOHO_AUTH_HOST, ZOHO_DEFAULT_API_DOMAIN } from '../src/lib/integrations/zoho/zoho-oauth.ts';
import { SupabaseLeadService } from '../src/modules/demo/supabase-lead-service.ts';
import { DEMO_AGENCY_ID } from '../src/modules/demo/demo-agency-identity.ts';
import type { DemoAgencyDatabaseConfig, ZohoOAuthConfig, VaultEncryptionConfig } from '../src/lib/env.ts';
import type { Lead } from '../src/types/database.ts';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const SYNTHETIC_VAULT_KEY = 'hex:a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebfc0';
const TEST_LEAD_ID = 'aaaabbbb-0001-4000-8000-000000000001';
const TEST_CONV_ID  = 'aaaabbbb-0002-4000-8000-000000000002';
const TEST_IDEM_KEY = 'aaaabbbb-0003-4000-8000-000000000003';
const TEST_EVENT_ID = 'ccccdddd-0001-4000-8000-000000000001';
const CONSENT_NOTICE_VERSION = 'contact-follow-up-v1';

const TEST_DB_CONFIG: DemoAgencyDatabaseConfig = {
  supabaseUrl: 'https://test-agency.supabase.co',
  serviceRoleKey: 'test-service-role-key',
};

const TEST_ZOHO_CONFIG: ZohoOAuthConfig = {
  clientId: '1000.TESTCLIENTID',
  clientSecret: 'synthetic_client_secret',
  stateSecret: 'hex:0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20',
  redirectUri: 'http://localhost:3000/api/admin/integrations/zoho/callback',
  authHost: ZOHO_AUTH_HOST,
  apiDomain: ZOHO_DEFAULT_API_DOMAIN,
};

const TEST_VAULT_CONFIG: VaultEncryptionConfig = {
  rawKey: SYNTHETIC_VAULT_KEY,
  keyVersion: 'v1',
};

/** Minimal Lead fixture representing a full-qualified prospect */
const FULL_LEAD: Lead = {
  id: TEST_LEAD_ID,
  full_name: 'Sarah Al-Mansouri',
  email: 'sarah@example.test',
  phone: '+971501234567',
  preferred_contact_channel: 'whatsapp',
  intent: 'buy',
  budget_min: 1_500_000,
  budget_max: 2_500_000,
  currency: 'AED',
  target_locations: ['Dubai Marina', 'JBR'],
  target_property_types: ['apartment'],
  bedrooms_preference: 2,
  timeline: '3 months',
  financing_status: 'pre-approved',
  qualification_status: 'qualified',
  qualification_score: 82,
  qualification_notes: 'High intent, pre-approved finance',
  external_crm_lead_id: null,
  last_synced_to_crm_at: null,
  created_at: '2026-11-14T10:00:00Z',
  updated_at: '2026-11-14T10:00:00Z',
};

/** Lead with only minimal required fields */
const MINIMAL_LEAD: Lead = {
  ...FULL_LEAD,
  full_name: null,
  email: null,
  intent: null,
  budget_min: null,
  budget_max: null,
  currency: null,
  target_locations: [],
  target_property_types: [],
  bedrooms_preference: null,
  timeline: null,
  financing_status: null,
  preferred_contact_channel: null,
  qualification_score: null,
  qualification_notes: null,
};

/** Lead already synced to Zoho */
const ALREADY_SYNCED_LEAD: Lead = {
  ...FULL_LEAD,
  external_crm_lead_id: 'zoho-crm-lead-id-123',
  last_synced_to_crm_at: '2026-11-14T09:00:00Z',
};

// ---------------------------------------------------------------------------
// Helpers – build encrypted integration row for mocks
// ---------------------------------------------------------------------------

function buildEncryptedCredentials(): string {
  const enc = encryptZohoCredentials(
    { refreshToken: '1000.synthetic-refresh-token', clientId: TEST_ZOHO_CONFIG.clientId },
    DEMO_AGENCY_ID,
    SYNTHETIC_VAULT_KEY,
    'v1'
  );
  if (!enc.success) throw new Error('fixture encryption failed');
  return enc.encrypted;
}

const ENCRYPTED_CREDS = buildEncryptedCredentials();

function integrationRow(overrides: Record<string, unknown> = {}): object {
  return {
    id: 'bbbcccdd-1111-4000-8000-000000000001',
    integration_type: 'zoho_crm',
    name: 'Zoho CRM',
    is_enabled: true,
    endpoint_url: ZOHO_DEFAULT_API_DOMAIN,
    credentials_encrypted: ENCRYPTED_CREDS,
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

function consentRow(action: 'granted' | 'withdrawn' = 'granted'): object {
  return {
    id: 'cccc1111-0001-4000-8000-000000000001',
    lead_id: TEST_LEAD_ID,
    action,
    purpose: 'property_enquiry_follow_up',
    contact_channel: 'whatsapp',
    notice_version: 'v1',
    occurred_at: '2026-11-14T10:00:00Z',
  };
}

function zohoCreateSuccess(leadId = 'zoho-crm-new-lead-999'): object {
  return {
    data: [{
      code: 'SUCCESS',
      status: 'success',
      details: { id: leadId },
      message: 'record added',
    }],
  };
}

function zohoCreateDuplicate(existingId = 'zoho-crm-existing-999'): object {
  return {
    data: [{
      code: 'DUPLICATE_DATA',
      status: 'error',
      details: { id: existingId },
      message: 'duplicate data',
    }],
  };
}

// ---------------------------------------------------------------------------
// Test Runner
// ---------------------------------------------------------------------------

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  clearZohoTokenCache();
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

// ---------------------------------------------------------------------------
// Suite 1: refreshZohoAccessToken
// ---------------------------------------------------------------------------

async function runSuite1(): Promise<void> {
  process.stdout.write('\n── Suite 1: refreshZohoAccessToken ───────────────────────────────────\n');

  await test('returns new access token and api_domain on 200 success', async () => {
    const fetcher: typeof fetch = async () =>
      new Response(JSON.stringify({
        access_token: 'new-access-token-abc',
        api_domain: 'https://www.zohoapis.com',
        expires_in: 3600,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });

    const result = await refreshZohoAccessToken({
      clientId: TEST_ZOHO_CONFIG.clientId,
      clientSecret: TEST_ZOHO_CONFIG.clientSecret,
      refreshToken: 'synthetic-refresh-token',
      authHost: TEST_ZOHO_CONFIG.authHost,
      fetcher,
    });

    assert.equal(result.success, true);
    if (result.success) {
      assert.equal(result.accessToken, 'new-access-token-abc');
      assert.equal(result.apiDomain, 'https://www.zohoapis.com');
      assert.equal(result.expiresIn, 3600);
    }
  });

  await test('returns NETWORK_ERROR on network failure', async () => {
    const fetcher: typeof fetch = async () => { throw new Error('Network timeout'); };
    const result = await refreshZohoAccessToken({
      clientId: 'x', clientSecret: 'y', refreshToken: 'z', fetcher,
    });
    assert.equal(result.success, false);
    if (!result.success) assert.equal(result.error, 'NETWORK_ERROR');
  });

  await test('returns INVALID_TOKEN when Zoho responds with invalid_code', async () => {
    const fetcher: typeof fetch = async () =>
      new Response(JSON.stringify({ error: 'invalid_code' }), { status: 200 });
    const result = await refreshZohoAccessToken({
      clientId: 'x', clientSecret: 'y', refreshToken: 'z', fetcher,
    });
    assert.equal(result.success, false);
    if (!result.success) assert.equal(result.error, 'INVALID_TOKEN');
  });

  await test('returns REFRESH_FAILED when Zoho responds with HTTP 400', async () => {
    const fetcher: typeof fetch = async () =>
      new Response(JSON.stringify({ error: 'invalid_client' }), { status: 400 });
    const result = await refreshZohoAccessToken({
      clientId: 'x', clientSecret: 'y', refreshToken: 'z', fetcher,
    });
    assert.equal(result.success, false);
    if (!result.success) assert.equal(result.error, 'REFRESH_FAILED');
  });

  await test('returns REFRESH_FAILED when api_domain fails strict validation', async () => {
    const fetcher: typeof fetch = async () =>
      new Response(JSON.stringify({
        access_token: 'token',
        api_domain: 'https://evil.zohoapis.com', // wrong subdomain
        expires_in: 3600,
      }), { status: 200 });
    const result = await refreshZohoAccessToken({
      clientId: 'x', clientSecret: 'y', refreshToken: 'z', fetcher,
    });
    assert.equal(result.success, false);
    if (!result.success) assert.equal(result.error, 'REFRESH_FAILED');
  });
}

// ---------------------------------------------------------------------------
// Suite 2: mapLeadToZohoPayload – Field Mapping
// ---------------------------------------------------------------------------

async function runSuite2(): Promise<void> {
  process.stdout.write('\n── Suite 2: mapLeadToZohoPayload – Field Mapping ─────────────────────\n');

  await test('maps full lead name to First_Name + Last_Name correctly', () => {
    const payload = mapLeadToZohoPayload(FULL_LEAD);
    assert.equal(payload.Last_Name, 'Al-Mansouri');
    assert.equal(payload.First_Name, 'Sarah');
    assert.equal(payload.Email, 'sarah@example.test');
    assert.equal(payload.Phone, '+971501234567');
    assert.equal(payload.Lead_Source, 'UqabAI Assistant');
  });

  await test('maps single-word name to Last_Name only, First_Name undefined', () => {
    const lead = { ...FULL_LEAD, full_name: 'Mohammed' };
    const payload = mapLeadToZohoPayload(lead);
    assert.equal(payload.Last_Name, 'Mohammed');
    assert.equal(payload.First_Name, undefined);
  });

  await test('falls back to phone-based Last_Name when full_name is null', () => {
    const payload = mapLeadToZohoPayload(MINIMAL_LEAD);
    assert.ok(payload.Last_Name.includes(MINIMAL_LEAD.phone!.slice(-4)));
    assert.equal(payload.First_Name, undefined);
  });

  await test('description includes intent, budget, locations, timeline', () => {
    const payload = mapLeadToZohoPayload(FULL_LEAD);
    assert.ok(payload.Description.includes('BUY'), 'intent');
    assert.ok(payload.Description.includes('1,500,000'), 'budget_min');
    assert.ok(payload.Description.includes('Dubai Marina'), 'locations');
    assert.ok(payload.Description.includes('3 months'), 'timeline');
    assert.ok(payload.Description.includes('pre-approved'), 'financing');
  });

  await test('description includes consent notice version when record supplied', () => {
    const consent = { notice_version: 'v1', occurred_at: '2026-11-14T10:00:00Z' };
    const payload = mapLeadToZohoPayload(FULL_LEAD, consent);
    assert.ok(payload.Description.includes('v1'), 'notice version');
    assert.ok(payload.Description.includes('2026-11-14'), 'occurred_at');
  });

  await test('description does not include raw tokens or encrypted data', () => {
    const payload = mapLeadToZohoPayload(FULL_LEAD, { notice_version: 'v1' });
    assert.ok(!payload.Description.includes('refreshToken'), 'no refreshToken');
    assert.ok(!payload.Description.includes('ciphertext'), 'no ciphertext');
  });

  await test('handles empty arrays for locations and property_types gracefully', () => {
    const payload = mapLeadToZohoPayload(MINIMAL_LEAD);
    assert.ok(!payload.Description.includes('Preferred Locations'), 'no empty locations');
    assert.ok(!payload.Description.includes('Property Types'), 'no empty types');
  });
}

// ---------------------------------------------------------------------------
// Suite 3: verifyLeadContactConsent
// ---------------------------------------------------------------------------

async function runSuite3(): Promise<void> {
  process.stdout.write('\n── Suite 3: verifyLeadContactConsent ─────────────────────────────────\n');

  await test('returns consentGranted=true for a granted consent row', async () => {
    const fetcher: typeof fetch = async () =>
      new Response(JSON.stringify([consentRow('granted')]), { status: 200, headers: { 'Content-Type': 'application/json' } });
    const result = await verifyLeadContactConsent(TEST_LEAD_ID, TEST_DB_CONFIG, fetcher);
    assert.equal(result.consentGranted, true);
    assert.ok(result.consentRecord, 'consent record present');
    if (result.consentRecord) assert.equal(result.consentRecord.action, 'granted');
  });

  await test('returns consentGranted=false for a withdrawn consent row', async () => {
    const fetcher: typeof fetch = async () =>
      new Response(JSON.stringify([consentRow('withdrawn')]), { status: 200 });
    const result = await verifyLeadContactConsent(TEST_LEAD_ID, TEST_DB_CONFIG, fetcher);
    assert.equal(result.consentGranted, false);
  });

  await test('returns consentGranted=false when no consent row exists', async () => {
    const fetcher: typeof fetch = async () =>
      new Response(JSON.stringify([]), { status: 200 });
    const result = await verifyLeadContactConsent(TEST_LEAD_ID, TEST_DB_CONFIG, fetcher);
    assert.equal(result.consentGranted, false);
  });

  await test('returns consentGranted=false on network failure', async () => {
    const fetcher: typeof fetch = async () => { throw new Error('timeout'); };
    const result = await verifyLeadContactConsent(TEST_LEAD_ID, TEST_DB_CONFIG, fetcher);
    assert.equal(result.consentGranted, false);
  });

  await test('returns consentGranted=false when PostgREST returns non-200', async () => {
    const fetcher: typeof fetch = async () => new Response('', { status: 403 });
    const result = await verifyLeadContactConsent(TEST_LEAD_ID, TEST_DB_CONFIG, fetcher);
    assert.equal(result.consentGranted, false);
  });
}

// ---------------------------------------------------------------------------
// Suite 4: createZohoLead – CRM API Client
// ---------------------------------------------------------------------------

async function runSuite4(): Promise<void> {
  process.stdout.write('\n── Suite 4: createZohoLead – CRM API Client ──────────────────────────\n');

  const payload = mapLeadToZohoPayload(FULL_LEAD);

  await test('returns success with leadId on Zoho 200 SUCCESS response', async () => {
    const fetcher: typeof fetch = async () =>
      new Response(JSON.stringify(zohoCreateSuccess('zoho-lead-abc')), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    const result = await createZohoLead({
      accessToken: 'access-token', apiDomain: ZOHO_DEFAULT_API_DOMAIN, payload, fetcher,
    });
    assert.equal(result.success, true);
    if (result.success) {
      assert.equal(result.leadId, 'zoho-lead-abc');
      assert.equal(result.isDuplicate, false);
    }
  });

  await test('returns success+isDuplicate=true on DUPLICATE_DATA with existing id', async () => {
    const fetcher: typeof fetch = async () =>
      new Response(JSON.stringify(zohoCreateDuplicate('zoho-dup-999')), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    const result = await createZohoLead({
      accessToken: 'access-token', apiDomain: ZOHO_DEFAULT_API_DOMAIN, payload, fetcher,
    });
    assert.equal(result.success, true);
    if (result.success) {
      assert.equal(result.leadId, 'zoho-dup-999');
      assert.equal(result.isDuplicate, true);
    }
  });

  await test('returns retryable error with AUTH_EXPIRED on 401', async () => {
    const fetcher: typeof fetch = async () =>
      new Response('{"error":"invalid_token"}', { status: 401 });
    const result = await createZohoLead({
      accessToken: 'stale-token', apiDomain: ZOHO_DEFAULT_API_DOMAIN, payload, fetcher,
    });
    assert.equal(result.success, false);
    if (!result.success) {
      assert.equal(result.error, 'AUTH_EXPIRED');
      assert.equal(result.retryable, true);
    }
  });

  await test('returns retryable error with RATE_LIMITED on 429', async () => {
    const fetcher: typeof fetch = async () =>
      new Response('', { status: 429 });
    const result = await createZohoLead({
      accessToken: 'access-token', apiDomain: ZOHO_DEFAULT_API_DOMAIN, payload, fetcher,
    });
    assert.equal(result.success, false);
    if (!result.success) {
      assert.equal(result.error, 'RATE_LIMITED');
      assert.equal(result.retryable, true);
    }
  });

  await test('returns retryable error on 500 from Zoho', async () => {
    const fetcher: typeof fetch = async () =>
      new Response('{}', { status: 500 });
    const result = await createZohoLead({
      accessToken: 'access-token', apiDomain: ZOHO_DEFAULT_API_DOMAIN, payload, fetcher,
    });
    assert.equal(result.success, false);
    if (!result.success) assert.equal(result.retryable, true);
  });

  await test('returns non-retryable error on MISSING_LEAD_ID_IN_RESPONSE', async () => {
    const fetcher: typeof fetch = async () =>
      new Response(JSON.stringify({ data: [{ code: 'SUCCESS', status: 'success', details: {} }] }), {
        status: 200,
      });
    const result = await createZohoLead({
      accessToken: 'access-token', apiDomain: ZOHO_DEFAULT_API_DOMAIN, payload, fetcher,
    });
    assert.equal(result.success, false);
    if (!result.success) assert.equal(result.retryable, false);
  });

  await test('returns retryable error on network timeout', async () => {
    const fetcher: typeof fetch = async () => { throw new Error('AbortError: Request timed out'); };
    const result = await createZohoLead({
      accessToken: 'access-token', apiDomain: ZOHO_DEFAULT_API_DOMAIN, payload, fetcher,
    });
    assert.equal(result.success, false);
    if (!result.success) assert.equal(result.retryable, true);
  });

  await test('retries omitting Lead_Source when Zoho rejects picklist value with INVALID_DATA', async () => {
    let callCount = 0;
    let secondRequestBody: Record<string, unknown> | null = null;
    const fetcher: typeof fetch = async (input, init) => {
      callCount++;
      if (callCount === 1) {
        return new Response(JSON.stringify({
          data: [{
            code: 'INVALID_DATA',
            details: { api_name: 'Lead_Source' },
            message: 'the value is not in picklist',
            status: 'error',
          }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      secondRequestBody = JSON.parse(init?.body as string ?? '{}') as Record<string, unknown>;
      return new Response(JSON.stringify(zohoCreateSuccess('lead-picklist-fallback')), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    };

    const result = await createZohoLead({
      accessToken: 'access-token', apiDomain: ZOHO_DEFAULT_API_DOMAIN, payload, fetcher,
    });
    assert.equal(result.success, true);
    assert.equal(callCount, 2);
    if (result.success) assert.equal(result.leadId, 'lead-picklist-fallback');
    const dataArr = secondRequestBody?.['data'] as unknown as Record<string, unknown>[] | undefined;
    assert.ok(dataArr && dataArr[0]);
    assert.equal(dataArr[0]['Lead_Source'], undefined, 'second request must omit Lead_Source');
  });
}

// ---------------------------------------------------------------------------
// Suite 5: syncLeadToZohoCRM – Full End-to-End
// ---------------------------------------------------------------------------

async function runSuite5(): Promise<void> {
  process.stdout.write('\n── Suite 5: syncLeadToZohoCRM – End-to-End ───────────────────────────\n');

  /** Build a fetcher that handles all standard API calls for a happy path */
  function buildHappyFetcher(opts: {
    lead?: Lead;
    zohoLeadId?: string;
    captureLeadId?: string;
  } = {}): typeof fetch {
    const lead = opts.lead ?? FULL_LEAD;
    const zohoLeadId = opts.zohoLeadId ?? 'zoho-lead-created-001';
    let leadPatched = false;

    return async (input, init) => {
      const url = String(input);

      if (url.includes('/rest/v1/rpc/record_lead_crm_sync') && init?.method === 'POST') {
        leadPatched = true;
        return new Response(JSON.stringify(true), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      if (url.includes('/rest/v1/leads')) {
        // GET lead by id
        return new Response(JSON.stringify([lead]), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url.includes('/rest/v1/lead_contact_consent_events')) {
        return new Response(JSON.stringify([consentRow('granted')]), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url.includes('/rest/v1/integrations')) {
        return new Response(JSON.stringify([integrationRow()]), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url.includes('/oauth/v2/token')) {
        return new Response(JSON.stringify({
          access_token: 'refreshed-access-token',
          api_domain: ZOHO_DEFAULT_API_DOMAIN,
          expires_in: 3600,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      if (url.includes('/crm/v6/Leads')) {
        return new Response(JSON.stringify(zohoCreateSuccess(zohoLeadId)), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        });
      }

      return new Response('not found', { status: 404 });
    };
  }

  await test('happy path: returns success with Zoho lead id and updates lead record', async () => {
    let rpcCalled = false;
    let rpcBody: Record<string, unknown> | null = null;
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/rest/v1/rpc/record_lead_crm_sync') && init?.method === 'POST') {
        rpcCalled = true;
        rpcBody = JSON.parse(init?.body as string ?? '{}') as Record<string, unknown>;
        return new Response(JSON.stringify(true), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/leads')) {
        return new Response(JSON.stringify([FULL_LEAD]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/lead_contact_consent_events')) {
        return new Response(JSON.stringify([consentRow()]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/integrations')) {
        return new Response(JSON.stringify([integrationRow()]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/oauth/v2/token')) {
        return new Response(JSON.stringify({ access_token: 'token', api_domain: ZOHO_DEFAULT_API_DOMAIN, expires_in: 3600 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/crm/v6/Leads')) {
        return new Response(JSON.stringify(zohoCreateSuccess('zoho-new-001')), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('nf', { status: 404 });
    };

    const result = await syncLeadToZohoCRM({
      leadId: TEST_LEAD_ID,
      agencyId: DEMO_AGENCY_ID,
      databaseConfig: TEST_DB_CONFIG,
      vaultKey: SYNTHETIC_VAULT_KEY,
      zohoConfig: TEST_ZOHO_CONFIG,
      fetcher,
    });

    assert.equal(result.success, true);
    if (result.success) {
      assert.equal(result.externalLeadId, 'zoho-new-001');
      assert.equal(result.alreadySynced, false);
    }
    assert.equal(rpcCalled, true, 'record_lead_crm_sync RPC must be called to persist external_crm_lead_id');
    assert.equal(rpcBody?.['p_lead_id'], TEST_LEAD_ID);
    assert.equal(rpcBody?.['p_external_crm_lead_id'], 'zoho-new-001');
  });

  await test('idempotency: returns alreadySynced=true when external_crm_lead_id is set', async () => {
    const fetcher: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/rest/v1/leads')) {
        return new Response(JSON.stringify([ALREADY_SYNCED_LEAD]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      // should NOT reach integrations or Zoho
      return new Response('unexpected', { status: 500 });
    };

    const result = await syncLeadToZohoCRM({
      leadId: TEST_LEAD_ID, agencyId: DEMO_AGENCY_ID,
      databaseConfig: TEST_DB_CONFIG, vaultKey: SYNTHETIC_VAULT_KEY,
      zohoConfig: TEST_ZOHO_CONFIG, fetcher,
    });

    assert.equal(result.success, true);
    if (result.success) {
      assert.equal(result.alreadySynced, true);
      assert.equal(result.externalLeadId, 'zoho-crm-lead-id-123');
    }
  });

  await test('consent gate: blocks sync when no consent row exists', async () => {
    const fetcher: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/rest/v1/leads')) {
        return new Response(JSON.stringify([FULL_LEAD]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/lead_contact_consent_events')) {
        return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('unexpected', { status: 500 });
    };

    const result = await syncLeadToZohoCRM({
      leadId: TEST_LEAD_ID, agencyId: DEMO_AGENCY_ID,
      databaseConfig: TEST_DB_CONFIG, vaultKey: SYNTHETIC_VAULT_KEY,
      zohoConfig: TEST_ZOHO_CONFIG, fetcher,
    });

    assert.equal(result.success, false);
    if (!result.success) {
      assert.equal(result.code, 'CONSENT_REQUIRED');
      assert.equal(result.retryable, false);
    }
  });

  await test('consent gate: blocks sync when consent was withdrawn', async () => {
    const fetcher: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/rest/v1/leads')) {
        return new Response(JSON.stringify([FULL_LEAD]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/lead_contact_consent_events')) {
        return new Response(JSON.stringify([consentRow('withdrawn')]), { status: 200 });
      }
      return new Response('unexpected', { status: 500 });
    };

    const result = await syncLeadToZohoCRM({
      leadId: TEST_LEAD_ID, agencyId: DEMO_AGENCY_ID,
      databaseConfig: TEST_DB_CONFIG, vaultKey: SYNTHETIC_VAULT_KEY,
      zohoConfig: TEST_ZOHO_CONFIG, fetcher,
    });

    assert.equal(result.success, false);
    if (!result.success) assert.equal(result.code, 'CONSENT_REQUIRED');
  });

  await test('returns INTEGRATION_DISABLED when no integration row exists', async () => {
    const fetcher: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/rest/v1/leads')) {
        return new Response(JSON.stringify([FULL_LEAD]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/lead_contact_consent_events')) {
        return new Response(JSON.stringify([consentRow()]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/integrations')) {
        return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('nf', { status: 404 });
    };

    const result = await syncLeadToZohoCRM({
      leadId: TEST_LEAD_ID, agencyId: DEMO_AGENCY_ID,
      databaseConfig: TEST_DB_CONFIG, vaultKey: SYNTHETIC_VAULT_KEY,
      zohoConfig: TEST_ZOHO_CONFIG, fetcher,
    });

    assert.equal(result.success, false);
    if (!result.success) assert.equal(result.code, 'INTEGRATION_DISABLED');
  });

  await test('returns TOKEN_REFRESH_FAILED when token refresh fails with INVALID_TOKEN', async () => {
    const fetcher: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/rest/v1/leads')) {
        return new Response(JSON.stringify([FULL_LEAD]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/lead_contact_consent_events')) {
        return new Response(JSON.stringify([consentRow()]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/integrations')) {
        return new Response(JSON.stringify([integrationRow()]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/oauth/v2/token')) {
        return new Response(JSON.stringify({ error: 'invalid_code' }), { status: 200 });
      }
      return new Response('nf', { status: 404 });
    };

    const result = await syncLeadToZohoCRM({
      leadId: TEST_LEAD_ID, agencyId: DEMO_AGENCY_ID,
      databaseConfig: TEST_DB_CONFIG, vaultKey: SYNTHETIC_VAULT_KEY,
      zohoConfig: TEST_ZOHO_CONFIG, fetcher,
    });

    assert.equal(result.success, false);
    if (!result.success) {
      assert.equal(result.code, 'TOKEN_REFRESH_FAILED');
      assert.equal(result.retryable, false, 'invalid token is non-retryable');
    }
  });

  await test('retries once on 401 AUTH_EXPIRED with fresh token', async () => {
    let tokenCallCount = 0;
    let crmCallCount = 0;

    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/rest/v1/rpc/record_lead_crm_sync') && init?.method === 'POST') {
        return new Response(JSON.stringify(true), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/leads')) {
        return new Response(JSON.stringify([FULL_LEAD]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/lead_contact_consent_events')) {
        return new Response(JSON.stringify([consentRow()]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/integrations')) {
        return new Response(JSON.stringify([integrationRow()]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/oauth/v2/token')) {
        tokenCallCount++;
        return new Response(JSON.stringify({ access_token: `token-${tokenCallCount}`, api_domain: ZOHO_DEFAULT_API_DOMAIN, expires_in: 3600 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/crm/v6/Leads')) {
        crmCallCount++;
        // First call returns 401, second returns success
        if (crmCallCount === 1) return new Response('{"error":"invalid_token"}', { status: 401 });
        return new Response(JSON.stringify(zohoCreateSuccess('zoho-retry-ok')), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('nf', { status: 404 });
    };

    const result = await syncLeadToZohoCRM({
      leadId: TEST_LEAD_ID, agencyId: DEMO_AGENCY_ID,
      databaseConfig: TEST_DB_CONFIG, vaultKey: SYNTHETIC_VAULT_KEY,
      zohoConfig: TEST_ZOHO_CONFIG, fetcher,
    });

    assert.equal(result.success, true, 'retry after 401 should succeed');
    assert.equal(crmCallCount, 2, 'CRM should be called twice (initial + retry)');
    assert.equal(tokenCallCount, 2, 'Token should be refreshed twice (initial + retry)');
  });

  await test('returns LEAD_NOT_FOUND when leads table returns empty array', async () => {
    const fetcher: typeof fetch = async () =>
      new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });

    const result = await syncLeadToZohoCRM({
      leadId: TEST_LEAD_ID, agencyId: DEMO_AGENCY_ID,
      databaseConfig: TEST_DB_CONFIG, vaultKey: SYNTHETIC_VAULT_KEY,
      zohoConfig: TEST_ZOHO_CONFIG, fetcher,
    });
    assert.equal(result.success, false);
    if (!result.success) assert.equal(result.code, 'LEAD_NOT_FOUND');
  });

  await test('returns DATABASE_PATCH_FAILED when record_lead_crm_sync RPC fails', async () => {
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/rest/v1/rpc/record_lead_crm_sync') && init?.method === 'POST') {
        return new Response('RPC error', { status: 500 });
      }
      if (url.includes('/rest/v1/leads')) {
        return new Response(JSON.stringify([FULL_LEAD]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/lead_contact_consent_events')) {
        return new Response(JSON.stringify([consentRow()]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/integrations')) {
        return new Response(JSON.stringify([integrationRow()]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/oauth/v2/token')) {
        return new Response(JSON.stringify({ access_token: 'token', api_domain: ZOHO_DEFAULT_API_DOMAIN, expires_in: 3600 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/crm/v6/Leads')) {
        return new Response(JSON.stringify(zohoCreateSuccess('z-123')), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('nf', { status: 404 });
    };

    const result = await syncLeadToZohoCRM({
      leadId: TEST_LEAD_ID, agencyId: DEMO_AGENCY_ID,
      databaseConfig: TEST_DB_CONFIG, vaultKey: SYNTHETIC_VAULT_KEY,
      zohoConfig: TEST_ZOHO_CONFIG, fetcher,
    });

    assert.equal(result.success, false);
    if (!result.success) {
      assert.equal(result.code, 'DATABASE_PATCH_FAILED');
      assert.equal(result.retryable, true);
    }
  });

  await test('reuses cached access token across consecutive sync calls without hitting token endpoint', async () => {
    let tokenRefreshCalls = 0;
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/rest/v1/rpc/record_lead_crm_sync') && init?.method === 'POST') {
        return new Response(JSON.stringify(true), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/leads')) {
        return new Response(JSON.stringify([FULL_LEAD]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/lead_contact_consent_events')) {
        return new Response(JSON.stringify([consentRow()]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/integrations')) {
        return new Response(JSON.stringify([integrationRow()]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/oauth/v2/token')) {
        tokenRefreshCalls++;
        return new Response(JSON.stringify({ access_token: 'cached-token-1', api_domain: ZOHO_DEFAULT_API_DOMAIN, expires_in: 3600 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/crm/v6/Leads')) {
        return new Response(JSON.stringify(zohoCreateSuccess('lead-cached-1')), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('nf', { status: 404 });
    };

    // First call: populates cache
    const res1 = await syncLeadToZohoCRM({
      leadId: TEST_LEAD_ID, agencyId: DEMO_AGENCY_ID,
      databaseConfig: TEST_DB_CONFIG, vaultKey: SYNTHETIC_VAULT_KEY,
      zohoConfig: TEST_ZOHO_CONFIG, fetcher,
    });
    assert.equal(res1.success, true);
    assert.equal(tokenRefreshCalls, 1);

    // Second call: should reuse token from memory cache, NOT call /oauth/v2/token again
    const res2 = await syncLeadToZohoCRM({
      leadId: TEST_LEAD_ID, agencyId: DEMO_AGENCY_ID,
      databaseConfig: TEST_DB_CONFIG, vaultKey: SYNTHETIC_VAULT_KEY,
      zohoConfig: TEST_ZOHO_CONFIG, fetcher,
    });
    assert.equal(res2.success, true);
    assert.equal(tokenRefreshCalls, 1, 'token endpoint must not be hit on second sync');
  });

  await test('supports dedicated record_lead_crm_sync RPC when available', async () => {
    let rpcCalled = false;
    let rpcBody: Record<string, unknown> | null = null;
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/rest/v1/rpc/record_lead_crm_sync') && init?.method === 'POST') {
        rpcCalled = true;
        rpcBody = JSON.parse(init?.body as string ?? '{}') as Record<string, unknown>;
        return new Response(null, { status: 204 });
      }
      if (url.includes('/rest/v1/leads')) {
        return new Response(JSON.stringify([FULL_LEAD]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/lead_contact_consent_events')) {
        return new Response(JSON.stringify([consentRow()]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/integrations')) {
        return new Response(JSON.stringify([integrationRow()]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/oauth/v2/token')) {
        return new Response(JSON.stringify({ access_token: 'token', api_domain: ZOHO_DEFAULT_API_DOMAIN, expires_in: 3600 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/crm/v6/Leads')) {
        return new Response(JSON.stringify(zohoCreateSuccess('zoho-via-rpc')), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('nf', { status: 404 });
    };

    const result = await syncLeadToZohoCRM({
      leadId: TEST_LEAD_ID, agencyId: DEMO_AGENCY_ID,
      databaseConfig: TEST_DB_CONFIG, vaultKey: SYNTHETIC_VAULT_KEY,
      zohoConfig: TEST_ZOHO_CONFIG, fetcher,
    });
    assert.equal(result.success, true);
    assert.equal(rpcCalled, true, 'must attempt RPC first');
    assert.equal(rpcBody?.['p_external_crm_lead_id'], 'zoho-via-rpc');
  });
}

// ---------------------------------------------------------------------------
// Suite 6: enqueueLeadEvent
// ---------------------------------------------------------------------------

async function runSuite6(): Promise<void> {
  process.stdout.write('\n── Suite 6: enqueueLeadEvent ─────────────────────────────────────────\n');

  await test('returns success when PostgREST insert returns 201', async () => {
    let preferHeader = '';
    const fetcher: typeof fetch = async (_input, init) => {
      const headers = init?.headers;
      if (headers instanceof Headers) {
        preferHeader = headers.get('Prefer') ?? '';
      } else if (headers && typeof headers === 'object') {
        preferHeader = (headers as Record<string, string>)['Prefer'] ?? '';
      }
      return new Response(null, { status: 201 });
    };

    const result = await enqueueLeadEvent({
      leadId: TEST_LEAD_ID, conversationId: TEST_CONV_ID,
      idempotencyKey: TEST_IDEM_KEY,
      payload: { lead_id: TEST_LEAD_ID },
      databaseConfig: TEST_DB_CONFIG, fetcher,
    });

    assert.equal(result.success, true);
    assert.ok(preferHeader.includes('ignore-duplicates'), 'must use resolution=ignore-duplicates');
  });

  await test('returns success on 200 from PostgREST (upsert-resolution)', async () => {
    const fetcher: typeof fetch = async () => new Response(null, { status: 200 });
    const result = await enqueueLeadEvent({
      leadId: TEST_LEAD_ID, conversationId: TEST_CONV_ID,
      idempotencyKey: TEST_IDEM_KEY, payload: {}, databaseConfig: TEST_DB_CONFIG, fetcher,
    });
    assert.equal(result.success, true);
  });

  await test('returns failure on network error', async () => {
    const fetcher: typeof fetch = async () => { throw new Error('timeout'); };
    const result = await enqueueLeadEvent({
      leadId: TEST_LEAD_ID, conversationId: TEST_CONV_ID,
      idempotencyKey: TEST_IDEM_KEY, payload: {}, databaseConfig: TEST_DB_CONFIG, fetcher,
    });
    assert.equal(result.success, false);
  });

  await test('idempotency_key is prefixed to avoid collision with contact capture key', async () => {
    let sentBody = '';
    const fetcher: typeof fetch = async (_input, init) => {
      sentBody = typeof init?.body === 'string' ? init.body : '';
      return new Response(null, { status: 201 });
    };
    await enqueueLeadEvent({
      leadId: TEST_LEAD_ID, conversationId: TEST_CONV_ID,
      idempotencyKey: TEST_IDEM_KEY, payload: {}, databaseConfig: TEST_DB_CONFIG, fetcher,
    });
    const parsed = JSON.parse(sentBody) as { idempotency_key: string };
    assert.ok(parsed.idempotency_key.startsWith('crm-sync-'), 'must be prefixed with crm-sync-');
    assert.ok(parsed.idempotency_key.includes(TEST_IDEM_KEY));
  });
}

// ---------------------------------------------------------------------------
// Suite 7: dispatchPendingLeadEvents
// ---------------------------------------------------------------------------

async function runSuite7(): Promise<void> {
  process.stdout.write('\n── Suite 7: dispatchPendingLeadEvents ────────────────────────────────\n');

  // NOTE: dispatchPendingLeadEvents now uses POST /rest/v1/rpc/claim_lead_events
  // (FOR UPDATE SKIP LOCKED) instead of GET /rest/v1/lead_events.
  // The claim RPC returns events already in `status = 'processing'` with
  // attempt_count already incremented. There is no longer a separate claim PATCH.

  const baseEvent = {
    id: TEST_EVENT_ID,
    lead_id: TEST_LEAD_ID,
    conversation_id: TEST_CONV_ID,
    event_type: 'lead.captured',
    payload: {},
    // Returned from RPC already as 'processing' with attempt_count incremented
    status: 'processing',
    attempt_count: 1,
    max_attempts: 5,
    next_retry_at: '2026-11-14T00:00:00Z',
    last_error: null,
    dispatched_at: null,
    locked_at: '2026-11-14T10:00:00Z',
    locked_by: 'zoho-sync-worker',
    lease_timeout_at: '2026-11-14T10:01:00Z',
    idempotency_key: `crm-sync-${TEST_IDEM_KEY}`,
    created_at: '2026-11-14T00:00:00Z',
    updated_at: '2026-11-14T10:00:00Z',
  };

  await test('dispatches event successfully: marks status=dispatched and clears lock metadata', async () => {
    let eventPatchBody: Record<string, unknown> = {};

    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);

      // Atomic claim RPC — returns pre-claimed processing event
      if (url.includes('/rest/v1/rpc/claim_lead_events') && init?.method === 'POST') {
        return new Response(JSON.stringify([baseEvent]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      // Final PATCH to set dispatched
      if (url.includes('/rest/v1/lead_events') && init?.method === 'PATCH') {
        eventPatchBody = JSON.parse(init?.body as string ?? '{}') as Record<string, unknown>;
        return new Response(null, { status: 204 });
      }
      // Lead GET
      if (url.includes('/rest/v1/leads') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify([FULL_LEAD]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/rpc/record_lead_crm_sync') && init?.method === 'POST') {
        return new Response(JSON.stringify(true), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      // Consent
      if (url.includes('/rest/v1/lead_contact_consent_events')) {
        return new Response(JSON.stringify([consentRow()]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      // Integrations
      if (url.includes('/rest/v1/integrations')) {
        return new Response(JSON.stringify([integrationRow()]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      // Token
      if (url.includes('/oauth/v2/token')) {
        return new Response(JSON.stringify({ access_token: 'tk', api_domain: ZOHO_DEFAULT_API_DOMAIN, expires_in: 3600 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      // CRM
      if (url.includes('/crm/v6/Leads')) {
        return new Response(JSON.stringify(zohoCreateSuccess()), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('nf', { status: 404 });
    };

    const summary = await dispatchPendingLeadEvents({
      databaseConfig: TEST_DB_CONFIG, vaultKey: SYNTHETIC_VAULT_KEY, zohoConfig: TEST_ZOHO_CONFIG, fetcher,
    });

    assert.equal(summary.processed, 1);
    assert.equal(summary.synced, 1);
    assert.equal(summary.failed, 0);
    assert.equal(summary.deadLettered, 0);
    assert.equal(eventPatchBody['status'], 'dispatched', 'event must be marked dispatched');
    assert.ok(eventPatchBody['dispatched_at'], 'dispatched_at must be set');
    // Lock metadata must be cleared on success
    assert.equal(eventPatchBody['locked_at'], null, 'locked_at must be cleared');
    assert.equal(eventPatchBody['locked_by'], null, 'locked_by must be cleared');
    assert.equal(eventPatchBody['lease_timeout_at'], null, 'lease_timeout_at must be cleared');
  });

  await test('marks event dead_letter on non-retryable failure and clears lock metadata', async () => {
    let eventPatchBody: Record<string, unknown> = {};
    // attempt_count=5 (already at max), status=processing (returned from claim RPC)
    const exhaustedEvent = { ...baseEvent, attempt_count: 5, max_attempts: 5 };

    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/rest/v1/rpc/claim_lead_events') && init?.method === 'POST') {
        return new Response(JSON.stringify([exhaustedEvent]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/lead_events') && init?.method === 'PATCH') {
        eventPatchBody = JSON.parse(init?.body as string ?? '{}') as Record<string, unknown>;
        return new Response(null, { status: 204 });
      }
      // Lead returns empty - LEAD_NOT_FOUND (non-retryable)
      if (url.includes('/rest/v1/leads') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('nf', { status: 404 });
    };

    const summary = await dispatchPendingLeadEvents({
      databaseConfig: TEST_DB_CONFIG, vaultKey: SYNTHETIC_VAULT_KEY, zohoConfig: TEST_ZOHO_CONFIG, fetcher,
    });

    assert.equal(summary.deadLettered, 1);
    assert.equal(eventPatchBody['status'], 'dead_letter');
    // Lock metadata must be cleared on dead_letter
    assert.equal(eventPatchBody['locked_at'], null);
    assert.equal(eventPatchBody['locked_by'], null);
    assert.equal(eventPatchBody['lease_timeout_at'], null);
  });

  await test('marks event failed with exponential backoff on retryable error', async () => {
    let eventPatchBody: Record<string, unknown> = {};
    const now = new Date('2026-11-14T10:00:00Z');
    // attempt_count=2 (already incremented by RPC), max_attempts=5
    const retryEvent = { ...baseEvent, attempt_count: 2, max_attempts: 5 };

    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/rest/v1/rpc/claim_lead_events') && init?.method === 'POST') {
        return new Response(JSON.stringify([retryEvent]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/lead_events') && init?.method === 'PATCH') {
        eventPatchBody = JSON.parse(init?.body as string ?? '{}') as Record<string, unknown>;
        return new Response(null, { status: 204 });
      }
      if (url.includes('/rest/v1/leads') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify([FULL_LEAD]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/lead_contact_consent_events')) {
        return new Response(JSON.stringify([consentRow()]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/integrations')) {
        return new Response(JSON.stringify([integrationRow()]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/oauth/v2/token')) {
        return new Response(JSON.stringify({ access_token: 'tk', api_domain: ZOHO_DEFAULT_API_DOMAIN, expires_in: 3600 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/crm/v6/Leads')) {
        // Returns 500 (retryable)
        return new Response('{}', { status: 500 });
      }
      return new Response('nf', { status: 404 });
    };

    const summary = await dispatchPendingLeadEvents({
      databaseConfig: TEST_DB_CONFIG, vaultKey: SYNTHETIC_VAULT_KEY,
      zohoConfig: TEST_ZOHO_CONFIG, fetcher, now: () => now,
    });

    assert.equal(summary.failed, 1);
    assert.equal(eventPatchBody['status'], 'failed');
    // Exponential backoff: attempt_count=2 → 2^3 * 30 = 240 seconds from now
    const nextRetry = new Date(eventPatchBody['next_retry_at'] as string);
    const diffSeconds = (nextRetry.getTime() - now.getTime()) / 1000;
    assert.ok(diffSeconds >= 230 && diffSeconds <= 250, `backoff ~240s, got ${diffSeconds}s`);
    // Lock metadata must be cleared on failure too
    assert.equal(eventPatchBody['locked_at'], null);
    assert.equal(eventPatchBody['locked_by'], null);
    assert.equal(eventPatchBody['lease_timeout_at'], null);
  });

  await test('returns empty summary when claim RPC returns no events', async () => {
    const fetcher: typeof fetch = async (input, init) => {
      if (String(input).includes('/rest/v1/rpc/claim_lead_events') && init?.method === 'POST') {
        return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('nf', { status: 404 });
    };
    const summary = await dispatchPendingLeadEvents({
      databaseConfig: TEST_DB_CONFIG, vaultKey: SYNTHETIC_VAULT_KEY,
      zohoConfig: TEST_ZOHO_CONFIG, fetcher,
    });
    assert.equal(summary.processed, 0);
    assert.equal(summary.synced, 0);
  });

  await test('dispatch produces exactly one final PATCH (no separate claim PATCH)', async () => {
    // With atomic claiming via RPC, there is only one PATCH per event (the final outcome).
    const patchCalls: Record<string, unknown>[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/rest/v1/rpc/claim_lead_events') && init?.method === 'POST') {
        return new Response(JSON.stringify([baseEvent]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/lead_events') && init?.method === 'PATCH') {
        patchCalls.push(JSON.parse(init?.body as string ?? '{}') as Record<string, unknown>);
        return new Response(null, { status: 204 });
      }
      if (url.includes('/rest/v1/rpc/record_lead_crm_sync') && init?.method === 'POST') {
        return new Response(JSON.stringify(true), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/leads')) {
        return new Response(JSON.stringify([FULL_LEAD]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/lead_contact_consent_events')) {
        return new Response(JSON.stringify([consentRow()]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/integrations')) {
        return new Response(JSON.stringify([integrationRow()]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/oauth/v2/token')) {
        return new Response(JSON.stringify({ access_token: 'tk', api_domain: ZOHO_DEFAULT_API_DOMAIN, expires_in: 3600 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/crm/v6/Leads')) {
        return new Response(JSON.stringify(zohoCreateSuccess()), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('nf', { status: 404 });
    };

    await dispatchPendingLeadEvents({
      databaseConfig: TEST_DB_CONFIG, vaultKey: SYNTHETIC_VAULT_KEY, zohoConfig: TEST_ZOHO_CONFIG, fetcher,
    });

    assert.equal(patchCalls.length, 1, 'must have exactly one PATCH (the final outcome); claim is atomic via RPC');
    assert.equal(patchCalls[0]?.['status'], 'dispatched', 'the single PATCH must mark the event dispatched');
  });
}

// ---------------------------------------------------------------------------
// Suite 8: SupabaseLeadService integration with Zoho sync
// ---------------------------------------------------------------------------

async function runSuite8(): Promise<void> {
  process.stdout.write('\n── Suite 8: SupabaseLeadService + Zoho Integration ───────────────────\n');

  const mockContext = {
    agency: {
      id: DEMO_AGENCY_ID, slug: 'demo', name: 'Demo', verifiedDomains: ['localhost'],
      status: 'active' as const, rateLimitRpm: 60, monthlyMessageQuota: 0, currentMonthMessageCount: 0,
      timezone: 'UTC',
    },
    resolvedAt: new Date(),
  };

  const captureRequest = {
    embedToken: DEMO_AGENCY_ID,
    sessionId: TEST_IDEM_KEY,
    conversationId: TEST_CONV_ID,
    idempotencyKey: TEST_IDEM_KEY,
    phone: '+971501234567',
    fullName: 'Sarah Al-Mansouri',
    email: 'sarah@test.com',
    preferredContactChannel: 'whatsapp' as const,
    contactConsent: {
      action: 'granted' as const,
      purpose: 'property_enquiry_follow_up' as const,
      noticeVersion: CONSENT_NOTICE_VERSION,
      capturedBy: 'visitor' as const,
    },
  };

  await test('captureLead fires enqueueEvent best-effort after successful capture', async () => {
    let enqueueCalled = false;

    const mockEnqueue = async () => {
      enqueueCalled = true;
      return { success: true };
    };

    const mockFetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/rpc/capture_lead_with_contact_consent')) {
        return new Response(JSON.stringify([{ lead_id: TEST_LEAD_ID, is_new_lead: true, replayed: false }]), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/rest/v1/conversations')) {
        return new Response(JSON.stringify([{ id: TEST_CONV_ID, session_id: TEST_IDEM_KEY, status: 'handed_over' }]), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/rest/v1/leads')) {
        return new Response(JSON.stringify([FULL_LEAD]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('nf', { status: 404 });
    };

    const service = new SupabaseLeadService(TEST_DB_CONFIG, mockFetcher, {
      enqueueEvent: mockEnqueue as Parameters<typeof SupabaseLeadService['prototype']['captureLead']>[never],
    } as never);

    await service.captureLead(mockContext, captureRequest);
    assert.equal(enqueueCalled, true, 'enqueueLeadEvent must be called after capture');
  });

  await test('captureLead fires syncLead best-effort when vault+zoho config are present', async () => {
    let syncCalled = false;

    const mockSync = async () => {
      syncCalled = true;
      return { success: true as const, externalLeadId: 'z-999', alreadySynced: false };
    };

    const mockFetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/rpc/capture_lead_with_contact_consent')) {
        return new Response(JSON.stringify([{ lead_id: TEST_LEAD_ID, is_new_lead: true, replayed: false }]), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/rest/v1/conversations')) {
        return new Response(JSON.stringify([{ id: TEST_CONV_ID, session_id: TEST_IDEM_KEY, status: 'handed_over' }]), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/rest/v1/leads')) {
        return new Response(JSON.stringify([FULL_LEAD]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('nf', { status: 404 });
    };

    const service = new SupabaseLeadService(TEST_DB_CONFIG, mockFetcher, {
      vaultConfig: TEST_VAULT_CONFIG,
      zohoConfig: TEST_ZOHO_CONFIG,
      syncLead: mockSync as typeof syncLeadToZohoCRM,
      enqueueEvent: async () => ({ success: true }),
    });

    await service.captureLead(mockContext, captureRequest);
    assert.equal(syncCalled, true, 'syncLeadToZohoCRM must be called when vault+zoho configured');
  });

  await test('captureLead does NOT fire sync when vault config is absent', async () => {
    let syncCalled = false;
    const mockSync = async () => { syncCalled = true; return { success: true as const, externalLeadId: 'z', alreadySynced: false }; };

    const mockFetcher: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/rpc/capture_lead_with_contact_consent')) {
        return new Response(JSON.stringify([{ lead_id: TEST_LEAD_ID, is_new_lead: true, replayed: false }]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/conversations')) {
        return new Response(JSON.stringify([{ id: TEST_CONV_ID, session_id: TEST_IDEM_KEY, status: 'handed_over' }]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/leads')) {
        return new Response(JSON.stringify([FULL_LEAD]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('nf', { status: 404 });
    };

    // No vaultConfig — sync should not fire
    const service = new SupabaseLeadService(TEST_DB_CONFIG, mockFetcher, {
      zohoConfig: TEST_ZOHO_CONFIG,
      syncLead: mockSync as typeof syncLeadToZohoCRM,
      enqueueEvent: async () => ({ success: true }),
    });

    await service.captureLead(mockContext, captureRequest);
    assert.equal(syncCalled, false, 'sync must NOT fire without vaultConfig');
  });

  await test('captureLead succeeds even if sync throws (best-effort / fire-and-forget)', async () => {
    const mockSync = async (): Promise<never> => { throw new Error('Zoho is down'); };

    const mockFetcher: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/rpc/capture_lead_with_contact_consent')) {
        return new Response(JSON.stringify([{ lead_id: TEST_LEAD_ID, is_new_lead: true, replayed: false }]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/conversations')) {
        return new Response(JSON.stringify([{ id: TEST_CONV_ID, session_id: TEST_IDEM_KEY, status: 'handed_over' }]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/leads')) {
        return new Response(JSON.stringify([FULL_LEAD]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('nf', { status: 404 });
    };

    const service = new SupabaseLeadService(TEST_DB_CONFIG, mockFetcher, {
      vaultConfig: TEST_VAULT_CONFIG,
      zohoConfig: TEST_ZOHO_CONFIG,
      syncLead: mockSync as typeof syncLeadToZohoCRM,
      enqueueEvent: async () => ({ success: true }),
    });

    // Must not throw
    const response = await service.captureLead(mockContext, captureRequest);
    assert.ok(response.lead, 'lead must be returned even if sync fails');
  });

  await test('captureLead rejects when consent fields are missing or invalid', async () => {
    const service = new SupabaseLeadService(TEST_DB_CONFIG, fetch);
    const badRequest = {
      ...captureRequest,
      contactConsent: {
        action: 'granted' as const,
        purpose: 'some_other_purpose' as unknown as 'property_enquiry_follow_up',
        noticeVersion: 'v1',
        capturedBy: 'visitor' as const,
      },
    };
    await assert.rejects(
      () => service.captureLead(mockContext, badRequest),
      /consent could not be verified/i,
    );
  });
}

// ---------------------------------------------------------------------------
// Suite 9: record_lead_crm_sync RPC Contract & persistLeadCrmSyncResult
// ---------------------------------------------------------------------------

async function runSuite9(): Promise<void> {
  process.stdout.write('\n── Suite 9: record_lead_crm_sync RPC Contract ────────────────────────\n');

  await test('successful persistence invokes RPC with correct arguments and succeeds', async () => {
    let capturedBody: Record<string, unknown> | null = null;
    const fetcher: typeof fetch = async (input, init) => {
      capturedBody = JSON.parse(init?.body as string ?? '{}') as Record<string, unknown>;
      return new Response(JSON.stringify(true), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const res = await persistLeadCrmSyncResult({
      leadId: TEST_LEAD_ID,
      externalLeadId: 'zoho-lead-999',
      syncedAt: '2026-11-14T12:00:00Z',
      databaseConfig: TEST_DB_CONFIG,
      fetcher,
    });

    assert.equal(res.success, true);
    assert.equal(capturedBody?.['p_lead_id'], TEST_LEAD_ID);
    assert.equal(capturedBody?.['p_external_crm_lead_id'], 'zoho-lead-999');
    assert.equal(capturedBody?.['p_synced_at'], '2026-11-14T12:00:00Z');
  });

  await test('missing lead surfaces RPC error safely without leaking credentials', async () => {
    const fetcher: typeof fetch = async () =>
      new Response(JSON.stringify({ code: 'P0001', message: 'Lead does not exist' }), {
        status: 400, headers: { 'Content-Type': 'application/json' },
      });

    const res = await persistLeadCrmSyncResult({
      leadId: TEST_LEAD_ID,
      externalLeadId: 'zoho-lead-999',
      syncedAt: '2026-11-14T12:00:00Z',
      databaseConfig: TEST_DB_CONFIG,
      fetcher,
    });

    assert.equal(res.success, false);
    assert.equal(res.error, 'Lead does not exist');
  });

  await test('empty CRM ID is rejected without sending malformed RPC request', async () => {
    let rpcCalled = false;
    const fetcher: typeof fetch = async () => {
      rpcCalled = true;
      return new Response(null, { status: 200 });
    };

    const res = await persistLeadCrmSyncResult({
      leadId: TEST_LEAD_ID,
      externalLeadId: '',
      syncedAt: '2026-11-14T12:00:00Z',
      databaseConfig: TEST_DB_CONFIG,
      fetcher,
    });

    assert.equal(res.success, false);
    assert.equal(res.error, 'INVALID_ARGUMENTS');
    assert.equal(rpcCalled, false);
  });

  await test('repeated persistence with the same ID succeeds idempotently', async () => {
    let callCount = 0;
    const fetcher: typeof fetch = async () => {
      callCount++;
      return new Response(JSON.stringify(true), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const res1 = await persistLeadCrmSyncResult({
      leadId: TEST_LEAD_ID,
      externalLeadId: 'zoho-lead-999',
      syncedAt: '2026-11-14T12:00:00Z',
      databaseConfig: TEST_DB_CONFIG,
      fetcher,
    });
    const res2 = await persistLeadCrmSyncResult({
      leadId: TEST_LEAD_ID,
      externalLeadId: 'zoho-lead-999',
      syncedAt: '2026-11-14T12:05:00Z',
      databaseConfig: TEST_DB_CONFIG,
      fetcher,
    });

    assert.equal(res1.success, true);
    assert.equal(res2.success, true);
    assert.equal(callCount, 2);
  });

  await test('attempted replacement with a different CRM ID is rejected by RPC', async () => {
    const fetcher: typeof fetch = async () =>
      new Response(JSON.stringify({ code: 'P0001', message: 'Cannot replace existing external CRM lead ID' }), {
        status: 400, headers: { 'Content-Type': 'application/json' },
      });

    const res = await persistLeadCrmSyncResult({
      leadId: TEST_LEAD_ID,
      externalLeadId: 'zoho-lead-conflict-888',
      syncedAt: '2026-11-14T12:00:00Z',
      databaseConfig: TEST_DB_CONFIG,
      fetcher,
    });

    assert.equal(res.success, false);
    assert.equal(res.error, 'Cannot replace existing external CRM lead ID');
  });

  await test('RPC network failure surfaces NETWORK_ERROR safely without leaking data', async () => {
    const fetcher: typeof fetch = async () => {
      throw new Error('connect ECONNREFUSED');
    };

    const res = await persistLeadCrmSyncResult({
      leadId: TEST_LEAD_ID,
      externalLeadId: 'zoho-lead-999',
      syncedAt: '2026-11-14T12:00:00Z',
      databaseConfig: TEST_DB_CONFIG,
      fetcher,
    });

    assert.equal(res.success, false);
    assert.equal(res.error, 'NETWORK_ERROR');
  });

  await test('RPC authorization failure (401/403) surfaces safely without leaking credentials', async () => {
    const fetcher: typeof fetch = async () =>
      new Response(JSON.stringify({ code: '42501', message: 'permission denied for function record_lead_crm_sync' }), {
        status: 403, headers: { 'Content-Type': 'application/json' },
      });

    const res = await persistLeadCrmSyncResult({
      leadId: TEST_LEAD_ID,
      externalLeadId: 'zoho-lead-999',
      syncedAt: '2026-11-14T12:00:00Z',
      databaseConfig: TEST_DB_CONFIG,
      fetcher,
    });

    assert.equal(res.success, false);
    assert.equal(res.error, 'permission denied for function record_lead_crm_sync');
  });

  await test('empty lead ID or empty syncedAt is rejected upfront without sending RPC request', async () => {
    let rpcCalled = false;
    const fetcher: typeof fetch = async () => {
      rpcCalled = true;
      return new Response(JSON.stringify(true), { status: 200 });
    };

    const res1 = await persistLeadCrmSyncResult({
      leadId: '',
      externalLeadId: 'zoho-lead-999',
      syncedAt: '2026-11-14T12:00:00Z',
      databaseConfig: TEST_DB_CONFIG,
      fetcher,
    });
    const res2 = await persistLeadCrmSyncResult({
      leadId: TEST_LEAD_ID,
      externalLeadId: 'zoho-lead-999',
      syncedAt: '',
      databaseConfig: TEST_DB_CONFIG,
      fetcher,
    });

    assert.equal(res1.success, false);
    assert.equal(res1.error, 'INVALID_ARGUMENTS');
    assert.equal(res2.success, false);
    assert.equal(res2.error, 'INVALID_ARGUMENTS');
    assert.equal(rpcCalled, false);
  });

  await test('RPC invocation enforces least-privilege payload with strictly the 3 sync parameters', async () => {
    let capturedBody: Record<string, unknown> | null = null;
    const fetcher: typeof fetch = async (_input, init) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify(true), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const res = await persistLeadCrmSyncResult({
      leadId: TEST_LEAD_ID,
      externalLeadId: 'zoho-lead-least-priv-001',
      syncedAt: '2026-11-14T12:00:00Z',
      databaseConfig: TEST_DB_CONFIG,
      fetcher,
    });

    assert.equal(res.success, true);
    assert.ok(capturedBody);
    const keys = Object.keys(capturedBody!).sort();
    assert.deepEqual(keys, ['p_external_crm_lead_id', 'p_lead_id', 'p_synced_at']);
    // Verify no contact or qualification fields can be sent
    assert.equal('full_name' in capturedBody!, false);
    assert.equal('email' in capturedBody!, false);
    assert.equal('phone' in capturedBody!, false);
    assert.equal('qualification_status' in capturedBody!, false);
  });
}

// ---------------------------------------------------------------------------
// Suite 10: claimLeadEvents – Atomic Claiming Contract Tests
//
// NOTE: These tests verify the application-level contract of the
// claim_lead_events RPC via mock fetcher. Database-level atomicity
// (FOR UPDATE SKIP LOCKED preventing dual-claim between concurrent workers)
// requires a live PostgreSQL instance and cannot be verified in unit tests.
// The SQL migration includes a full structural contract assertion.
// ---------------------------------------------------------------------------

async function runSuite10(): Promise<void> {
  process.stdout.write('\n── Suite 10: claimLeadEvents – Atomic Claiming Contract ──────────────\n');

  // Shared event fixture returned by RPC as already-claimed (processing)
  const claimedEvent = {
    id: TEST_EVENT_ID,
    lead_id: TEST_LEAD_ID,
    conversation_id: TEST_CONV_ID,
    event_type: 'lead.captured',
    payload: {},
    status: 'processing',
    attempt_count: 1,
    max_attempts: 5,
    next_retry_at: '2026-11-14T00:00:00Z',
    last_error: null,
    dispatched_at: null,
    locked_at: '2026-11-14T10:00:00Z',
    locked_by: 'zoho-sync-worker',
    lease_timeout_at: '2026-11-14T10:01:00Z',
    idempotency_key: `crm-sync-${TEST_IDEM_KEY}`,
    created_at: '2026-11-14T00:00:00Z',
    updated_at: '2026-11-14T10:00:00Z',
  };

  await test('10.1: claimLeadEvents returns events from RPC as processing with locked_by set', async () => {
    // Verifies the application correctly parses the RPC response and returns
    // events that are already in processing state with lock metadata.
    const fetcher: typeof fetch = async (input, init) => {
      if (String(input).includes('/rest/v1/rpc/claim_lead_events') && init?.method === 'POST') {
        return new Response(JSON.stringify([claimedEvent]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('nf', { status: 404 });
    };

    const events = await claimLeadEvents({ databaseConfig: TEST_DB_CONFIG, fetcher });

    assert.equal(events.length, 1);
    assert.equal(events[0]!.status, 'processing');
    assert.equal(events[0]!.locked_by, 'zoho-sync-worker');
    assert.ok(events[0]!.lease_timeout_at);
    assert.equal(events[0]!.attempt_count, 1, 'attempt_count already incremented by RPC');
  });

  await test('10.2: claimLeadEvents returns empty array when no eligible events exist', async () => {
    // Simulates the scenario where a second worker calls the RPC and finds
    // all events already claimed (FOR UPDATE SKIP LOCKED returns nothing).
    const fetcher: typeof fetch = async (input, init) => {
      if (String(input).includes('/rest/v1/rpc/claim_lead_events') && init?.method === 'POST') {
        return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('nf', { status: 404 });
    };

    const events = await claimLeadEvents({ databaseConfig: TEST_DB_CONFIG, fetcher });
    assert.equal(events.length, 0, 'second worker must receive empty batch when events already claimed');
  });

  await test('10.3: claimLeadEvents sends correct RPC parameters including worker_id and batch_size', async () => {
    let capturedBody: Record<string, unknown> | null = null;
    const fetcher: typeof fetch = async (input, init) => {
      if (String(input).includes('/rest/v1/rpc/claim_lead_events') && init?.method === 'POST') {
        capturedBody = JSON.parse(init?.body as string ?? '{}') as Record<string, unknown>;
        return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('nf', { status: 404 });
    };

    await claimLeadEvents({
      databaseConfig: TEST_DB_CONFIG,
      workerId: 'test-worker-abc',
      batchSize: 25,
      leaseSeconds: 90,
      fetcher,
    });

    assert.ok(capturedBody);
    assert.equal(capturedBody!['p_worker_id'], 'test-worker-abc');
    assert.equal(capturedBody!['p_batch_size'], 25);
    assert.equal(capturedBody!['p_lease_seconds'], 90);
  });

  await test('10.4: claimLeadEvents returns empty array on RPC network failure (safe degradation)', async () => {
    const fetcher: typeof fetch = async () => { throw new Error('Network timeout'); };
    const events = await claimLeadEvents({ databaseConfig: TEST_DB_CONFIG, fetcher });
    assert.equal(events.length, 0, 'network failure must return empty array, not throw');
  });

  await test('10.5: claimLeadEvents returns empty array on RPC HTTP error', async () => {
    const fetcher: typeof fetch = async () => new Response('Internal Error', { status: 500 });
    const events = await claimLeadEvents({ databaseConfig: TEST_DB_CONFIG, fetcher });
    assert.equal(events.length, 0, 'HTTP 500 must return empty array, not throw');
  });

  await test('10.6: claimLeadEvents skips rows with invalid schema (partial parse resilience)', async () => {
    // Simulates a row missing required uuid field — schema parse fails, row is dropped.
    const malformedEvent = { ...claimedEvent, id: 'not-a-uuid' };
    const fetcher: typeof fetch = async (input, init) => {
      if (String(input).includes('/rest/v1/rpc/claim_lead_events') && init?.method === 'POST') {
        return new Response(JSON.stringify([malformedEvent, claimedEvent]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('nf', { status: 404 });
    };

    const events = await claimLeadEvents({ databaseConfig: TEST_DB_CONFIG, fetcher });
    // Only the valid event should be returned
    assert.equal(events.length, 1);
    assert.equal(events[0]!.id, TEST_EVENT_ID);
  });

  await test('10.7: dispatch uses default worker_id=zoho-sync-worker in claim RPC call', async () => {
    let capturedClaimBody: Record<string, unknown> | null = null;
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/rest/v1/rpc/claim_lead_events') && init?.method === 'POST') {
        capturedClaimBody = JSON.parse(init?.body as string ?? '{}') as Record<string, unknown>;
        return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('nf', { status: 404 });
    };

    await dispatchPendingLeadEvents({
      databaseConfig: TEST_DB_CONFIG, vaultKey: SYNTHETIC_VAULT_KEY,
      zohoConfig: TEST_ZOHO_CONFIG, fetcher,
    });

    assert.ok(capturedClaimBody);
    assert.equal(capturedClaimBody!['p_worker_id'], 'zoho-sync-worker');
  });

  await test('10.8: dispatch respects custom workerId and leaseSeconds options', async () => {
    let capturedClaimBody: Record<string, unknown> | null = null;
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/rest/v1/rpc/claim_lead_events') && init?.method === 'POST') {
        capturedClaimBody = JSON.parse(init?.body as string ?? '{}') as Record<string, unknown>;
        return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('nf', { status: 404 });
    };

    await dispatchPendingLeadEvents({
      databaseConfig: TEST_DB_CONFIG, vaultKey: SYNTHETIC_VAULT_KEY,
      zohoConfig: TEST_ZOHO_CONFIG, fetcher,
      workerId: 'custom-worker-01',
      leaseSeconds: 120,
      batchSize: 20,
    });

    assert.ok(capturedClaimBody);
    assert.equal(capturedClaimBody!['p_worker_id'], 'custom-worker-01');
    assert.equal(capturedClaimBody!['p_lease_seconds'], 120);
    assert.equal(capturedClaimBody!['p_batch_size'], 20);
  });

  await test('10.9: consent is verified before Zoho API call even when event is pre-claimed', async () => {
    // The RPC returns a pre-claimed event; consent must still be checked before
    // any transmission to Zoho — verifying the consent gate is not bypassed
    // by the new atomic claiming path.
    let zohoCalled = false;
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/rest/v1/rpc/claim_lead_events') && init?.method === 'POST') {
        return new Response(JSON.stringify([claimedEvent]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/lead_events') && init?.method === 'PATCH') {
        return new Response(null, { status: 204 });
      }
      if (url.includes('/rest/v1/leads') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify([FULL_LEAD]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/lead_contact_consent_events')) {
        // Returns withdrawn consent — Zoho call must be suppressed
        return new Response(JSON.stringify([consentRow('withdrawn')]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/integrations')) {
        return new Response(JSON.stringify([integrationRow()]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/crm/v6/Leads')) {
        zohoCalled = true;
        return new Response(JSON.stringify(zohoCreateSuccess()), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('nf', { status: 404 });
    };

    const summary = await dispatchPendingLeadEvents({
      databaseConfig: TEST_DB_CONFIG, vaultKey: SYNTHETIC_VAULT_KEY,
      zohoConfig: TEST_ZOHO_CONFIG, fetcher,
    });

    assert.equal(zohoCalled, false, 'Zoho API must not be called when consent is withdrawn');
    assert.equal(summary.deadLettered, 1, 'withdrawn consent is non-retryable → dead_letter');
  });

  await test('10.10: idempotency guard still applies when dispatch uses atomic claim path', async () => {
    // A lead already synced (external_crm_lead_id present) must not be re-sent to Zoho
    // even when the event is pre-claimed via the atomic RPC.
    let zohoCalled = false;
    const alreadySyncedLead = { ...FULL_LEAD, external_crm_lead_id: 'zoho-existing-999' };

    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/rest/v1/rpc/claim_lead_events') && init?.method === 'POST') {
        return new Response(JSON.stringify([claimedEvent]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/lead_events') && init?.method === 'PATCH') {
        return new Response(null, { status: 204 });
      }
      if (url.includes('/rest/v1/leads') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify([alreadySyncedLead]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/crm/v6/Leads')) {
        zohoCalled = true;
        return new Response(JSON.stringify(zohoCreateSuccess()), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('nf', { status: 404 });
    };

    const summary = await dispatchPendingLeadEvents({
      databaseConfig: TEST_DB_CONFIG, vaultKey: SYNTHETIC_VAULT_KEY,
      zohoConfig: TEST_ZOHO_CONFIG, fetcher,
    });

    assert.equal(zohoCalled, false, 'Zoho API must not be called for already-synced lead');
    assert.equal(summary.synced, 1, 'already-synced lead counts as success (idempotent)');
  });
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

async function runAllTests(): Promise<void> {
  await runSuite1();
  await runSuite2();
  await runSuite3();
  await runSuite4();
  await runSuite5();
  await runSuite6();
  await runSuite7();
  await runSuite8();
  await runSuite9();
  await runSuite10();

  const total = passed + failed;
  process.stdout.write(`\n${'─'.repeat(70)}\n`);
  process.stdout.write(`Tests: ${passed}/${total} passed`);
  if (failed > 0) process.stdout.write(`, ${failed} FAILED`);
  process.stdout.write('\n');
  if (failed > 0) process.exit(1);
}

runAllTests().catch((err) => {
  console.error('Fatal error in test suite:', err);
  process.exit(1);
});

