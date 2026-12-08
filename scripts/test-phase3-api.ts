/**
 * UqabAI Real Estate AI Assistant - Phase 3.2 Secure API Route Handlers Test Suite
 *
 * Verifies:
 * 1. Production Fail-Closed Boundary (DeferredTenantResolver returns 503; no in-memory stores in prod)
 * 2. Preflight OPTIONS Handling (204 with minimal CORS headers for valid origins; disallowed headers for invalid)
 * 3. POST /api/session/init (lifecycle, server-side UUIDs, public allowlist, origin checks, IP rate limiting)
 * 4. POST /api/chat (lifecycle, mandatory headers, idempotency UUIDv4, token verification BEFORE quota check,
 *    untrusted client history rejection, rolling renewal, 12h cap, session rate limiting)
 *
 * Run with: node --experimental-strip-types scripts/test-phase3-api.ts
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type {
  ApiResponseError,
  ApiResponseSuccess,
  ChatRequest,
  ChatResponse,
  SessionInitResponse,
} from '../src/types/api.ts';
import type {
  ITenantResolver,
  ResolveTenantOptions,
  TenantContext,
  TenantResolutionResult,
} from '../src/types/tenant.ts';
import type { AgencySettings } from '../src/types/database.ts';
import type { IChatService } from '../src/types/services.ts';
import type { SessionSigningConfig } from '../src/lib/env.ts';
import { createSessionInitHandler } from '../src/lib/api/session-init-handler.ts';
import { createChatHandler } from '../src/lib/api/chat-handler.ts';
import { handleCorsPreflight } from '../src/lib/security/cors.ts';
import { DeferredTenantResolver } from '../src/modules/tenant/tenant-resolver.interface.ts';
import { createSessionToken, verifySessionToken } from '../src/lib/security/session.ts';
import { InMemoryRateLimiter } from '../src/lib/security/rate-limiter.ts';

let passed = 0;
let failed = 0;

function test(name: string, fn: () => void | Promise<void>): void {
  const run = async () => {
    try {
      await fn();
      passed++;
      console.log(`  ✅ PASS  ${name}`);
    } catch (err) {
      failed++;
      console.error(`  ❌ FAIL  ${name}`);
      console.error(`     ${err instanceof Error ? err.stack || err.message : String(err)}`);
    }
  };
  (test as unknown as { queue: Array<() => Promise<void>> }).queue.push(run);
}
(test as unknown as { queue: Array<() => Promise<void>> }).queue = [];

async function runAll(): Promise<void> {
  const queue = (test as unknown as { queue: Array<() => Promise<void>> }).queue;
  for (const fn of queue) {
    await fn();
  }
  console.log(`\n${'='.repeat(60)}`);
  console.log(`Total: ${passed + failed} | Passed: ${passed} | Failed: ${failed}`);
  if (failed > 0) {
    console.log('SOME TESTS FAILED');
    process.exit(1);
  } else {
    console.log('ALL TESTS PASSED');
  }
}

// ============================================================================
// TEST FIXTURES & MOCK IMPLEMENTATIONS
// ============================================================================

const TEST_KEY_1 = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const TEST_KEY_2 = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';

const testSigningConfig: SessionSigningConfig = {
  activeKid: 'k1',
  keys: {
    k1: TEST_KEY_1,
    k2: TEST_KEY_2,
  },
};

const ACTIVE_AGENCY_ID = '11111111-1111-4111-8111-111111111111';
const SUSPENDED_AGENCY_ID = '22222222-2222-4222-8222-222222222222';
const REVOKED_AGENCY_ID = '33333333-3333-4333-8333-333333333333';
const QUOTA_EXHAUSTED_AGENCY_ID = '44444444-4444-4444-8444-444444444444';

function createMockTenantContext(
  id: string,
  overrides?: Partial<TenantContext['agency']>
): TenantContext {
  return {
    agency: {
      id,
      slug: 'summit-realty',
      name: 'Summit Realty',
      verifiedDomains: ['summitrealty.com', '*.primehomes.ae'],
      status: 'active',
      rateLimitRpm: 60,
      monthlyMessageQuota: 1000,
      currentMonthMessageCount: 15,
      timezone: 'Asia/Dubai',
      ...overrides,
    },
    resolvedAt: new Date(),
  };
}

function mockAgencySettings(context: TenantContext): AgencySettings {
  return {
    id: '90000000-0000-4000-8000-000000000001',
    is_singleton: true,
    agency_name: context.agency.name,
    brand_color: null,
    logo_url: null,
    primary_contact_email: null,
    primary_contact_phone: null,
    timezone: context.agency.timezone,
    default_currency: 'AED',
    assistant_name: `${context.agency.name} Assistant`,
    assistant_instructions: null,
    assistant_personality: null,
    operating_hours: {},
    qualification_criteria: {},
    fallback_contact_info: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  };
}

class MockTenantResolver implements ITenantResolver {
  public contexts = new Map<string, TenantResolutionResult>();

  constructor() {
    this.contexts.set('valid_embed_token_active', {
      success: true,
      context: createMockTenantContext(ACTIVE_AGENCY_ID),
    });

    this.contexts.set('valid_embed_token_suspended', {
      success: true,
      context: createMockTenantContext(SUSPENDED_AGENCY_ID, { status: 'suspended' }),
    });

    this.contexts.set('valid_embed_token_revoked', {
      success: true,
      context: createMockTenantContext(REVOKED_AGENCY_ID, { status: 'revoked' }),
    });

    this.contexts.set('valid_embed_token_quota_exhausted', {
      success: true,
      context: createMockTenantContext(QUOTA_EXHAUSTED_AGENCY_ID, {
        monthlyMessageQuota: 100,
        currentMonthMessageCount: 100,
      }),
    });
  }

  async resolveTenant(options: ResolveTenantOptions): Promise<TenantResolutionResult> {
    const result = this.contexts.get(options.embedToken);
    if (!result) {
      return {
        success: false,
        code: 'TOKEN_INVALID',
        message: 'Unknown or invalid embed token',
      };
    }
    return result;
  }
}

import type { ChatExecutionOptions } from '../src/types/chat.ts';

class MockChatService implements IChatService {
  public calls: Array<{ context: TenantContext; request: ChatRequest; options?: ChatExecutionOptions }> = [];
  public responseMessage = 'Mock assistant response: How can I help you find a home?';

  async processChat(
    context: TenantContext,
    request: ChatRequest,
    options?: ChatExecutionOptions
  ): Promise<ChatResponse> {
    this.calls.push({ context, request, options });
    return {
      sessionId: request.sessionId,
      message: this.responseMessage,
      suggestedProperties: [],
      appointmentPrompt: false,
      leadCaptured: false,
    };
  }
}

function createTestRequest(
  url: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string | null;
  } = {}
): Request {
  const method = options.method || 'POST';
  const reqHeaders = new Headers(options.headers || {});

  if (options.body !== undefined && options.body !== null) {
    const encoder = new TextEncoder();
    const encoded = encoder.encode(options.body);
    if (!reqHeaders.has('content-length')) {
      reqHeaders.set('content-length', String(encoded.byteLength));
    }
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoded);
        controller.close();
      },
    });
    return new Request(url, {
      method,
      headers: reqHeaders,
      body: stream,
      // @ts-expect-error: duplex required for streaming in Node.js Request
      duplex: 'half',
    });
  }

  return new Request(url, {
    method,
    headers: reqHeaders,
  });
}

// ============================================================================
// SECTION 1: PRODUCTION FAIL-CLOSED BOUNDARY
// ============================================================================

console.log('\n=== 1. PRODUCTION FAIL-CLOSED BOUNDARY ===');

test('Session Init: default production wiring fails closed with 503 SERVICE_UNAVAILABLE', async () => {
  const handler = createSessionInitHandler(); // Uses DeferredTenantResolver
  const req = createTestRequest('http://localhost/api/session/init', {
    method: 'POST',
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ embedToken: 'valid_embed_token_active' }),
  });

  const res = await handler(req);
  assert.equal(res.status, 503);
  const data = (await res.json()) as ApiResponseError;
  assert.equal(data.success, false);
  assert.equal(data.error.code, 'SERVICE_UNAVAILABLE');
  assert.ok(data.error.message.includes('Central Tenant Registry is not yet provisioned'));
});

test('Chat API: default production wiring fails closed with 503 SERVICE_UNAVAILABLE', async () => {
  const handler = createChatHandler(); // Uses DeferredTenantResolver
  const req = createTestRequest('http://localhost/api/chat', {
    method: 'POST',
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
      'x-session-token': 'any-token',
      'idempotency-key': crypto.randomUUID(),
    },
    body: JSON.stringify({
      embedToken: 'valid_embed_token_active',
      message: 'Hello',
    }),
  });

  const res = await handler(req);
  assert.equal(res.status, 503);
  const data = (await res.json()) as ApiResponseError;
  assert.equal(data.success, false);
  assert.equal(data.error.code, 'SERVICE_UNAVAILABLE');
  assert.ok(data.error.message.includes('Central Tenant Registry is not yet provisioned'));
});

test('DeferredTenantResolver: returns REGISTRY_UNAVAILABLE without reaching data stores', async () => {
  const resolver = new DeferredTenantResolver();
  const result = await resolver.resolveTenant({ embedToken: 'any_token' });
  assert.equal(result.success, false);
  assert.equal(result.code, 'REGISTRY_UNAVAILABLE');
});

// ============================================================================
// SECTION 2: PREFLIGHT OPTIONS & CORS
// ============================================================================

console.log('\n=== 2. PREFLIGHT OPTIONS & CORS ===');

test('OPTIONS /api/session/init: returns 204 with minimal CORS preflight headers on valid origin', async () => {
  const req = createTestRequest('http://localhost/api/session/init', {
    method: 'OPTIONS',
    headers: { origin: 'https://summitrealty.com' },
  });

  const res = handleCorsPreflight(req);
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), 'https://summitrealty.com');
  assert.equal(res.headers.get('access-control-allow-methods'), 'POST, OPTIONS');
  assert.ok(res.headers.get('access-control-allow-headers')?.includes('X-Session-Token'));
  assert.ok(res.headers.get('access-control-allow-headers')?.includes('Idempotency-Key'));
  assert.equal(res.headers.get('access-control-max-age'), '86400');
  assert.equal(res.headers.get('vary'), 'Origin');
});

test('OPTIONS /api/chat: returns 204 with disallowed CORS headers on missing origin', async () => {
  const req = createTestRequest('http://localhost/api/chat', {
    method: 'OPTIONS',
  });

  const res = handleCorsPreflight(req);
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), null);
  assert.equal(res.headers.get('vary'), 'Origin');
});

test('OPTIONS: returns 204 with disallowed CORS headers on opaque origin ("null")', async () => {
  const req = createTestRequest('http://localhost/api/session/init', {
    method: 'OPTIONS',
    headers: { origin: 'null' },
  });

  const res = handleCorsPreflight(req);
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), null);
  assert.equal(res.headers.get('vary'), 'Origin');
});

// ============================================================================
// SECTION 3: POST /api/session/init
// ============================================================================

console.log('\n=== 3. POST /api/session/init ===');

test('Session Init: successful initialization returns 200 with tokens and public settings', async () => {
  const mockResolver = new MockTenantResolver();
  const handler = createSessionInitHandler({
    tenantResolver: mockResolver,
    signingConfig: testSigningConfig,
    getAgencySettings: async (context) => mockAgencySettings(context),
  });

  const req = createTestRequest('http://localhost/api/session/init', {
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ embedToken: 'valid_embed_token_active' }),
  });

  const res = await handler(req);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), 'https://summitrealty.com');
  assert.equal(res.headers.get('vary'), 'Origin');

  const envelope = (await res.json()) as ApiResponseSuccess<SessionInitResponse>;
  assert.equal(envelope.success, true);
  const data = envelope.data;

  // Server-side UUID generation invariant (raw UUIDv4, without prefixes)
  assert.match(data.sessionId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.match(data.conversationId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);

  // Cryptographic token verification
  const verification = verifySessionToken(
    data.sessionToken,
    {
      expectedAid: ACTIVE_AGENCY_ID,
      expectedOri: 'https://summitrealty.com',
      expectedSid: data.sessionId,
    },
    testSigningConfig
  );
  assert.equal(verification.valid, true);

  // Public settings allowlist invariant: exactly 7 approved keys
  const agencyKeys = Object.keys(data.agency).sort();
  assert.deepStrictEqual(agencyKeys, [
    'agency_name',
    'assistant_name',
    'brand_color',
    'default_currency',
    'logo_url',
    'operating_hours',
    'timezone',
  ]);
  assert.equal('assistant_instructions' in data.agency, false);
  assert.equal('assistant_personality' in data.agency, false);
  assert.equal('qualification_criteria' in data.agency, false);
  assert.equal('primary_contact_email' in data.agency, false);
  assert.equal('primary_contact_phone' in data.agency, false);
});

test('Session Init: rejects missing Origin header with 400', async () => {
  const handler = createSessionInitHandler({
    tenantResolver: new MockTenantResolver(),
    signingConfig: testSigningConfig,
    getAgencySettings: async (context) => mockAgencySettings(context),
  });

  const req = createTestRequest('http://localhost/api/session/init', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ embedToken: 'valid_embed_token_active' }),
  });

  const res = await handler(req);
  assert.equal(res.status, 400);
  assert.equal(res.headers.get('access-control-allow-origin'), null);
});

test('Session Init: rejects opaque origin ("null") with 400', async () => {
  const handler = createSessionInitHandler({
    tenantResolver: new MockTenantResolver(),
    signingConfig: testSigningConfig,
  });

  const req = createTestRequest('http://localhost/api/session/init', {
    headers: {
      origin: 'null',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ embedToken: 'valid_embed_token_active' }),
  });

  const res = await handler(req);
  assert.equal(res.status, 400);
  assert.equal(res.headers.get('access-control-allow-origin'), null);
});

test('Session Init: rejects unauthorized origin with 403 DOMAIN_UNAUTHORIZED', async () => {
  const handler = createSessionInitHandler({
    tenantResolver: new MockTenantResolver(),
    signingConfig: testSigningConfig,
  });

  const req = createTestRequest('http://localhost/api/session/init', {
    headers: {
      origin: 'https://evil-spoof.com',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ embedToken: 'valid_embed_token_active' }),
  });

  const res = await handler(req);
  assert.equal(res.status, 403);
  // Unambiguously disallows CORS for unauthorized domains
  assert.equal(res.headers.get('access-control-allow-origin'), null);
  const data = (await res.json()) as ApiResponseError;
  assert.equal(data.error.code, 'DOMAIN_UNAUTHORIZED');
});

test('Session Init: wildcard subdomain origin matches verified domain', async () => {
  const handler = createSessionInitHandler({
    tenantResolver: new MockTenantResolver(),
    signingConfig: testSigningConfig,
    getAgencySettings: async (context) => mockAgencySettings(context),
  });

  const req = createTestRequest('http://localhost/api/session/init', {
    headers: {
      origin: 'https://dubai.primehomes.ae',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ embedToken: 'valid_embed_token_active' }),
  });

  const res = await handler(req);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), 'https://dubai.primehomes.ae');
});

test('Session Init: rejects payload exceeding 64 KB with 413 PAYLOAD_TOO_LARGE', async () => {
  const handler = createSessionInitHandler({
    tenantResolver: new MockTenantResolver(),
    signingConfig: testSigningConfig,
  });

  const oversizedBody = JSON.stringify({
    embedToken: 'valid_embed_token_active',
    extraPadding: 'x'.repeat(70000),
  });

  const req = createTestRequest('http://localhost/api/session/init', {
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
    },
    body: oversizedBody,
  });

  const res = await handler(req);
  assert.equal(res.status, 413);
  const data = (await res.json()) as ApiResponseError;
  assert.equal(data.error.code, 'PAYLOAD_TOO_LARGE');
});

test('Session Init: rejects malformed JSON body with 400 BAD_REQUEST', async () => {
  const handler = createSessionInitHandler({
    tenantResolver: new MockTenantResolver(),
    signingConfig: testSigningConfig,
  });

  const req = createTestRequest('http://localhost/api/session/init', {
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
    },
    body: '{ invalid_json: ',
  });

  const res = await handler(req);
  assert.equal(res.status, 400);
  const data = (await res.json()) as ApiResponseError;
  assert.equal(data.error.code, 'BAD_REQUEST');
});

test('Session Init: rejects suspended agency with 403 FORBIDDEN', async () => {
  const handler = createSessionInitHandler({
    tenantResolver: new MockTenantResolver(),
    signingConfig: testSigningConfig,
  });

  const req = createTestRequest('http://localhost/api/session/init', {
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ embedToken: 'valid_embed_token_suspended' }),
  });

  const res = await handler(req);
  assert.equal(res.status, 403);
  const data = (await res.json()) as ApiResponseError;
  assert.equal(data.error.code, 'FORBIDDEN');
});

test('Session Init: rejects unknown embed token with 404 TENANT_NOT_FOUND', async () => {
  const handler = createSessionInitHandler({
    tenantResolver: new MockTenantResolver(),
    signingConfig: testSigningConfig,
  });

  const req = createTestRequest('http://localhost/api/session/init', {
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ embedToken: 'non_existent_token_12345' }),
  });

  const res = await handler(req);
  assert.equal(res.status, 404);
  const data = (await res.json()) as ApiResponseError;
  assert.equal(data.error.code, 'TENANT_NOT_FOUND');
});

test('Session Init: rejects empty body with 400 BAD_REQUEST', async () => {
  const handler = createSessionInitHandler({
    tenantResolver: new MockTenantResolver(),
    signingConfig: testSigningConfig,
  });

  const req = createTestRequest('http://localhost/api/session/init', {
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
    },
    body: '',
  });

  const res = await handler(req);
  assert.equal(res.status, 400);
});

test('Session Init: rejects embed token shorter than 8 characters with 400', async () => {
  const handler = createSessionInitHandler({
    tenantResolver: new MockTenantResolver(),
    signingConfig: testSigningConfig,
  });

  const req = createTestRequest('http://localhost/api/session/init', {
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ embedToken: 'short' }),
  });

  const res = await handler(req);
  assert.equal(res.status, 400);
});

test('Session Init: enforces injected IP rate limit with 429 RATE_LIMITED', async () => {
  const rateLimiter = new InMemoryRateLimiter();
  const handler = createSessionInitHandler({
    tenantResolver: new MockTenantResolver(),
    signingConfig: testSigningConfig,
    rateLimiter,
    getAgencySettings: async (context) => mockAgencySettings(context),
  });

  const makeReq = () =>
    createTestRequest('http://localhost/api/session/init', {
      headers: {
        origin: 'https://summitrealty.com',
        'content-type': 'application/json',
        'x-forwarded-for': '203.0.113.195',
      },
      body: JSON.stringify({ embedToken: 'valid_embed_token_active' }),
    });

  // Limit is 60 rpm
  for (let i = 0; i < 60; i++) {
    const res = await handler(makeReq());
    assert.equal(res.status, 200);
  }

  // 61st request is blocked
  const blockedRes = await handler(makeReq());
  assert.equal(blockedRes.status, 429);
  const data = (await blockedRes.json()) as ApiResponseError;
  assert.equal(data.error.code, 'RATE_LIMITED');
});

// ============================================================================
// SECTION 4: POST /api/chat
// ============================================================================

console.log('\n=== 4. POST /api/chat ===');

test('Chat API: successful chat invocation returns 200 with ChatResponse', async () => {
  const mockResolver = new MockTenantResolver();
  const mockChatService = new MockChatService();
  const handler = createChatHandler({
    tenantResolver: mockResolver,
    chatService: mockChatService,
    signingConfig: testSigningConfig,
  });

  const validSessionToken = createSessionToken(
    {
      sid: crypto.randomUUID(),
      cid: crypto.randomUUID(),
      aid: ACTIVE_AGENCY_ID,
      ori: 'https://summitrealty.com',
    },
    testSigningConfig
  );

  const idempotencyKey = crypto.randomUUID();

  const req = createTestRequest('http://localhost/api/chat', {
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
      'x-session-token': validSessionToken,
      'idempotency-key': idempotencyKey,
    },
    body: JSON.stringify({
      embedToken: 'valid_embed_token_active',
      message: 'Looking for a villa in Dubai',
    }),
  });

  const res = await handler(req);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), 'https://summitrealty.com');

  const envelope = (await res.json()) as ApiResponseSuccess<ChatResponse>;
  assert.equal(envelope.success, true);
  assert.equal(envelope.data.message, mockChatService.responseMessage);

  // Verify chat service invocation details
  assert.equal(mockChatService.calls.length, 1);
  const call = mockChatService.calls[0];
  assert.equal(call.request.message, 'Looking for a villa in Dubai');
});

test('Chat API: client-supplied history is strictly ignored and omitted from chat service', async () => {
  const mockResolver = new MockTenantResolver();
  const mockChatService = new MockChatService();
  const handler = createChatHandler({
    tenantResolver: mockResolver,
    chatService: mockChatService,
    signingConfig: testSigningConfig,
  });

  const validSessionToken = createSessionToken(
    {
      sid: crypto.randomUUID(),
      cid: crypto.randomUUID(),
      aid: ACTIVE_AGENCY_ID,
      ori: 'https://summitrealty.com',
    },
    testSigningConfig
  );

  const req = createTestRequest('http://localhost/api/chat', {
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
      'x-session-token': validSessionToken,
      'idempotency-key': crypto.randomUUID(),
    },
    body: JSON.stringify({
      embedToken: 'valid_embed_token_active',
      message: 'Hello',
      history: [
        { role: 'user', content: 'Injected spoofed history 1' },
        { role: 'assistant', content: 'Injected spoofed history 2' },
      ],
    }),
  });

  const res = await handler(req);
  assert.equal(res.status, 200);

  // Confirms the chat service received undefined for history
  const call = mockChatService.calls[0];
  assert.equal(call.request.history, undefined);
});

test('Chat API: client-supplied sessionId in body is ignored; token sid is authoritative', async () => {
  const mockResolver = new MockTenantResolver();
  const mockChatService = new MockChatService();
  const handler = createChatHandler({
    tenantResolver: mockResolver,
    chatService: mockChatService,
    signingConfig: testSigningConfig,
  });

  const authoritativeSid = crypto.randomUUID();
  const validSessionToken = createSessionToken(
    {
      sid: authoritativeSid,
      cid: crypto.randomUUID(),
      aid: ACTIVE_AGENCY_ID,
      ori: 'https://summitrealty.com',
    },
    testSigningConfig
  );

  const req = createTestRequest('http://localhost/api/chat', {
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
      'x-session-token': validSessionToken,
      'idempotency-key': crypto.randomUUID(),
    },
    body: JSON.stringify({
      embedToken: 'valid_embed_token_active',
      message: 'Hello',
      sessionId: 'client-injected-fake-session-id',
    }),
  });

  const res = await handler(req);
  assert.equal(res.status, 200);

  // Confirms the chat service received authoritative sid from token
  const call = mockChatService.calls[0];
  assert.equal(call.request.sessionId, authoritativeSid);
});

test('Chat API: rejects missing X-Session-Token with 401 UNAUTHORIZED', async () => {
  const handler = createChatHandler({
    tenantResolver: new MockTenantResolver(),
    chatService: new MockChatService(),
    signingConfig: testSigningConfig,
  });

  const req = createTestRequest('http://localhost/api/chat', {
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
      'idempotency-key': crypto.randomUUID(),
    },
    body: JSON.stringify({
      embedToken: 'valid_embed_token_active',
      message: 'Hello',
    }),
  });

  const res = await handler(req);
  assert.equal(res.status, 401);
  const data = (await res.json()) as ApiResponseError;
  assert.equal(data.error.code, 'UNAUTHORIZED');
});

test('Chat API: rejects tampered X-Session-Token signature with 401 UNAUTHORIZED', async () => {
  const handler = createChatHandler({
    tenantResolver: new MockTenantResolver(),
    chatService: new MockChatService(),
    signingConfig: testSigningConfig,
  });

  const validToken = createSessionToken(
    {
      sid: crypto.randomUUID(),
      cid: crypto.randomUUID(),
      aid: ACTIVE_AGENCY_ID,
      ori: 'https://summitrealty.com',
    },
    testSigningConfig
  );
  // Tamper with the token signature portion
  const tamperedToken = `${validToken.slice(0, -6)}xxxxxx`;

  const req = createTestRequest('http://localhost/api/chat', {
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
      'x-session-token': tamperedToken,
      'idempotency-key': crypto.randomUUID(),
    },
    body: JSON.stringify({
      embedToken: 'valid_embed_token_active',
      message: 'Hello',
    }),
  });

  const res = await handler(req);
  assert.equal(res.status, 401);
  const data = (await res.json()) as ApiResponseError;
  assert.equal(data.error.code, 'UNAUTHORIZED');
});

test('Chat API: rejects session token issued for different agency with 401', async () => {
  const handler = createChatHandler({
    tenantResolver: new MockTenantResolver(),
    chatService: new MockChatService(),
    signingConfig: testSigningConfig,
  });

  // Token created with different agency ID
  const wrongAgencyToken = createSessionToken(
    {
      sid: crypto.randomUUID(),
      cid: crypto.randomUUID(),
      aid: '99999999-9999-4999-8999-999999999999',
      ori: 'https://summitrealty.com',
    },
    testSigningConfig
  );

  const req = createTestRequest('http://localhost/api/chat', {
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
      'x-session-token': wrongAgencyToken,
      'idempotency-key': crypto.randomUUID(),
    },
    body: JSON.stringify({
      embedToken: 'valid_embed_token_active',
      message: 'Hello',
    }),
  });

  const res = await handler(req);
  assert.equal(res.status, 401);
});

test('Chat API: rejects session token issued for different origin with 401', async () => {
  const handler = createChatHandler({
    tenantResolver: new MockTenantResolver(),
    chatService: new MockChatService(),
    signingConfig: testSigningConfig,
  });

  // Token created with different origin
  const wrongOriginToken = createSessionToken(
    {
      sid: crypto.randomUUID(),
      cid: crypto.randomUUID(),
      aid: ACTIVE_AGENCY_ID,
      ori: 'https://another-domain.com',
    },
    testSigningConfig
  );

  const req = createTestRequest('http://localhost/api/chat', {
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
      'x-session-token': wrongOriginToken,
      'idempotency-key': crypto.randomUUID(),
    },
    body: JSON.stringify({
      embedToken: 'valid_embed_token_active',
      message: 'Hello',
    }),
  });

  const res = await handler(req);
  assert.equal(res.status, 401);
});

test('Chat API: rejects missing idempotency key with 400 BAD_REQUEST', async () => {
  const handler = createChatHandler({
    tenantResolver: new MockTenantResolver(),
    chatService: new MockChatService(),
    signingConfig: testSigningConfig,
  });

  const validToken = createSessionToken(
    {
      sid: crypto.randomUUID(),
      cid: crypto.randomUUID(),
      aid: ACTIVE_AGENCY_ID,
      ori: 'https://summitrealty.com',
    },
    testSigningConfig
  );

  const req = createTestRequest('http://localhost/api/chat', {
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
      'x-session-token': validToken,
    },
    body: JSON.stringify({
      embedToken: 'valid_embed_token_active',
      message: 'Hello',
    }),
  });

  const res = await handler(req);
  assert.equal(res.status, 400);
  const data = (await res.json()) as ApiResponseError;
  assert.ok(data.error.message.includes('Idempotency-Key'));
});

test('Chat API: rejects non-UUIDv4 idempotency key with 400 BAD_REQUEST', async () => {
  const handler = createChatHandler({
    tenantResolver: new MockTenantResolver(),
    chatService: new MockChatService(),
    signingConfig: testSigningConfig,
  });

  const validToken = createSessionToken(
    {
      sid: crypto.randomUUID(),
      cid: crypto.randomUUID(),
      aid: ACTIVE_AGENCY_ID,
      ori: 'https://summitrealty.com',
    },
    testSigningConfig
  );

  const req = createTestRequest('http://localhost/api/chat', {
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
      'x-session-token': validToken,
      'idempotency-key': 'not-a-uuid-key',
    },
    body: JSON.stringify({
      embedToken: 'valid_embed_token_active',
      message: 'Hello',
    }),
  });

  const res = await handler(req);
  assert.equal(res.status, 400);
  const data = (await res.json()) as ApiResponseError;
  assert.ok(data.error.message.includes('UUIDv4'));
});

test('Chat API: rejects conflicting Idempotency-Key and X-Idempotency-Key headers with 400', async () => {
  const handler = createChatHandler({
    tenantResolver: new MockTenantResolver(),
    chatService: new MockChatService(),
    signingConfig: testSigningConfig,
  });

  const validToken = createSessionToken(
    {
      sid: crypto.randomUUID(),
      cid: crypto.randomUUID(),
      aid: ACTIVE_AGENCY_ID,
      ori: 'https://summitrealty.com',
    },
    testSigningConfig
  );

  const req = createTestRequest('http://localhost/api/chat', {
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
      'x-session-token': validToken,
      'idempotency-key': crypto.randomUUID(),
      'x-idempotency-key': crypto.randomUUID(), // Different UUID
    },
    body: JSON.stringify({
      embedToken: 'valid_embed_token_active',
      message: 'Hello',
    }),
  });

  const res = await handler(req);
  assert.equal(res.status, 400);
  const data = (await res.json()) as ApiResponseError;
  assert.ok(data.error.message.includes('Conflicting'));
});

test('Chat API: accepts matching Idempotency-Key and X-Idempotency-Key headers', async () => {
  const handler = createChatHandler({
    tenantResolver: new MockTenantResolver(),
    chatService: new MockChatService(),
    signingConfig: testSigningConfig,
  });

  const validToken = createSessionToken(
    {
      sid: crypto.randomUUID(),
      cid: crypto.randomUUID(),
      aid: ACTIVE_AGENCY_ID,
      ori: 'https://summitrealty.com',
    },
    testSigningConfig
  );

  const sharedKey = crypto.randomUUID();

  const req = createTestRequest('http://localhost/api/chat', {
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
      'x-session-token': validToken,
      'idempotency-key': sharedKey,
      'x-idempotency-key': sharedKey,
    },
    body: JSON.stringify({
      embedToken: 'valid_embed_token_active',
      message: 'Hello',
    }),
  });

  const res = await handler(req);
  assert.equal(res.status, 200);
});

test('Chat API: rejects payload exceeding 64 KB with 413 PAYLOAD_TOO_LARGE', async () => {
  const handler = createChatHandler({
    tenantResolver: new MockTenantResolver(),
    chatService: new MockChatService(),
    signingConfig: testSigningConfig,
  });

  const validToken = createSessionToken(
    {
      sid: crypto.randomUUID(),
      cid: crypto.randomUUID(),
      aid: ACTIVE_AGENCY_ID,
      ori: 'https://summitrealty.com',
    },
    testSigningConfig
  );

  const oversizedBody = JSON.stringify({
    embedToken: 'valid_embed_token_active',
    message: 'Hello',
    extraPadding: 'x'.repeat(70000),
  });

  const req = createTestRequest('http://localhost/api/chat', {
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
      'x-session-token': validToken,
      'idempotency-key': crypto.randomUUID(),
    },
    body: oversizedBody,
  });

  const res = await handler(req);
  assert.equal(res.status, 413);
  const data = (await res.json()) as ApiResponseError;
  assert.equal(data.error.code, 'PAYLOAD_TOO_LARGE');
});

test('Chat API: rejects malformed JSON body with 400 BAD_REQUEST', async () => {
  const handler = createChatHandler({
    tenantResolver: new MockTenantResolver(),
    chatService: new MockChatService(),
    signingConfig: testSigningConfig,
  });

  const validToken = createSessionToken(
    {
      sid: crypto.randomUUID(),
      cid: crypto.randomUUID(),
      aid: ACTIVE_AGENCY_ID,
      ori: 'https://summitrealty.com',
    },
    testSigningConfig
  );

  const req = createTestRequest('http://localhost/api/chat', {
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
      'x-session-token': validToken,
      'idempotency-key': crypto.randomUUID(),
    },
    body: '{ unclosed: ',
  });

  const res = await handler(req);
  assert.equal(res.status, 400);
  const data = (await res.json()) as ApiResponseError;
  assert.equal(data.error.code, 'BAD_REQUEST');
});

test('Chat API: rejects empty message with 400 BAD_REQUEST', async () => {
  const handler = createChatHandler({
    tenantResolver: new MockTenantResolver(),
    chatService: new MockChatService(),
    signingConfig: testSigningConfig,
  });

  const validToken = createSessionToken(
    {
      sid: crypto.randomUUID(),
      cid: crypto.randomUUID(),
      aid: ACTIVE_AGENCY_ID,
      ori: 'https://summitrealty.com',
    },
    testSigningConfig
  );

  const req = createTestRequest('http://localhost/api/chat', {
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
      'x-session-token': validToken,
      'idempotency-key': crypto.randomUUID(),
    },
    body: JSON.stringify({
      embedToken: 'valid_embed_token_active',
      message: '   ',
    }),
  });

  const res = await handler(req);
  assert.equal(res.status, 400);
});

test('Chat API: rejects message exceeding 4000 characters with 400 BAD_REQUEST', async () => {
  const handler = createChatHandler({
    tenantResolver: new MockTenantResolver(),
    chatService: new MockChatService(),
    signingConfig: testSigningConfig,
  });

  const validToken = createSessionToken(
    {
      sid: crypto.randomUUID(),
      cid: crypto.randomUUID(),
      aid: ACTIVE_AGENCY_ID,
      ori: 'https://summitrealty.com',
    },
    testSigningConfig
  );

  const req = createTestRequest('http://localhost/api/chat', {
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
      'x-session-token': validToken,
      'idempotency-key': crypto.randomUUID(),
    },
    body: JSON.stringify({
      embedToken: 'valid_embed_token_active',
      message: 'a'.repeat(4001),
    }),
  });

  const res = await handler(req);
  assert.equal(res.status, 400);
});

test('Chat API: rejects missing Origin with 400 BAD_REQUEST', async () => {
  const handler = createChatHandler({
    tenantResolver: new MockTenantResolver(),
    chatService: new MockChatService(),
    signingConfig: testSigningConfig,
  });

  const validToken = createSessionToken(
    {
      sid: crypto.randomUUID(),
      cid: crypto.randomUUID(),
      aid: ACTIVE_AGENCY_ID,
      ori: 'https://summitrealty.com',
    },
    testSigningConfig
  );

  const req = createTestRequest('http://localhost/api/chat', {
    headers: {
      'content-type': 'application/json',
      'x-session-token': validToken,
      'idempotency-key': crypto.randomUUID(),
    },
    body: JSON.stringify({
      embedToken: 'valid_embed_token_active',
      message: 'Hello',
    }),
  });

  const res = await handler(req);
  assert.equal(res.status, 400);
});

test('Chat API: rejects unauthorized Origin with 403 DOMAIN_UNAUTHORIZED', async () => {
  const handler = createChatHandler({
    tenantResolver: new MockTenantResolver(),
    chatService: new MockChatService(),
    signingConfig: testSigningConfig,
  });

  const validToken = createSessionToken(
    {
      sid: crypto.randomUUID(),
      cid: crypto.randomUUID(),
      aid: ACTIVE_AGENCY_ID,
      ori: 'https://evil-hacker.com',
    },
    testSigningConfig
  );

  const req = createTestRequest('http://localhost/api/chat', {
    headers: {
      origin: 'https://evil-hacker.com',
      'content-type': 'application/json',
      'x-session-token': validToken,
      'idempotency-key': crypto.randomUUID(),
    },
    body: JSON.stringify({
      embedToken: 'valid_embed_token_active',
      message: 'Hello',
    }),
  });

  const res = await handler(req);
  assert.equal(res.status, 403);
  const data = (await res.json()) as ApiResponseError;
  assert.equal(data.error.code, 'DOMAIN_UNAUTHORIZED');
  assert.equal(res.headers.get('access-control-allow-origin'), null);
});

test('Chat API: enforces injected IP rate limit with 429 RATE_LIMITED', async () => {
  const rateLimiter = new InMemoryRateLimiter();
  const handler = createChatHandler({
    tenantResolver: new MockTenantResolver(),
    chatService: new MockChatService(),
    signingConfig: testSigningConfig,
    rateLimiter,
  });

  // Use a new session token per request so session limit (20 rpm) is not triggered,
  // isolating the IP rate limit (60 rpm).
  const makeReq = () => {
    const token = createSessionToken(
      {
        sid: crypto.randomUUID(),
        cid: crypto.randomUUID(),
        aid: ACTIVE_AGENCY_ID,
        ori: 'https://summitrealty.com',
      },
      testSigningConfig
    );

    return createTestRequest('http://localhost/api/chat', {
      headers: {
        origin: 'https://summitrealty.com',
        'content-type': 'application/json',
        'x-session-token': token,
        'idempotency-key': crypto.randomUUID(),
        'x-forwarded-for': '198.51.100.42',
      },
      body: JSON.stringify({
        embedToken: 'valid_embed_token_active',
        message: 'Hello',
      }),
    });
  };

  // IP Limit is 60 rpm
  for (let i = 0; i < 60; i++) {
    const res = await handler(makeReq());
    assert.equal(res.status, 200);
  }

  // 61st is blocked by IP rate limit
  const blockedRes = await handler(makeReq());
  assert.equal(blockedRes.status, 429);
  const data = (await blockedRes.json()) as ApiResponseError;
  assert.equal(data.error.code, 'RATE_LIMITED');
});

test('Chat API: returns 503 SERVICE_UNAVAILABLE when chatService is not configured', async () => {
  const handler = createChatHandler({
    tenantResolver: new MockTenantResolver(),
    // chatService omitted
    signingConfig: testSigningConfig,
  });

  const validToken = createSessionToken(
    {
      sid: crypto.randomUUID(),
      cid: crypto.randomUUID(),
      aid: ACTIVE_AGENCY_ID,
      ori: 'https://summitrealty.com',
    },
    testSigningConfig
  );

  const req = createTestRequest('http://localhost/api/chat', {
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
      'x-session-token': validToken,
      'idempotency-key': crypto.randomUUID(),
    },
    body: JSON.stringify({
      embedToken: 'valid_embed_token_active',
      message: 'Hello',
    }),
  });

  const res = await handler(req);
  assert.equal(res.status, 503);
  const data = (await res.json()) as ApiResponseError;
  assert.equal(data.error.code, 'SERVICE_UNAVAILABLE');
});

// ============================================================================
// SECTION 5: INVARIANT 3 - TOKEN VERIFICATION BEFORE QUOTA REVELATION
// ============================================================================

console.log('\n=== 5. INVARIANT 3: TOKEN VERIFICATION PRECEDES QUOTA CHECK ===');

test('Invariant 3: Invalid token on quota-exhausted agency returns 401 UNAUTHORIZED (does NOT leak quota status)', async () => {
  const mockChatService = new MockChatService();
  const handler = createChatHandler({
    tenantResolver: new MockTenantResolver(),
    chatService: mockChatService,
    signingConfig: testSigningConfig,
  });

  const req = createTestRequest('http://localhost/api/chat', {
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
      'x-session-token': 'invalid.or.fake.token',
      'idempotency-key': crypto.randomUUID(),
    },
    body: JSON.stringify({
      embedToken: 'valid_embed_token_quota_exhausted',
      message: 'Probe quota status',
    }),
  });

  const res = await handler(req);
  assert.equal(res.status, 401); // MUST be 401, not 429!
  const data = (await res.json()) as ApiResponseError;
  assert.equal(data.error.code, 'UNAUTHORIZED');
  assert.equal(mockChatService.calls.length, 0); // No execution
});

test('Invariant 3: Valid token on quota-exhausted agency returns 429 QUOTA_EXCEEDED before AI execution', async () => {
  const mockChatService = new MockChatService();
  const handler = createChatHandler({
    tenantResolver: new MockTenantResolver(),
    chatService: mockChatService,
    signingConfig: testSigningConfig,
  });

  const validToken = createSessionToken(
    {
      sid: crypto.randomUUID(),
      cid: crypto.randomUUID(),
      aid: QUOTA_EXHAUSTED_AGENCY_ID,
      ori: 'https://summitrealty.com',
    },
    testSigningConfig
  );

  const req = createTestRequest('http://localhost/api/chat', {
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
      'x-session-token': validToken,
      'idempotency-key': crypto.randomUUID(),
    },
    body: JSON.stringify({
      embedToken: 'valid_embed_token_quota_exhausted',
      message: 'Should be rejected by quota pre-check',
    }),
  });

  const res = await handler(req);
  assert.equal(res.status, 429);
  const data = (await res.json()) as ApiResponseError;
  assert.equal(data.error.code, 'QUOTA_EXCEEDED');
  assert.equal(mockChatService.calls.length, 0); // No execution
});

test('Fix 1: An invalid session token cannot receive HTTP 429 merely because the resolver reports quota exhaustion (must return 401)', async () => {
  const mockChatService = new MockChatService();
  const quotaExhaustedResolver: ITenantResolver = {
    async resolveTenant() {
      return {
        success: false,
        code: 'QUOTA_EXCEEDED',
        agencyId: ACTIVE_AGENCY_ID,
        verifiedDomains: ['summitrealty.com'],
        message: 'Agency quota exhausted in resolver',
      };
    },
  };

  const handler = createChatHandler({
    tenantResolver: quotaExhaustedResolver,
    chatService: mockChatService,
    signingConfig: testSigningConfig,
    nodeEnv: 'test',
  });

  const req = createTestRequest('http://localhost/api/chat', {
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
      'x-session-token': 'invalid.or.forged.session.token',
      'idempotency-key': crypto.randomUUID(),
    },
    body: JSON.stringify({
      embedToken: 'any_embed_token',
      message: 'Probe quota with invalid token',
    }),
  });

  const res = await handler(req);
  assert.equal(res.status, 401, 'Invalid session token MUST return 401, not 429');
  const data = (await res.json()) as ApiResponseError;
  assert.equal(data.error.code, 'UNAUTHORIZED');
  assert.equal(mockChatService.calls.length, 0, 'ChatService must never be called on rejected request');
});

test('Fix 1: A valid session token receives HTTP 429 when the resolver reports quota exhaustion in test/dev', async () => {
  const mockChatService = new MockChatService();
  const quotaExhaustedResolver: ITenantResolver = {
    async resolveTenant() {
      return {
        success: false,
        code: 'QUOTA_EXCEEDED',
        agencyId: ACTIVE_AGENCY_ID,
        verifiedDomains: ['summitrealty.com'],
        message: 'Agency quota exhausted in resolver',
      };
    },
  };

  const handler = createChatHandler({
    tenantResolver: quotaExhaustedResolver,
    chatService: mockChatService,
    signingConfig: testSigningConfig,
    nodeEnv: 'development',
  });

  const validToken = createSessionToken(
    {
      sid: crypto.randomUUID(),
      cid: crypto.randomUUID(),
      aid: ACTIVE_AGENCY_ID,
      ori: 'https://summitrealty.com',
    },
    testSigningConfig
  );

  const req = createTestRequest('http://localhost/api/chat', {
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
      'x-session-token': validToken,
      'idempotency-key': crypto.randomUUID(),
    },
    body: JSON.stringify({
      embedToken: 'any_embed_token',
      message: 'Legitimate chat request',
    }),
  });

  const res = await handler(req);
  assert.equal(res.status, 429, 'Authenticated session receives 429 when resolver reports quota exhausted');
  const data = (await res.json()) as ApiResponseError;
  assert.equal(data.error.code, 'QUOTA_EXCEEDED');
  assert.equal(mockChatService.calls.length, 0, 'ChatService must never be called on quota-exhausted request');
});

test('Cross-Tenant: A valid token for Agency B must not receive Agency A\'s quota status when using Agency A\'s embed token', async () => {
  const mockChatService = new MockChatService();
  const AGENCY_A_ID = ACTIVE_AGENCY_ID;
  const AGENCY_B_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

  // Resolver authoritatively resolves Agency A's embed token to Agency A with QUOTA_EXCEEDED
  const agencyAQuotaExhaustedResolver: ITenantResolver = {
    async resolveTenant(options) {
      if (options.embedToken === 'agency_a_embed_token') {
        return {
          success: false,
          code: 'QUOTA_EXCEEDED',
          agencyId: AGENCY_A_ID,
          verifiedDomains: ['summitrealty.com'],
          message: 'Agency A quota exhausted in resolver',
        };
      }
      return {
        success: false,
        code: 'TOKEN_INVALID',
        message: 'Unknown token',
      };
    },
  };

  const handler = createChatHandler({
    tenantResolver: agencyAQuotaExhaustedResolver,
    chatService: mockChatService,
    signingConfig: testSigningConfig,
    nodeEnv: 'development',
  });

  // Client holds a valid token signed for Agency B
  const agencyBValidToken = createSessionToken(
    {
      sid: crypto.randomUUID(),
      cid: crypto.randomUUID(),
      aid: AGENCY_B_ID,
      ori: 'https://summitrealty.com',
    },
    testSigningConfig
  );

  // Client requests with Agency A's embed token
  const req = createTestRequest('http://localhost/api/chat', {
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
      'x-session-token': agencyBValidToken,
      'idempotency-key': crypto.randomUUID(),
    },
    body: JSON.stringify({
      embedToken: 'agency_a_embed_token',
      message: 'Attempting cross-tenant quota probe',
    }),
  });

  const res = await handler(req);
  assert.equal(res.status, 401, 'Valid token for Agency B must receive 401 UNAUTHORIZED, not 429');
  const data = (await res.json()) as ApiResponseError;
  assert.equal(data.error.code, 'UNAUTHORIZED');
  assert.ok(data.error.message.includes('agency ID mismatch'));
  assert.equal(mockChatService.calls.length, 0, 'ChatService must never be called on cross-tenant request');
});

test('Resolver QUOTA_EXCEEDED without agencyId rejects with 401 UNAUTHORIZED', async () => {
  const mockChatService = new MockChatService();
  const resolverWithoutAid: ITenantResolver = {
    async resolveTenant() {
      return {
        success: false,
        code: 'QUOTA_EXCEEDED',
        message: 'Quota exceeded with no agency identity',
      };
    },
  };

  const handler = createChatHandler({
    tenantResolver: resolverWithoutAid,
    chatService: mockChatService,
    signingConfig: testSigningConfig,
    nodeEnv: 'development',
  });

  const token = createSessionToken(
    {
      sid: crypto.randomUUID(),
      cid: crypto.randomUUID(),
      aid: ACTIVE_AGENCY_ID,
      ori: 'https://summitrealty.com',
    },
    testSigningConfig
  );

  const req = createTestRequest('http://localhost/api/chat', {
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
      'x-session-token': token,
      'idempotency-key': crypto.randomUUID(),
    },
    body: JSON.stringify({
      embedToken: 'any_token',
      message: 'Hello',
    }),
  });

  const res = await handler(req);
  assert.equal(res.status, 401);
  assert.equal(mockChatService.calls.length, 0);
});

test('Fix 2: Snapshot quota check works and enforces 429 in test/development', async () => {
  const mockChatService = new MockChatService();
  const handler = createChatHandler({
    tenantResolver: new MockTenantResolver(),
    chatService: mockChatService,
    signingConfig: testSigningConfig,
    nodeEnv: 'development',
  });

  const validToken = createSessionToken(
    {
      sid: crypto.randomUUID(),
      cid: crypto.randomUUID(),
      aid: QUOTA_EXHAUSTED_AGENCY_ID,
      ori: 'https://summitrealty.com',
    },
    testSigningConfig
  );

  const req = createTestRequest('http://localhost/api/chat', {
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
      'x-session-token': validToken,
      'idempotency-key': crypto.randomUUID(),
    },
    body: JSON.stringify({
      embedToken: 'valid_embed_token_quota_exhausted',
      message: 'Checking dev snapshot quota enforcement',
    }),
  });

  const res = await handler(req);
  assert.equal(res.status, 429);
  const data = (await res.json()) as ApiResponseError;
  assert.equal(data.error.code, 'QUOTA_EXCEEDED');
  assert.equal(mockChatService.calls.length, 0, 'ChatService must never be called when snapshot quota is exceeded in dev');
});

test('Fix 2: Snapshot quota check is skipped in production mode', async () => {
  const mockChatService = new MockChatService();
  const handler = createChatHandler({
    tenantResolver: new MockTenantResolver(),
    chatService: mockChatService,
    signingConfig: testSigningConfig,
    nodeEnv: 'production',
  });

  const validToken = createSessionToken(
    {
      sid: crypto.randomUUID(),
      cid: crypto.randomUUID(),
      aid: QUOTA_EXHAUSTED_AGENCY_ID,
      ori: 'https://summitrealty.com',
    },
    testSigningConfig
  );

  const req = createTestRequest('http://localhost/api/chat', {
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
      'x-session-token': validToken,
      'idempotency-key': crypto.randomUUID(),
    },
    body: JSON.stringify({
      embedToken: 'valid_embed_token_quota_exhausted',
      message: 'Checking production snapshot skip',
    }),
  });

  const res = await handler(req);
  assert.equal(res.status, 200, 'Production must skip snapshot quota check and proceed to chat service');
  assert.equal(mockChatService.calls.length, 1, 'ChatService is executed when production skips snapshot quota check');
});

test('Fix 2: Production does not silently fall back to snapshot quota enforcement', async () => {
  const mockChatService = new MockChatService();
  const quotaMaxedResolver: ITenantResolver = {
    async resolveTenant() {
      return {
        success: true,
        context: createMockTenantContext(ACTIVE_AGENCY_ID, {
          monthlyMessageQuota: 50,
          currentMonthMessageCount: 50,
        }),
      };
    },
  };

  const handler = createChatHandler({
    tenantResolver: quotaMaxedResolver,
    chatService: mockChatService,
    signingConfig: testSigningConfig,
    nodeEnv: 'production',
  });

  const validToken = createSessionToken(
    {
      sid: crypto.randomUUID(),
      cid: crypto.randomUUID(),
      aid: ACTIVE_AGENCY_ID,
      ori: 'https://summitrealty.com',
    },
    testSigningConfig
  );

  const req = createTestRequest('http://localhost/api/chat', {
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
      'x-session-token': validToken,
      'idempotency-key': crypto.randomUUID(),
    },
    body: JSON.stringify({
      embedToken: 'valid_embed_token_active',
      message: 'Verifying no snapshot quota fallback in production',
    }),
  });

  const res = await handler(req);
  assert.equal(res.status, 200, 'Must not return 429 under production mode');
  const data = (await res.json()) as ApiResponseSuccess<ChatResponse>;
  assert.equal(data.success, true);
  assert.equal(mockChatService.calls.length, 1);
});

// ============================================================================
// SECTION 6: ROLLING RENEWAL & EXPIRATION BOUNDARIES
// ============================================================================

console.log('\n=== 6. ROLLING RENEWAL & EXPIRATION BOUNDARIES ===');

test('Rolling Renewal: token age >= 15m issues renewed X-Session-Token header', async () => {
  const mockChatService = new MockChatService();
  const baseTime = 1700000000000;
  let simulatedTime = baseTime;

  const handler = createChatHandler({
    tenantResolver: new MockTenantResolver(),
    chatService: mockChatService,
    signingConfig: testSigningConfig,
    now: () => simulatedTime,
  });

  // Issue token at baseTime
  const token = createSessionToken(
    {
      sid: crypto.randomUUID(),
      cid: crypto.randomUUID(),
      aid: ACTIVE_AGENCY_ID,
      ori: 'https://summitrealty.com',
      now: baseTime,
      sat: baseTime,
    },
    testSigningConfig
  );

  // Advance clock by 16 minutes (past 15-minute threshold)
  simulatedTime = baseTime + 16 * 60 * 1000;

  const req = createTestRequest('http://localhost/api/chat', {
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
      'x-session-token': token,
      'idempotency-key': crypto.randomUUID(),
    },
    body: JSON.stringify({
      embedToken: 'valid_embed_token_active',
      message: 'Hello',
    }),
  });

  const res = await handler(req);
  assert.equal(res.status, 200);

  const renewedToken = res.headers.get('x-session-token');
  assert.ok(renewedToken, 'Expected renewed X-Session-Token header');
  assert.notEqual(renewedToken, token);
  assert.equal(res.headers.get('access-control-expose-headers'), 'X-Session-Token');

  // Verify the renewed token is valid
  const verified = verifySessionToken(
    renewedToken,
    {
      expectedAid: ACTIVE_AGENCY_ID,
      expectedOri: 'https://summitrealty.com',
      now: simulatedTime,
    },
    testSigningConfig
  );
  assert.equal(verified.valid, true);
  if (verified.valid) {
    assert.equal(verified.payload.sat, baseTime); // Preserves original sat anchor
    assert.equal(verified.payload.iat, simulatedTime); // Updates iat to current time
  }
});

test('Rolling Renewal: token age < 15m does not issue renewed token', async () => {
  const baseTime = 1700000000000;
  let simulatedTime = baseTime;

  const handler = createChatHandler({
    tenantResolver: new MockTenantResolver(),
    chatService: new MockChatService(),
    signingConfig: testSigningConfig,
    now: () => simulatedTime,
  });

  const token = createSessionToken(
    {
      sid: crypto.randomUUID(),
      cid: crypto.randomUUID(),
      aid: ACTIVE_AGENCY_ID,
      ori: 'https://summitrealty.com',
      now: baseTime,
      sat: baseTime,
    },
    testSigningConfig
  );

  // Advance clock by only 5 minutes
  simulatedTime = baseTime + 5 * 60 * 1000;

  const req = createTestRequest('http://localhost/api/chat', {
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
      'x-session-token': token,
      'idempotency-key': crypto.randomUUID(),
    },
    body: JSON.stringify({
      embedToken: 'valid_embed_token_active',
      message: 'Hello',
    }),
  });

  const res = await handler(req);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-session-token'), null);
});

test('Session Expiration: token older than 2 hours is rejected with 401', async () => {
  const baseTime = 1700000000000;
  let simulatedTime = baseTime;

  const handler = createChatHandler({
    tenantResolver: new MockTenantResolver(),
    chatService: new MockChatService(),
    signingConfig: testSigningConfig,
    now: () => simulatedTime,
  });

  const token = createSessionToken(
    {
      sid: crypto.randomUUID(),
      cid: crypto.randomUUID(),
      aid: ACTIVE_AGENCY_ID,
      ori: 'https://summitrealty.com',
      now: baseTime,
      sat: baseTime,
    },
    testSigningConfig
  );

  // Advance clock by 2 hours and 1 millisecond
  simulatedTime = baseTime + 2 * 60 * 60 * 1000 + 1;

  const req = createTestRequest('http://localhost/api/chat', {
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
      'x-session-token': token,
      'idempotency-key': crypto.randomUUID(),
    },
    body: JSON.stringify({
      embedToken: 'valid_embed_token_active',
      message: 'Hello',
    }),
  });

  const res = await handler(req);
  assert.equal(res.status, 401);
  const data = (await res.json()) as ApiResponseError;
  assert.ok(data.error.message.includes('expired'));
});

test('Session Expiration: session exceeding 12-hour absolute ceiling is rejected with 401', async () => {
  const baseTime = 1700000000000;
  let simulatedTime = baseTime;

  const handler = createChatHandler({
    tenantResolver: new MockTenantResolver(),
    chatService: new MockChatService(),
    signingConfig: testSigningConfig,
    now: () => simulatedTime,
  });

  // Token created with sat 12 hours ago
  const sat = baseTime;
  const nowIssued = sat + 11 * 60 * 60 * 1000; // Issued at 11h
  const token = createSessionToken(
    {
      sid: crypto.randomUUID(),
      cid: crypto.randomUUID(),
      aid: ACTIVE_AGENCY_ID,
      ori: 'https://summitrealty.com',
      sat,
      now: nowIssued,
    },
    testSigningConfig
  );

  // Present the token at 12 hours and 1 second after sat
  simulatedTime = sat + 12 * 60 * 60 * 1000 + 1000;

  const req = createTestRequest('http://localhost/api/chat', {
    headers: {
      origin: 'https://summitrealty.com',
      'content-type': 'application/json',
      'x-session-token': token,
      'idempotency-key': crypto.randomUUID(),
    },
    body: JSON.stringify({
      embedToken: 'valid_embed_token_active',
      message: 'Hello',
    }),
  });

  const res = await handler(req);
  assert.equal(res.status, 401);
  const data = (await res.json()) as ApiResponseError;
  assert.ok(
    data.error.message.includes('absolute session lifetime') ||
      data.error.message.includes('expired')
  );
});

test('Chat API: enforces injected session rate limit with 429 RATE_LIMITED', async () => {
  const rateLimiter = new InMemoryRateLimiter();
  const handler = createChatHandler({
    tenantResolver: new MockTenantResolver(),
    chatService: new MockChatService(),
    signingConfig: testSigningConfig,
    rateLimiter,
  });

  const sid = crypto.randomUUID();
  const token = createSessionToken(
    {
      sid,
      cid: crypto.randomUUID(),
      aid: ACTIVE_AGENCY_ID,
      ori: 'https://summitrealty.com',
    },
    testSigningConfig
  );

  const makeReq = () =>
    createTestRequest('http://localhost/api/chat', {
      headers: {
        origin: 'https://summitrealty.com',
        'content-type': 'application/json',
        'x-session-token': token,
        'idempotency-key': crypto.randomUUID(),
      },
      body: JSON.stringify({
        embedToken: 'valid_embed_token_active',
        message: 'Hello',
      }),
    });

  // Session limit is 20 rpm
  for (let i = 0; i < 20; i++) {
    const res = await handler(makeReq());
    assert.equal(res.status, 200);
  }

  // 21st request from same session is blocked
  const blockedRes = await handler(makeReq());
  assert.equal(blockedRes.status, 429);
  const data = (await blockedRes.json()) as ApiResponseError;
  assert.equal(data.error.code, 'RATE_LIMITED');
});

// ============================================================================
// Run
// ============================================================================

runAll();
