/**
 * UqabAI Real Estate AI Assistant - Phase 5.1 Test Suite
 *
 * Tests the headless ChatSessionController and useChatSession hook:
 * 1. Session initialization (POST /api/session/init, embedToken in body, origin from request)
 * 2. Signed token is private to state and only persisted in tab-scoped sessionStorage
 * 3. Successful chat message dispatch (exact headers, body contracts, optimistic updates)
 * 4. Rolling token renewal (header capture, updated in-memory token for next turn)
 * 5. Token expiration handling (HTTP 401, status transition to 'expired', message preserved)
 * 6. Idempotency management (fresh UUIDv4 per turn, strictly preserved key on retry)
 * 7. Concurrent submission prevention (rejects overlapping turns while in_flight)
 * 8. Network failure recovery (no lost messages, retry state)
 * 9. Client history non-trust (verifies client never sends history or sessionId in body)
 * 10. Session reset (wipes in-memory token and state)
 */

import assert from 'node:assert/strict';
import { ChatSessionController } from '../src/components/widget/hooks/chat-session-controller.ts';
import type {
  ApiResponseSuccess,
  ChatResponse,
  PropertySummary,
  SessionInitResponse,
} from '../src/types/api.ts';
import type { PublicAgencySettings } from '../src/lib/validation/session.ts';

let passed = 0;
let failed = 0;
const testQueue: Array<{ name: string; fn: () => void | Promise<void> }> = [];

function test(name: string, fn: () => void | Promise<void>) {
  testQueue.push({ name, fn });
}

async function runAll() {
  for (const { name, fn } of testQueue) {
    try {
      await fn();
      passed++;
      console.log(`  ✅ PASS  ${name}`);
    } catch (err: unknown) {
      failed++;
      console.error(`  ❌ FAIL  ${name}`);
      console.error(err);
    }
  }

  console.log(`\n============================================================`);
  console.log(`Total: ${testQueue.length} | Passed: ${passed} | Failed: ${failed}`);
  if (failed > 0) {
    console.error('TESTS FAILED');
    process.exit(1);
  } else {
    console.log('ALL PHASE 5.1 TESTS PASSED');
  }
}

// ============================================================================
// TEST FIXTURES
// ============================================================================

const samplePublicAgency: PublicAgencySettings = {
  agency_name: 'Summit Realty Dubai',
  assistant_name: 'Sara',
  brand_color: '#0A84FF',
  logo_url: 'https://summitrealty.com/logo.png',
  default_currency: 'AED',
  timezone: 'Asia/Dubai',
  operating_hours: {
    monday: { start: '09:00', end: '18:00' },
    tuesday: { start: '09:00', end: '18:00' },
    wednesday: { start: '09:00', end: '18:00' },
    thursday: { start: '09:00', end: '18:00' },
    friday: { start: '09:00', end: '18:00' },
    saturday: null,
    sunday: null,
  },
};

const samplePropertySummary: PropertySummary = {
  id: '99999999-9999-4999-8999-999999999999',
  isDemoSample: false,
  title: 'Verified Harbor Apartment',
  price: 2400000,
  currency: 'AED',
  bedrooms: 2,
  bathrooms: 2,
  city: 'Dubai',
  community: 'Harbor Point',
  propertyType: 'apartment',
  listingType: 'sale',
  primaryImageUrl: null,
  listingUrl: 'https://agency.example/listings/verified-harbor-apartment',
};

// ============================================================================
// 1. INITIALIZATION TESTS
// ============================================================================

test('Init: successfully initializes session, captures in-memory token, and stores agency branding', async () => {
  let capturedUrl = '';
  let capturedMethod = '';
  const capturedBody: { value: Record<string, unknown> | null } = { value: null };

  const mockFetch: typeof fetch = async (input, init) => {
    capturedUrl = String(input);
    capturedMethod = init?.method ?? 'GET';
    capturedBody.value = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;

    const resBody: ApiResponseSuccess<SessionInitResponse> = {
      success: true,
      data: {
        sessionToken: 'test_hmac_session_token_123',
        sessionId: '11111111-1111-4111-8111-111111111111',
        conversationId: '22222222-2222-4222-8222-222222222222',
        agency: samplePublicAgency,
      },
    };

    return new Response(JSON.stringify(resBody), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const controller = new ChatSessionController({
    embedToken: 'valid_embed_token_12345',
    apiBaseUrl: 'https://api.uqab.ai',
    customFetch: mockFetch,
  });

  assert.equal(controller.getState().status, 'uninitialized');
  assert.equal(controller.hasSessionToken(), false);

  await controller.initSession();

  assert.ok(capturedBody.value);
  assert.equal(capturedUrl, 'https://api.uqab.ai/api/session/init');
  assert.equal(capturedMethod, 'POST');
  assert.equal(capturedBody.value.embedToken, 'valid_embed_token_12345');

  const state = controller.getState();
  assert.equal(state.status, 'ready');
  assert.equal(state.sessionId, '11111111-1111-4111-8111-111111111111');
  assert.equal(state.conversationId, '22222222-2222-4222-8222-222222222222');
  assert.deepEqual(state.agency, samplePublicAgency);
  assert.equal(controller.hasSessionToken(), true);
});

test('Init: handles 404 tenant not found or 503 fail-closed gracefully', async () => {
  const mockFetch: typeof fetch = async () => {
    return new Response(
      JSON.stringify({
        success: false,
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: 'Central tenant registry is unavailable',
        },
      }),
      { status: 503, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const controller = new ChatSessionController({
    embedToken: 'invalid_token_12345',
    customFetch: mockFetch,
  });

  await controller.initSession();

  const state = controller.getState();
  assert.equal(state.status, 'error');
  assert.equal(state.error?.code, 'SERVICE_UNAVAILABLE');
  assert.equal(state.error?.statusCode, 503);
  assert.equal(controller.hasSessionToken(), false);
});

test('Init: rejects malformed success payloads instead of entering ready state', async () => {
  const controller = new ChatSessionController({
    embedToken: 'valid_embed_token_12345',
    customFetch: async () => new Response(JSON.stringify({
      success: true,
      data: { sessionToken: 'token', sessionId: 'sid', conversationId: 'cid', agency: {} },
    }), { status: 200 }),
  });
  await controller.initSession();
  assert.equal(controller.getState().status, 'error');
  assert.equal(controller.getState().error?.code, 'INVALID_RESPONSE');
  assert.equal(controller.hasSessionToken(), false);
});

// ============================================================================
// 2. IN-MEMORY STORAGE SECURITY
// ============================================================================

test('Security: signed session token is private to state and stored only in sessionStorage', async () => {
  const mockStorage: Record<string, string> = {};
  const mockFetch: typeof fetch = async () => {
      const resBody: ApiResponseSuccess<SessionInitResponse> = {
        success: true,
        data: {
          sessionToken: 'secret_hmac_token_must_not_leak',
          sessionId: '11111111-1111-4111-8111-111111111111',
          conversationId: '22222222-2222-4222-8222-222222222222',
          agency: samplePublicAgency,
        },
      };
      return new Response(JSON.stringify(resBody), { status: 200 });
    };

  const controller = new ChatSessionController({
      embedToken: 'valid_embed_token_12345',
      customFetch: mockFetch,
      sessionStorage: {
        getItem: (key) => mockStorage[`session:${key}`] ?? null,
        setItem: (key, value) => { mockStorage[`session:${key}`] = value; },
        removeItem: (key) => { delete mockStorage[`session:${key}`]; },
      },
    });

    await controller.initSession();

    assert.equal(controller.hasSessionToken(), true);
    // Verify token does not appear in public state
    const publicState = JSON.stringify(controller.getState());
    assert.ok(!publicState.includes('secret_hmac_token_must_not_leak'), 'Token must not be in public state');

  assert.equal(Object.keys(mockStorage).some((key) => key.startsWith('local:')), false);
  assert.equal(Object.values(mockStorage).includes('secret_hmac_token_must_not_leak'), true);
});

// ============================================================================
// 3. SUCCESSFUL MESSAGE DISPATCH & HEADERS
// ============================================================================

test('Chat: sends exact required headers (X-Session-Token, Idempotency-Key) and updates messages', async () => {
  let requestHeaders: Record<string, string> = {};
  const requestBody: { value: Record<string, unknown> | null } = { value: null };

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('/api/session/init')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            sessionToken: 'active_session_token_aaa',
            sessionId: '11111111-1111-4111-8111-111111111111',
            conversationId: '22222222-2222-4222-8222-222222222222',
            agency: samplePublicAgency,
          },
        }),
        { status: 200 }
      );
    }

    if (url.includes('/api/chat')) {
      const headers = new Headers(init?.headers);
      requestHeaders = {
        'x-session-token': headers.get('x-session-token') || '',
        'idempotency-key': headers.get('idempotency-key') || '',
        'content-type': headers.get('content-type') || '',
      };
      requestBody.value = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;

      const chatRes: ApiResponseSuccess<ChatResponse> = {
        success: true,
        data: {
          sessionId: '11111111-1111-4111-8111-111111111111',
          message: 'I found 2 luxury villas in Palm Jumeirah.',
          structuredResponse: { version: 'chat_response@1', blocks: [] },
          appointmentPrompt: false,
          leadCaptured: true,
          suggestedProperties: [samplePropertySummary],
        },
      };

      return new Response(JSON.stringify(chatRes), { status: 200 });
    }

    throw new Error(`Unexpected endpoint ${url}`);
  };

  const controller = new ChatSessionController({
    embedToken: 'valid_embed_token_12345',
    customFetch: mockFetch,
  });

  await controller.initSession();

  const success = await controller.sendMessage('Show me villas in Palm Jumeirah');
  assert.equal(success, true);

  assert.ok(requestBody.value);
  // Exact headers verification
  assert.equal(requestHeaders['x-session-token'], 'active_session_token_aaa');
  assert.ok(requestHeaders['idempotency-key'].length > 10, 'Idempotency-Key must be non-empty');
  assert.equal(requestHeaders['content-type'], 'application/json');

  // Exact body verification
  assert.equal(requestBody.value.embedToken, 'valid_embed_token_12345');
  assert.equal(requestBody.value.message, 'Show me villas in Palm Jumeirah');
  assert.equal(requestBody.value.history, undefined, 'Client must NEVER send history');
  assert.equal(requestBody.value.sessionId, undefined, 'Client must NEVER send sessionId in body');

  // Messages verification
  const messages = controller.getState().messages;
  assert.equal(messages.length, 2);
  assert.equal(messages[0].role, 'user');
  assert.equal(messages[0].status, 'sent');
  assert.equal(messages[0].content, 'Show me villas in Palm Jumeirah');
  assert.equal(messages[1].role, 'assistant');
  assert.equal(messages[1].status, 'sent');
  assert.equal(messages[1].content, 'I found 2 luxury villas in Palm Jumeirah.');
  assert.equal(messages[1].leadCaptured, true);
  assert.deepEqual(messages[1].suggestedProperties, [samplePropertySummary]);
  assert.equal(controller.getState().status, 'ready');
});

// ============================================================================
// 4. ROLLING TOKEN RENEWAL
// ============================================================================

test('Renewal: captures renewed X-Session-Token header from /api/chat and uses it on next turn', async () => {
  let callCount = 0;
  const sentTokens: string[] = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('/api/session/init')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            sessionToken: 'initial_token_turn_0',
            sessionId: '11111111-1111-4111-8111-111111111111',
            conversationId: '22222222-2222-4222-8222-222222222222',
            agency: samplePublicAgency,
          },
        }),
        { status: 200 }
      );
    }

    if (url.includes('/api/chat')) {
      callCount++;
      const headers = new Headers(init?.headers);
      sentTokens.push(headers.get('x-session-token') || '');

      const responseHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
      };

      // Turn 1 returns a renewed token header (after 15m idle)
      if (callCount === 1) {
        responseHeaders['X-Session-Token'] = 'renewed_token_turn_1';
      }

      return new Response(
        JSON.stringify({
          success: true,
          data: {
            sessionId: '11111111-1111-4111-8111-111111111111',
            message: `Response for turn ${callCount}`,
            structuredResponse: { version: 'chat_response@1', blocks: [] },
          },
        }),
        { status: 200, headers: responseHeaders }
      );
    }

    throw new Error(`Unexpected endpoint ${url}`);
  };

  const controller = new ChatSessionController({
    embedToken: 'valid_embed_token_12345',
    customFetch: mockFetch,
  });

  await controller.initSession();

  // Turn 1: uses initial token
  await controller.sendMessage('Message 1');
  assert.equal(sentTokens[0], 'initial_token_turn_0');

  // Turn 2: must use the renewed token received from Turn 1 response headers!
  await controller.sendMessage('Message 2');
  assert.equal(sentTokens[1], 'renewed_token_turn_1');
});

// ============================================================================
// 5. SESSION EXPIRATION (HTTP 401)
// ============================================================================

test('Expiry: HTTP 401 with expired message marks session as expired and preserves user message', async () => {
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('/api/session/init')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            sessionToken: 'valid_token_now',
            sessionId: '11111111-1111-4111-8111-111111111111',
            conversationId: '22222222-2222-4222-8222-222222222222',
            agency: samplePublicAgency,
          },
        }),
        { status: 200 }
      );
    }

    // /api/chat returns HTTP 401 session expired
    return new Response(
      JSON.stringify({
        success: false,
        error: {
          code: 'UNAUTHORIZED',
          message: 'Invalid session token: expired',
        },
      }),
      { status: 401, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const controller = new ChatSessionController({
    embedToken: 'valid_embed_token_12345',
    customFetch: mockFetch,
  });

  await controller.initSession();
  const result = await controller.sendMessage('Are you still there?');

  assert.equal(result, false);
  const state = controller.getState();
  assert.equal(state.status, 'expired');
  assert.equal(state.canRetry, true);
  assert.equal(controller.hasSessionToken(), false, 'Expired token must be wiped');

  // User message must NOT be lost!
  assert.equal(state.messages.length, 1);
  assert.equal(state.messages[0].content, 'Are you still there?');
  assert.equal(state.messages[0].status, 'error');
  assert.equal(state.messages[0].errorMessage, 'Invalid session token: expired');
});

// ============================================================================
// 6. IDEMPOTENCY: FRESH KEY PER TURN, PRESERVED KEY ON RETRY
// ============================================================================

test('Idempotency: generates fresh key per turn and strictly preserves key on retry', async () => {
  const capturedKeys: string[] = [];
  let shouldFail = true;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('/api/session/init')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            sessionToken: 'active_token',
            sessionId: '11111111-1111-4111-8111-111111111111',
            conversationId: '22222222-2222-4222-8222-222222222222',
            agency: samplePublicAgency,
          },
        }),
        { status: 200 }
      );
    }

    const headers = new Headers(init?.headers);
    const key = headers.get('idempotency-key') || '';
    capturedKeys.push(key);

    if (shouldFail) {
      return new Response(
        JSON.stringify({
          success: false,
          error: { code: 'INTERNAL_ERROR', message: 'Temporary glitch' },
        }),
        { status: 500 }
      );
    }

    return new Response(
      JSON.stringify({
        success: true,
        data: {
          sessionId: '11111111-1111-4111-8111-111111111111',
          message: 'Retry succeeded!',
          structuredResponse: { version: 'chat_response@1', blocks: [] },
        },
      }),
      { status: 200 }
    );
  };

  const controller = new ChatSessionController({
    embedToken: 'valid_embed_token_12345',
    customFetch: mockFetch,
  });

  await controller.initSession();

  // Attempt 1 fails
  shouldFail = true;
  const res1 = await controller.sendMessage('Book appointment for tomorrow');
  assert.equal(res1, false);
  assert.equal(capturedKeys.length, 1);
  const keyAttempt1 = capturedKeys[0];
  assert.equal(controller.getState().canRetry, true);

  // Attempt 2 (retry): MUST reuse the exact same idempotency key
  shouldFail = false;
  const res2 = await controller.retryLastMessage();
  assert.equal(res2, true);
  assert.equal(capturedKeys.length, 2);
  const keyAttempt2 = capturedKeys[1];

  assert.equal(keyAttempt1, keyAttempt2, 'Retry MUST preserve the exact same idempotency key!');

  // Turn 2 (new turn): MUST generate a FRESH new idempotency key
  const res3 = await controller.sendMessage('Second turn message');
  assert.equal(res3, true);
  assert.equal(capturedKeys.length, 3);
  const keyTurn2 = capturedKeys[2];

  assert.notEqual(keyAttempt1, keyTurn2, 'New turn MUST generate a fresh idempotency key!');
});

test('Idempotency: generates an RFC 4122 UUIDv4 key for a new turn', async () => {
  let capturedKey = '';
  const mockFetch: typeof fetch = async (input, init) => {
    if (String(input).includes('/api/session/init')) {
      return new Response(JSON.stringify({ success: true, data: {
        sessionToken: 'active_token', sessionId: '11111111-1111-4111-8111-111111111111',
        conversationId: '22222222-2222-4222-8222-222222222222', agency: samplePublicAgency,
      } }), { status: 200 });
    }
    capturedKey = new Headers(init?.headers).get('idempotency-key') ?? '';
    return new Response(JSON.stringify({ success: true, data: { sessionId: '11111111-1111-4111-8111-111111111111', message: 'OK', structuredResponse: { version: 'chat_response@1', blocks: [] } } }), { status: 200 });
  };
  const controller = new ChatSessionController({ embedToken: 'valid_embed_token_12345', customFetch: mockFetch });
  await controller.initSession();
  await controller.sendMessage('UUID check');
  assert.match(capturedKey, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
});

test('Expiry: refuses to replay an old turn under a newly initialized conversation', async () => {
  let initCount = 0;
  const chatKeys: string[] = [];
  const mockFetch: typeof fetch = async (input, init) => {
    if (String(input).includes('/api/session/init')) {
      initCount++;
      return new Response(JSON.stringify({ success: true, data: {
        sessionToken: `session_token_${initCount}`, sessionId: '11111111-1111-4111-8111-111111111111',
        conversationId: '22222222-2222-4222-8222-222222222222', agency: samplePublicAgency,
      } }), { status: 200 });
    }
    chatKeys.push(new Headers(init?.headers).get('idempotency-key') ?? '');
    if (chatKeys.length === 1) {
      return new Response(JSON.stringify({ success: false, error: { code: 'UNAUTHORIZED', message: 'Session token has expired' } }), { status: 401 });
    }
    return new Response(JSON.stringify({ success: true, data: { sessionId: '11111111-1111-4111-8111-111111111111', message: 'Recovered', structuredResponse: { version: 'chat_response@1', blocks: [] } } }), { status: 200 });
  };
  const controller = new ChatSessionController({ embedToken: 'valid_embed_token_12345', customFetch: mockFetch });
  await controller.initSession();
  assert.equal(await controller.sendMessage('Retry after renewal'), false);
  assert.equal(controller.getState().status, 'expired');
  assert.equal(await controller.retryLastMessage(), false);
  assert.equal(initCount, 1);
  assert.equal(chatKeys.length, 1);
  assert.equal(controller.getState().messages[0]?.content, 'Retry after renewal');
});

test('Chat: malformed success responses preserve the user message as retryable', async () => {
  const mockFetch: typeof fetch = async (input) => {
    if (String(input).includes('/api/session/init')) {
      return new Response(JSON.stringify({ success: true, data: {
        sessionToken: 'active_token', sessionId: '11111111-1111-4111-8111-111111111111',
        conversationId: '22222222-2222-4222-8222-222222222222', agency: samplePublicAgency,
      } }), { status: 200 });
    }
    return new Response(JSON.stringify({ success: true, data: { sessionId: 's', message: 42 } }), { status: 200 });
  };
  const controller = new ChatSessionController({ embedToken: 'valid_embed_token_12345', customFetch: mockFetch });
  await controller.initSession();
  assert.equal(await controller.sendMessage('Keep this message'), false);
  assert.equal(controller.getState().status, 'error');
  assert.equal(controller.getState().messages[0]?.content, 'Keep this message');
  assert.equal(controller.getState().messages[0]?.status, 'error');
  assert.equal(controller.getState().canRetry, true);
});

// ============================================================================
// 7. CONCURRENCY: OVERLAPPING IN_FLIGHT REQUESTS ARE BLOCKED
// ============================================================================

test('Concurrency: blocks simultaneous message submissions when request is in_flight', async () => {
  let finishPendingFetch: (() => void) | null = null;

  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('/api/session/init')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            sessionToken: 'active_token',
            sessionId: '11111111-1111-4111-8111-111111111111',
            conversationId: '22222222-2222-4222-8222-222222222222',
            agency: samplePublicAgency,
          },
        }),
        { status: 200 }
      );
    }

    // Delay response until signaled
    await new Promise<void>((resolve) => {
      finishPendingFetch = resolve;
    });

    return new Response(
      JSON.stringify({
        success: true,
        data: {
          sessionId: '11111111-1111-4111-8111-111111111111',
          message: 'Done',
          structuredResponse: { version: 'chat_response@1', blocks: [] },
        },
      }),
      { status: 200 }
    );
  };

  const controller = new ChatSessionController({
    embedToken: 'valid_embed_token_12345',
    customFetch: mockFetch,
  });

  await controller.initSession();

  // Start turn 1 (stays in flight)
  const turn1Promise = controller.sendMessage('Long running turn');
  assert.equal(controller.getState().status, 'in_flight');

  // Attempt turn 2 concurrently while turn 1 is in_flight
  const turn2Result = await controller.sendMessage('Concurrent spam message');
  assert.equal(turn2Result, false, 'Concurrent send must be rejected immediately');

  // Release turn 1
  finishPendingFetch!();
  const turn1Result = await turn1Promise;
  assert.equal(turn1Result, true);
  assert.equal(controller.getState().status, 'ready');

  // Only 2 messages in list (user turn 1, assistant turn 1)
  assert.equal(controller.getState().messages.length, 2);
});

// ============================================================================
// 8. NETWORK ERROR / OFFLINE RECOVERY
// ============================================================================

test('Network: network dropouts preserve user message and enable retry upon recovery', async () => {
  let isOffline = true;

  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('/api/session/init')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            sessionToken: 'active_token',
            sessionId: '11111111-1111-4111-8111-111111111111',
            conversationId: '22222222-2222-4222-8222-222222222222',
            agency: samplePublicAgency,
          },
        }),
        { status: 200 }
      );
    }

    if (isOffline) {
      throw new TypeError('Failed to fetch (offline)');
    }

    return new Response(
      JSON.stringify({
        success: true,
        data: {
          sessionId: '11111111-1111-4111-8111-111111111111',
          message: 'Welcome back online!',
          structuredResponse: { version: 'chat_response@1', blocks: [] },
        },
      }),
      { status: 200 }
    );
  };

  const controller = new ChatSessionController({
    embedToken: 'valid_embed_token_12345',
    customFetch: mockFetch,
  });

  await controller.initSession();

  // Send message while offline
  isOffline = true;
  const offlineResult = await controller.sendMessage('Hello from disconnected tunnel');
  assert.equal(offlineResult, false);

  const state = controller.getState();
  assert.equal(state.status, 'error');
  assert.equal(state.canRetry, true);
  assert.equal(state.messages.length, 1);
  assert.equal(state.messages[0].status, 'error');
  assert.ok(state.messages[0].errorMessage?.includes('Failed to fetch'));

  // Come back online and retry
  isOffline = false;
  const recoveryResult = await controller.retryLastMessage();
  assert.equal(recoveryResult, true);

  const recoveredState = controller.getState();
  assert.equal(recoveredState.status, 'ready');
  assert.equal(recoveredState.messages.length, 2);
  assert.equal(recoveredState.messages[0].status, 'sent');
  assert.equal(recoveredState.messages[1].content, 'Welcome back online!');
});

// ============================================================================
// 9. CLIENT HISTORY & IDENTIFIER NON-TRUST
// ============================================================================

test('Security: request body sends only embedToken and message (no history or sessionId)', async () => {
  const capturedBody: { value: Record<string, unknown> | null } = { value: null };

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('/api/session/init')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            sessionToken: 'active_token',
            sessionId: '11111111-1111-4111-8111-111111111111',
            conversationId: '22222222-2222-4222-8222-222222222222',
            agency: samplePublicAgency,
          },
        }),
        { status: 200 }
      );
    }

    capturedBody.value = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        success: true,
        data: {
          sessionId: '11111111-1111-4111-8111-111111111111',
          message: 'OK',
          structuredResponse: { version: 'chat_response@1', blocks: [] },
        },
      }),
      { status: 200 }
    );
  };

  const controller = new ChatSessionController({
    embedToken: 'agency_embed_token_777',
    customFetch: mockFetch,
  });

  await controller.initSession();
  await controller.sendMessage('Test message');

  assert.ok(capturedBody.value);
  const keys = Object.keys(capturedBody.value).sort();
  assert.deepEqual(keys, ['embedToken', 'message'], 'Request body must strictly contain only embedToken and message');
});

// ============================================================================
// 10. RESET SESSION
// ============================================================================

test('Reset: wipes in-memory token, messages, and state back to uninitialized', async () => {
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('/api/session/init')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            sessionToken: 'active_token',
            sessionId: '11111111-1111-4111-8111-111111111111',
            conversationId: '22222222-2222-4222-8222-222222222222',
            agency: samplePublicAgency,
          },
        }),
        { status: 200 }
      );
    }

    return new Response(
      JSON.stringify({
        success: true,
        data: {
          sessionId: '11111111-1111-4111-8111-111111111111',
          message: 'OK',
          structuredResponse: { version: 'chat_response@1', blocks: [] },
        },
      }),
      { status: 200 }
    );
  };

  const controller = new ChatSessionController({
    embedToken: 'agency_embed_token_777',
    customFetch: mockFetch,
  });

  await controller.initSession();
  await controller.sendMessage('Hello');

  assert.equal(controller.getState().messages.length, 2);
  assert.equal(controller.hasSessionToken(), true);

  controller.resetSession();

  const resetState = controller.getState();
  assert.equal(resetState.status, 'uninitialized');
  assert.equal(resetState.messages.length, 0);
  assert.equal(resetState.agency, null);
  assert.equal(resetState.sessionId, null);
  assert.equal(resetState.conversationId, null);
  assert.equal(controller.hasSessionToken(), false);
});

// Run all tests
runAll();
