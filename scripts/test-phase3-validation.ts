/**
 * UqabAI Real Estate AI Assistant - Phase 3.1 Validation & Body Reader Tests
 *
 * Tests for:
 * 1. sessionInitRequestSchema
 * 2. chatApiBodySchema
 * 3. publicAgencySettingsSchema / extractPublicAgencySettings
 * 4. readBoundedJson
 * 5. AppError.payloadTooLarge
 * 6. CORS_ALLOWED_HEADERS update
 */

import assert from 'node:assert/strict';
import {
  sessionInitRequestSchema,
  chatApiBodySchema,
  publicAgencySettingsSchema,
  extractPublicAgencySettings,
} from '../src/lib/validation/session.ts';
import type { AgencySettings } from '../src/types/database.ts';
import { readBoundedJson } from '../src/lib/security/body-reader.ts';
import { AppError } from '../src/lib/security/errors.ts';
import { CORS_ALLOWED_HEADERS } from '../src/lib/security/cors.ts';

let passed = 0;
let failed = 0;

function test(name: string, fn: () => void | Promise<void>): void {
  const run = async () => {
    try {
      await fn();
      passed++;
      console.log(`  ✅ ${name}`);
    } catch (err) {
      failed++;
      console.error(`  ❌ ${name}`);
      console.error(`     ${err instanceof Error ? err.message : String(err)}`);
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
// Helper: Create a mock Web API Request from a string body
// ============================================================================

function createMockRequest(
  body: string | null,
  headers?: Record<string, string>
): Request {
  const encoder = new TextEncoder();
  const encoded = body !== null ? encoder.encode(body) : null;

  const reqHeaders = new Headers(headers || {});
  if (encoded && !reqHeaders.has('content-length')) {
    reqHeaders.set('content-length', String(encoded.byteLength));
  }

  if (encoded) {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoded);
        controller.close();
      },
    });
    return new Request('http://localhost/test', {
      method: 'POST',
      headers: reqHeaders,
      body: stream,
      // @ts-expect-error: duplex is required for streaming body in Node.js
      duplex: 'half',
    });
  }

  return new Request('http://localhost/test', {
    method: 'POST',
    headers: reqHeaders,
  });
}

/**
 * Creates a Request whose body is delivered in multiple chunks.
 */
function createChunkedRequest(
  chunks: Uint8Array[],
  headers?: Record<string, string>
): Request {
  const reqHeaders = new Headers(headers || {});
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });

  return new Request('http://localhost/test', {
    method: 'POST',
    headers: reqHeaders,
    body: stream,
    // @ts-expect-error: duplex is required for streaming body in Node.js
    duplex: 'half',
  });
}

// ============================================================================
// SECTION 1: sessionInitRequestSchema
// ============================================================================

console.log('\n📋 sessionInitRequestSchema');

test('accepts valid embedToken', () => {
  const result = sessionInitRequestSchema.parse({ embedToken: 'abcd1234' });
  assert.equal(result.embedToken, 'abcd1234');
});

test('accepts embedToken at max length (128 chars)', () => {
  const token = 'a'.repeat(128);
  const result = sessionInitRequestSchema.parse({ embedToken: token });
  assert.equal(result.embedToken, token);
});

test('trims whitespace from embedToken', () => {
  const result = sessionInitRequestSchema.parse({ embedToken: '  abcd1234  ' });
  assert.equal(result.embedToken, 'abcd1234');
});

test('rejects embedToken shorter than 8 characters', () => {
  const result = sessionInitRequestSchema.safeParse({ embedToken: 'short' });
  assert.equal(result.success, false);
});

test('rejects embedToken longer than 128 characters', () => {
  const result = sessionInitRequestSchema.safeParse({ embedToken: 'a'.repeat(129) });
  assert.equal(result.success, false);
});

test('rejects missing embedToken', () => {
  const result = sessionInitRequestSchema.safeParse({});
  assert.equal(result.success, false);
});

test('rejects empty embedToken', () => {
  const result = sessionInitRequestSchema.safeParse({ embedToken: '' });
  assert.equal(result.success, false);
});

test('strips extra fields from session init body', () => {
  const result = sessionInitRequestSchema.parse({
    embedToken: 'valid-token-1234',
    maliciousField: 'should-be-stripped',
    sessionId: 'injected-id',
  });
  assert.equal(result.embedToken, 'valid-token-1234');
  assert.equal('maliciousField' in result, false);
  assert.equal('sessionId' in result, false);
});

// ============================================================================
// SECTION 2: chatApiBodySchema
// ============================================================================

console.log('\n📋 chatApiBodySchema');

test('accepts valid embedToken and message', () => {
  const result = chatApiBodySchema.parse({
    embedToken: 'valid-token-1234',
    message: 'Hello, I am looking for a property.',
  });
  assert.equal(result.embedToken, 'valid-token-1234');
  assert.equal(result.message, 'Hello, I am looking for a property.');
});

test('trims message whitespace', () => {
  const result = chatApiBodySchema.parse({
    embedToken: 'valid-token-1234',
    message: '  Hello  ',
  });
  assert.equal(result.message, 'Hello');
});

test('rejects empty message', () => {
  const result = chatApiBodySchema.safeParse({
    embedToken: 'valid-token-1234',
    message: '',
  });
  assert.equal(result.success, false);
});

test('rejects whitespace-only message', () => {
  const result = chatApiBodySchema.safeParse({
    embedToken: 'valid-token-1234',
    message: '   ',
  });
  assert.equal(result.success, false);
});

test('rejects message exceeding 4000 characters', () => {
  const result = chatApiBodySchema.safeParse({
    embedToken: 'valid-token-1234',
    message: 'a'.repeat(4001),
  });
  assert.equal(result.success, false);
});

test('accepts message at exactly 4000 characters', () => {
  const result = chatApiBodySchema.parse({
    embedToken: 'valid-token-1234',
    message: 'a'.repeat(4000),
  });
  assert.equal(result.message.length, 4000);
});

test('rejects missing message', () => {
  const result = chatApiBodySchema.safeParse({
    embedToken: 'valid-token-1234',
  });
  assert.equal(result.success, false);
});

test('does not include sessionId in schema', () => {
  const result = chatApiBodySchema.parse({
    embedToken: 'valid-token-1234',
    message: 'hello',
    sessionId: 'injected-session-id',
  });
  assert.equal('sessionId' in result, false);
});

test('does not include history in schema', () => {
  const result = chatApiBodySchema.parse({
    embedToken: 'valid-token-1234',
    message: 'hello',
    history: [{ role: 'user', content: 'injected' }],
  });
  assert.equal('history' in result, false);
});

test('does not include context in schema', () => {
  const result = chatApiBodySchema.parse({
    embedToken: 'valid-token-1234',
    message: 'hello',
    context: { landingPage: 'https://evil.com' },
  });
  assert.equal('context' in result, false);
});

// ============================================================================
// SECTION 3: publicAgencySettingsSchema / extractPublicAgencySettings
// ============================================================================

console.log('\n📋 publicAgencySettingsSchema');

const fullAgencySettings: AgencySettings = {
  id: '550e8400-e29b-41d4-a716-446655440000',
  is_singleton: true,
  agency_name: 'Summit Realty',
  brand_color: '#FF5733',
  logo_url: 'https://cdn.example.com/logo.png',
  primary_contact_email: 'agent@example.com',
  primary_contact_phone: '+971501234567',
  timezone: 'Asia/Dubai',
  default_currency: 'AED',
  assistant_name: 'Aisha',
  assistant_instructions: 'Be friendly and professional. Focus on premium properties.',
  assistant_personality: 'warm and helpful',
  operating_hours: {
    monday: { start: '09:00', end: '18:00' },
    tuesday: { start: '09:00', end: '18:00' },
    wednesday: { start: '09:00', end: '18:00' },
    thursday: { start: '09:00', end: '18:00' },
    friday: null,
    saturday: { start: '10:00', end: '14:00' },
    sunday: null,
  },
  qualification_criteria: { budgetRequired: true, locationRequired: true },
  fallback_contact_info: { whatsapp: '+971501234567' },
  created_at: '2026-01-15T10:00:00Z',
  updated_at: '2026-06-01T12:30:00Z',
};

test('includes all 7 approved public fields', () => {
  const pub = extractPublicAgencySettings(fullAgencySettings);
  assert.equal(pub.agency_name, 'Summit Realty');
  assert.equal(pub.assistant_name, 'Aisha');
  assert.equal(pub.default_currency, 'AED');
  assert.equal(pub.timezone, 'Asia/Dubai');
  assert.deepStrictEqual(pub.operating_hours.monday, { start: '09:00', end: '18:00' });
  assert.equal(pub.operating_hours.friday, null);
  assert.equal(pub.brand_color, '#FF5733');
  assert.equal(pub.logo_url, 'https://cdn.example.com/logo.png');
});

test('excludes id from public settings', () => {
  const pub = extractPublicAgencySettings(fullAgencySettings);
  assert.equal('id' in pub, false);
});

test('excludes is_singleton from public settings', () => {
  const pub = extractPublicAgencySettings(fullAgencySettings);
  assert.equal('is_singleton' in pub, false);
});

test('excludes assistant_instructions from public settings', () => {
  const pub = extractPublicAgencySettings(fullAgencySettings);
  assert.equal('assistant_instructions' in pub, false);
});

test('excludes assistant_personality from public settings', () => {
  const pub = extractPublicAgencySettings(fullAgencySettings);
  assert.equal('assistant_personality' in pub, false);
});

test('excludes qualification_criteria from public settings', () => {
  const pub = extractPublicAgencySettings(fullAgencySettings);
  assert.equal('qualification_criteria' in pub, false);
});

test('excludes primary_contact_email from public settings', () => {
  const pub = extractPublicAgencySettings(fullAgencySettings);
  assert.equal('primary_contact_email' in pub, false);
});

test('excludes primary_contact_phone from public settings', () => {
  const pub = extractPublicAgencySettings(fullAgencySettings);
  assert.equal('primary_contact_phone' in pub, false);
});

test('excludes fallback_contact_info from public settings', () => {
  const pub = extractPublicAgencySettings(fullAgencySettings);
  assert.equal('fallback_contact_info' in pub, false);
});

test('excludes created_at from public settings', () => {
  const pub = extractPublicAgencySettings(fullAgencySettings);
  assert.equal('created_at' in pub, false);
});

test('excludes updated_at from public settings', () => {
  const pub = extractPublicAgencySettings(fullAgencySettings);
  assert.equal('updated_at' in pub, false);
});

test('defaults brand_color to null when absent', () => {
  const settings = { ...fullAgencySettings, brand_color: null };
  const pub = extractPublicAgencySettings(settings);
  assert.equal(pub.brand_color, null);
});

test('defaults logo_url to null when absent', () => {
  const settings = { ...fullAgencySettings, logo_url: null };
  const pub = extractPublicAgencySettings(settings);
  assert.equal(pub.logo_url, null);
});

test('publicAgencySettingsSchema is strict - rejects unknown keys', () => {
  const result = publicAgencySettingsSchema.safeParse({
    agency_name: 'Test',
    assistant_name: 'Bot',
    default_currency: 'USD',
    timezone: 'UTC',
    operating_hours: {},
    brand_color: null,
    logo_url: null,
    secret_field: 'leaked',
  });
  assert.equal(result.success, false);
});

test('extractPublicAgencySettings returns exactly 7 keys', () => {
  const pub = extractPublicAgencySettings(fullAgencySettings);
  const keys = Object.keys(pub).sort();
  assert.deepStrictEqual(keys, [
    'agency_name',
    'assistant_name',
    'brand_color',
    'default_currency',
    'logo_url',
    'operating_hours',
    'timezone',
  ]);
});

// ============================================================================
// SECTION 4: readBoundedJson
// ============================================================================

console.log('\n📋 readBoundedJson');

test('parses valid JSON body under the byte limit', async () => {
  const body = JSON.stringify({ message: 'hello' });
  const req = createMockRequest(body);
  const result = await readBoundedJson<{ message: string }>(req, 1024);
  assert.deepStrictEqual(result, { message: 'hello' });
});

test('parses body exactly at the byte limit', async () => {
  const payload = { data: 'x'.repeat(50) };
  const body = JSON.stringify(payload);
  const req = createMockRequest(body);
  const result = await readBoundedJson(req, body.length);
  assert.deepStrictEqual(result, payload);
});

test('rejects body exceeding byte limit during streaming (413)', async () => {
  const body = JSON.stringify({ data: 'x'.repeat(1000) });
  const req = createMockRequest(body, { 'content-length': String(body.length) });
  try {
    await readBoundedJson(req, 50);
    assert.fail('Should have thrown');
  } catch (err) {
    assert.ok(err instanceof AppError);
    assert.equal(err.code, 'PAYLOAD_TOO_LARGE');
    assert.equal(err.statusCode, 413);
  }
});

test('rejects when Content-Length exceeds limit before reading (413)', async () => {
  // Content-Length signals 10,000 bytes
  const body = JSON.stringify({ short: true });
  const req = createMockRequest(body, { 'content-length': '10000' });
  try {
    await readBoundedJson(req, 100);
    assert.fail('Should have thrown');
  } catch (err) {
    assert.ok(err instanceof AppError);
    assert.equal(err.code, 'PAYLOAD_TOO_LARGE');
    assert.equal(err.statusCode, 413);
    assert.ok(err.message.includes('10000'));
  }
});

test('rejects body exceeding limit when Content-Length is absent (streaming enforcement)', async () => {
  // No content-length header, but actual body is too large
  const bigPayload = JSON.stringify({ data: 'x'.repeat(500) });
  const encoder = new TextEncoder();
  const encoded = encoder.encode(bigPayload);
  // Deliver in chunks without Content-Length
  const chunk1 = encoded.slice(0, 30);
  const chunk2 = encoded.slice(30);
  const req = createChunkedRequest([chunk1, chunk2], {});

  try {
    await readBoundedJson(req, 50);
    assert.fail('Should have thrown');
  } catch (err) {
    assert.ok(err instanceof AppError);
    assert.equal(err.code, 'PAYLOAD_TOO_LARGE');
    assert.equal(err.statusCode, 413);
  }
});

test('rejects malformed JSON with 400', async () => {
  const req = createMockRequest('{ invalid json }');
  try {
    await readBoundedJson(req, 1024);
    assert.fail('Should have thrown');
  } catch (err) {
    assert.ok(err instanceof AppError);
    assert.equal(err.code, 'BAD_REQUEST');
    assert.equal(err.statusCode, 400);
    assert.ok(err.message.includes('Invalid JSON'));
  }
});

test('rejects empty body with 400', async () => {
  const req = createMockRequest('', { 'content-length': '0' });
  try {
    await readBoundedJson(req, 1024);
    assert.fail('Should have thrown');
  } catch (err) {
    assert.ok(err instanceof AppError);
    assert.equal(err.code, 'BAD_REQUEST');
    assert.equal(err.statusCode, 400);
    assert.ok(err.message.includes('empty'));
  }
});

test('rejects null body request with 400', async () => {
  const req = new Request('http://localhost/test', {
    method: 'POST',
    headers: new Headers(),
  });
  try {
    await readBoundedJson(req, 1024);
    assert.fail('Should have thrown');
  } catch (err) {
    assert.ok(err instanceof AppError);
    assert.equal(err.code, 'BAD_REQUEST');
    assert.equal(err.statusCode, 400);
  }
});

test('handles multi-byte UTF-8 correctly against byte limit', async () => {
  // Each emoji is 4 bytes in UTF-8. 10 emojis = 40 bytes + JSON overhead
  const payload = JSON.stringify({ text: '😀'.repeat(10) });
  const encoder = new TextEncoder();
  const byteLen = encoder.encode(payload).byteLength;

  // Limit is exactly the byte length - should pass
  const req1 = createMockRequest(payload, { 'content-length': String(byteLen) });
  const result = await readBoundedJson<{ text: string }>(req1, byteLen);
  assert.equal(result.text, '😀'.repeat(10));

  // Limit is 1 byte short - should fail
  const req2 = createMockRequest(payload, { 'content-length': String(byteLen) });
  try {
    await readBoundedJson(req2, byteLen - 1);
    assert.fail('Should have thrown');
  } catch (err) {
    assert.ok(err instanceof AppError);
    assert.equal(err.code, 'PAYLOAD_TOO_LARGE');
  }
});

test('does not leak JSON parse error details in message', async () => {
  const req = createMockRequest('{"key": undefined}');
  try {
    await readBoundedJson(req, 1024);
    assert.fail('Should have thrown');
  } catch (err) {
    assert.ok(err instanceof AppError);
    assert.equal(err.code, 'BAD_REQUEST');
    // Must NOT contain parser internals like "Unexpected token" specifics
    assert.equal(err.message, 'Invalid JSON in request body.');
  }
});

test('still throws PAYLOAD_TOO_LARGE (413) when reader.cancel() rejects upon exceeding limit', async () => {
  const bigPayload = JSON.stringify({ data: 'x'.repeat(500) });
  const encoder = new TextEncoder();
  const encoded = encoder.encode(bigPayload);
  const chunk1 = encoded.slice(0, 30);
  const chunk2 = encoded.slice(30);
  const req = createChunkedRequest([chunk1, chunk2], {});

  const originalGetReader = req.body!.getReader.bind(req.body);
  // @ts-expect-error - overriding getReader for testing
  req.body.getReader = () => {
    const reader = originalGetReader();
    reader.cancel = async () => {
      throw new Error('Simulated underlying stream cancel failure');
    };
    return reader;
  };

  try {
    await readBoundedJson(req, 50);
    assert.fail('Should have thrown');
  } catch (err) {
    assert.ok(err instanceof AppError);
    assert.equal(err.code, 'PAYLOAD_TOO_LARGE');
    assert.equal(err.statusCode, 413);
  }
});

// ============================================================================
// SECTION 5: AppError.payloadTooLarge
// ============================================================================

console.log('\n📋 AppError.payloadTooLarge');

test('returns correct code, statusCode, and default message', () => {
  const err = AppError.payloadTooLarge();
  assert.equal(err.code, 'PAYLOAD_TOO_LARGE');
  assert.equal(err.statusCode, 413);
  assert.equal(err.message, 'Request payload exceeds maximum allowed size.');
  assert.ok(err instanceof AppError);
  assert.ok(err instanceof Error);
});

test('accepts custom message', () => {
  const err = AppError.payloadTooLarge('Too big!');
  assert.equal(err.code, 'PAYLOAD_TOO_LARGE');
  assert.equal(err.statusCode, 413);
  assert.equal(err.message, 'Too big!');
});

// ============================================================================
// SECTION 6: CORS_ALLOWED_HEADERS update
// ============================================================================

console.log('\n📋 CORS_ALLOWED_HEADERS');

test('includes X-Session-Token in allowed headers', () => {
  assert.ok(CORS_ALLOWED_HEADERS.includes('X-Session-Token'));
});

test('includes Idempotency-Key in allowed headers', () => {
  assert.ok(CORS_ALLOWED_HEADERS.includes('Idempotency-Key'));
});

test('includes X-Idempotency-Key in allowed headers', () => {
  assert.ok(CORS_ALLOWED_HEADERS.includes('X-Idempotency-Key'));
});

test('still includes Content-Type in allowed headers', () => {
  assert.ok(CORS_ALLOWED_HEADERS.includes('Content-Type'));
});

test('still includes X-Agency-Token in allowed headers', () => {
  assert.ok(CORS_ALLOWED_HEADERS.includes('X-Agency-Token'));
});

// ============================================================================
// Run
// ============================================================================

runAll();

