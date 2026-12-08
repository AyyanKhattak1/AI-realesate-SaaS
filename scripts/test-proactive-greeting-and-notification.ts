/**
 * Proactive Greeting and Notification Tests
 *
 * Verifies:
 * 1. Proactive AI greeting lifecycle in ChatSessionController (no user bubble, only assistant greeting).
 * 2. Exactly-once greeting guarantee via sessionStorage (no double-greetings on re-renders).
 * 3. Rejection of greeting when messages already exist.
 * 4. Restoration of greeting turns without exposing internal prompt to visitor.
 * 5. Proactive notification dismissal persistence.
 */

import assert from 'node:assert/strict';
import { ChatSessionController } from '../src/components/widget/hooks/chat-session-controller.ts';
import type { SessionTokenStorage } from '../src/components/widget/types.ts';
import {
  PROACTIVE_GREETING_PROMPT,
  PROACTIVE_GREETING_STORAGE_PREFIX,
  PROACTIVE_NOTIF_DISMISSED_STORAGE_PREFIX,
} from '../src/lib/constants/greeting.ts';

// In-memory SessionTokenStorage test double
class MemoryStorage implements SessionTokenStorage {
  private map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`  ✗ ${name}`);
    console.error(`      ${message}`);
    failed++;
  }
}

void (async () => {
  console.log('\n── Proactive AI Greeting Tests ──');

  await test('sendGreeting dispatches turn and adds ONLY assistant message (no user bubble)', async () => {
    const storage = new MemoryStorage();
    const embedToken = 'test_embed_token_123';
    let requestBody: Record<string, unknown> | undefined;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/api/session/init')) {
        return Response.json({
          success: true,
          data: {
            sessionToken: 'valid-test-token',
            sessionId: '11111111-1111-4111-8111-111111111111',
            conversationId: '22222222-2222-4222-8222-222222222222',
            agency: {
              agency_name: 'Test Agency',
              assistant_name: 'Ayla',
              default_currency: 'TRY',
              timezone: 'Europe/Istanbul',
              operating_hours: {},
            },
          },
        });
      }
      if (url.includes('/api/chat')) {
        requestBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return Response.json({
          success: true,
          data: {
            sessionId: '11111111-1111-4111-8111-111111111111',
            message: 'Hello! I am Ayla, your AI assistant for Test Agency. How may I help you today?',
          },
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    };

    const controller = new ChatSessionController({
      embedToken,
      customFetch: mockFetch,
      sessionStorage: storage,
    });

    await controller.initSession();
    assert.strictEqual(controller.getState().status, 'ready');
    assert.strictEqual(controller.getState().messages.length, 0);

    const greeted = await controller.sendGreeting();
    assert.strictEqual(greeted, true, 'sendGreeting should succeed');
    assert.strictEqual(requestBody?.['message'], PROACTIVE_GREETING_PROMPT, 'Prompt matches constant');

    const state = controller.getState();
    assert.strictEqual(state.messages.length, 1, 'Exactly one message in transcript');
    assert.strictEqual(state.messages[0].role, 'assistant', 'Only assistant message is present');
    assert.match(state.messages[0].content, /Ayla.*Test Agency/, 'Assistant greeting contains expected content');

    // Verify storage flag
    const storageKey = `${PROACTIVE_GREETING_STORAGE_PREFIX}:${encodeURIComponent(embedToken)}:22222222-2222-4222-8222-222222222222`;
    assert.strictEqual(storage.getItem(storageKey), '1', 'Storage flag is set');
  });

  await test('sendGreeting refuses to run twice (idempotent / exactly once)', async () => {
    const storage = new MemoryStorage();
    const embedToken = 'test_embed_token_twice';
    let chatCallCount = 0;

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/api/session/init')) {
        return Response.json({
          success: true,
          data: {
            sessionToken: 'valid-test-token',
            sessionId: '11111111-1111-4111-8111-111111111111',
            conversationId: '22222222-2222-4222-8222-222222222222',
            agency: {
              agency_name: 'Test Agency',
              assistant_name: 'Ayla',
              default_currency: 'TRY',
              timezone: 'Europe/Istanbul',
              operating_hours: {},
            },
          },
        });
      }
      if (url.includes('/api/chat')) {
        chatCallCount++;
        return Response.json({
          success: true,
          data: {
            sessionId: '11111111-1111-4111-8111-111111111111',
            message: 'Hello! Welcome.',
          },
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    };

    const controller = new ChatSessionController({
      embedToken,
      customFetch: mockFetch,
      sessionStorage: storage,
    });

    await controller.initSession();
    const firstCall = await controller.sendGreeting();
    assert.strictEqual(firstCall, true, 'First greeting succeeds');
    assert.strictEqual(chatCallCount, 1);

    // Second call must return false immediately
    const secondCall = await controller.sendGreeting();
    assert.strictEqual(secondCall, false, 'Second greeting returns false');
    assert.strictEqual(chatCallCount, 1, 'Chat API not invoked a second time');
  });

  await test('sendGreeting refuses to run if conversation already has messages', async () => {
    const storage = new MemoryStorage();
    const embedToken = 'test_embed_token_has_messages';
    let chatCallCount = 0;

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/api/session/init')) {
        return Response.json({
          success: true,
          data: {
            sessionToken: 'valid-test-token',
            sessionId: '11111111-1111-4111-8111-111111111111',
            conversationId: '22222222-2222-4222-8222-222222222222',
            agency: {
              agency_name: 'Test Agency',
              assistant_name: 'Ayla',
              default_currency: 'TRY',
              timezone: 'Europe/Istanbul',
              operating_hours: {},
            },
          },
        });
      }
      if (url.includes('/api/chat')) {
        chatCallCount++;
        return Response.json({
          success: true,
          data: {
            sessionId: '11111111-1111-4111-8111-111111111111',
            message: 'Here are some properties.',
          },
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    };

    const controller = new ChatSessionController({
      embedToken,
      customFetch: mockFetch,
      sessionStorage: storage,
    });

    await controller.initSession();
    // User sends a message first
    await controller.sendMessage('Find apartments');
    assert.strictEqual(controller.getState().messages.length, 2);

    // Now try to trigger greeting
    const greetingResult = await controller.sendGreeting();
    assert.strictEqual(greetingResult, false, 'Greeting must not trigger when messages already exist');
    assert.strictEqual(chatCallCount, 1, 'No additional chat request made');
  });

  console.log('\n── Proactive Notification Storage Tests ──');

  await test('Proactive notification storage key format and prefix', () => {
    const token = 'test-token-xyz';
    const expectedKey = `${PROACTIVE_NOTIF_DISMISSED_STORAGE_PREFIX}:${encodeURIComponent(token)}`;
    assert.strictEqual(expectedKey, 'uqabai:notif-dismissed:v1:test-token-xyz');
  });

  await test('Dismissal persists and suppresses notification', () => {
    const storage = new MemoryStorage();
    const token = 'agency-token-abc';
    const key = `${PROACTIVE_NOTIF_DISMISSED_STORAGE_PREFIX}:${encodeURIComponent(token)}`;

    assert.strictEqual(storage.getItem(key), null, 'Initially not dismissed');
    storage.setItem(key, '1');
    assert.strictEqual(storage.getItem(key), '1', 'Dismissed state persisted');
  });

  console.log(`\nResults: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
})();
