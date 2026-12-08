/**
 * Automated tests for src/lib/security/credential-vault.ts
 *
 * Run with:
 *   node --no-warnings --experimental-strip-types \
 *        --experimental-loader ./scripts/server-only-test-loader.mjs \
 *        scripts/test-credential-vault.ts
 *
 * Uses only Node.js built-ins and synthetic test keys — no real secrets, no network.
 */

import assert from 'node:assert/strict';
import {
  encryptCredential,
  decryptCredential,
  resolveKeyForVersion,
  type VaultContext,
} from '../src/lib/security/credential-vault.ts';

// ---------------------------------------------------------------------------
// Synthetic test fixtures — clearly non-production values
// ---------------------------------------------------------------------------

/** 32 synthetic bytes as a hex: prefixed key. */
const SYNTHETIC_KEY =
  'hex:0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20';

/** A second distinct synthetic key — different every byte. */
const SYNTHETIC_KEY_2 =
  'hex:a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebfc0';

/** A synthetic key that decodes to only 16 bytes — too short for AES-256. */
const SHORT_KEY = 'hex:0102030405060708090a0b0c0d0e0f10'; // 16 bytes

const KEY_VERSION = 'v1';

const TEST_CONTEXT: VaultContext = {
  agencyId: 'test-agency-00000000-0000-0000-0000-000000000001',
  integrationType: 'n8n_webhook',
};

const TEST_PLAINTEXT = JSON.stringify({
  accessToken: 'synthetic-access-token-value',
  refreshToken: 'synthetic-refresh-token-value',
  expiresAt: 9999999999,
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let passed = 0;
let failed = 0;

function test(name: string, fn: () => void): void {
  try {
    fn();
    process.stdout.write(`  ✓  ${name}\n`);
    passed++;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stdout.write(`  ✗  ${name}\n     → ${msg}\n`);
    failed++;
  }
}

function encryptOrThrow(
  plaintext: string,
  context: VaultContext,
  rawKey: string | null | undefined,
  keyVersion: string
): string {
  const result = encryptCredential(plaintext, context, rawKey, keyVersion);
  if (!result.success) throw new Error(`encryptCredential failed: ${result.error}`);
  return result.data;
}

// ---------------------------------------------------------------------------
// Suite 1 — Successful round-trip
// ---------------------------------------------------------------------------

process.stdout.write('\n── Suite 1: Round-trip ───────────────────────────────────────────────\n');

test('encrypts and decrypts the same plaintext', () => {
  const envelope = encryptOrThrow(TEST_PLAINTEXT, TEST_CONTEXT, SYNTHETIC_KEY, KEY_VERSION);
  const result = decryptCredential(envelope, TEST_CONTEXT, SYNTHETIC_KEY);
  assert.ok(result.success, `decrypt failed: ${!result.success ? result.error : ''}`);
  assert.equal(result.data, TEST_PLAINTEXT);
});

test('decrypted data round-trips JSON structure', () => {
  const envelope = encryptOrThrow(TEST_PLAINTEXT, TEST_CONTEXT, SYNTHETIC_KEY, KEY_VERSION);
  const result = decryptCredential(envelope, TEST_CONTEXT, SYNTHETIC_KEY);
  assert.ok(result.success);
  const parsed = JSON.parse(result.data) as Record<string, unknown>;
  assert.equal(parsed['accessToken'], 'synthetic-access-token-value');
  assert.equal(parsed['expiresAt'], 9999999999);
});

test('encrypts the empty string', () => {
  const envelope = encryptOrThrow('', TEST_CONTEXT, SYNTHETIC_KEY, KEY_VERSION);
  const result = decryptCredential(envelope, TEST_CONTEXT, SYNTHETIC_KEY);
  assert.ok(result.success);
  assert.equal(result.data, '');
});

test('envelope is valid JSON with expected fields', () => {
  const envelope = encryptOrThrow(TEST_PLAINTEXT, TEST_CONTEXT, SYNTHETIC_KEY, KEY_VERSION);
  const parsed = JSON.parse(envelope) as Record<string, unknown>;
  assert.equal(parsed['v'], 1);
  assert.equal(typeof parsed['kid'], 'string');
  assert.equal(parsed['kid'], KEY_VERSION);
  assert.equal(typeof parsed['iv'], 'string');
  assert.equal(typeof parsed['tag'], 'string');
  assert.equal(typeof parsed['ciphertext'], 'string');
});

// ---------------------------------------------------------------------------
// Suite 2 — IV randomness: same plaintext → different ciphertext
// ---------------------------------------------------------------------------

process.stdout.write('\n── Suite 2: IV randomness ────────────────────────────────────────────\n');

test('two encryptions of the same plaintext produce different ciphertext', () => {
  const envelope1 = encryptOrThrow(TEST_PLAINTEXT, TEST_CONTEXT, SYNTHETIC_KEY, KEY_VERSION);
  const envelope2 = encryptOrThrow(TEST_PLAINTEXT, TEST_CONTEXT, SYNTHETIC_KEY, KEY_VERSION);
  assert.notEqual(envelope1, envelope2);
});

test('two encryptions produce different IVs', () => {
  const e1 = JSON.parse(encryptOrThrow(TEST_PLAINTEXT, TEST_CONTEXT, SYNTHETIC_KEY, KEY_VERSION));
  const e2 = JSON.parse(encryptOrThrow(TEST_PLAINTEXT, TEST_CONTEXT, SYNTHETIC_KEY, KEY_VERSION));
  assert.notEqual(e1.iv, e2.iv);
});

test('both independently produced envelopes decrypt correctly', () => {
  const envelope1 = encryptOrThrow(TEST_PLAINTEXT, TEST_CONTEXT, SYNTHETIC_KEY, KEY_VERSION);
  const envelope2 = encryptOrThrow(TEST_PLAINTEXT, TEST_CONTEXT, SYNTHETIC_KEY, KEY_VERSION);
  const r1 = decryptCredential(envelope1, TEST_CONTEXT, SYNTHETIC_KEY);
  const r2 = decryptCredential(envelope2, TEST_CONTEXT, SYNTHETIC_KEY);
  assert.ok(r1.success && r1.data === TEST_PLAINTEXT);
  assert.ok(r2.success && r2.data === TEST_PLAINTEXT);
});

// ---------------------------------------------------------------------------
// Suite 3 — Tampered ciphertext rejection
// ---------------------------------------------------------------------------

process.stdout.write('\n── Suite 3: Tampered ciphertext ──────────────────────────────────────\n');

test('bit-flipped ciphertext returns AUTHENTICATION_FAILED', () => {
  const envelope = encryptOrThrow(TEST_PLAINTEXT, TEST_CONTEXT, SYNTHETIC_KEY, KEY_VERSION);
  const parsed = JSON.parse(envelope);
  // Flip the first byte of the base64-decoded ciphertext
  const ctBuf = Buffer.from(parsed.ciphertext as string, 'base64');
  ctBuf[0] ^= 0xff;
  parsed.ciphertext = ctBuf.toString('base64');
  const tampered = JSON.stringify(parsed);

  const result = decryptCredential(tampered, TEST_CONTEXT, SYNTHETIC_KEY);
  assert.ok(!result.success);
  assert.equal(result.error, 'AUTHENTICATION_FAILED');
});

test('tampered GCM tag returns AUTHENTICATION_FAILED', () => {
  const envelope = encryptOrThrow(TEST_PLAINTEXT, TEST_CONTEXT, SYNTHETIC_KEY, KEY_VERSION);
  const parsed = JSON.parse(envelope);
  const tagBuf = Buffer.from(parsed.tag as string, 'base64');
  tagBuf[0] ^= 0x01;
  parsed.tag = tagBuf.toString('base64');
  const tampered = JSON.stringify(parsed);

  const result = decryptCredential(tampered, TEST_CONTEXT, SYNTHETIC_KEY);
  assert.ok(!result.success);
  assert.equal(result.error, 'AUTHENTICATION_FAILED');
});

test('tampered IV returns AUTHENTICATION_FAILED', () => {
  const envelope = encryptOrThrow(TEST_PLAINTEXT, TEST_CONTEXT, SYNTHETIC_KEY, KEY_VERSION);
  const parsed = JSON.parse(envelope);
  const ivBuf = Buffer.from(parsed.iv as string, 'base64');
  ivBuf[0] ^= 0x01;
  parsed.iv = ivBuf.toString('base64');
  const tampered = JSON.stringify(parsed);

  const result = decryptCredential(tampered, TEST_CONTEXT, SYNTHETIC_KEY);
  assert.ok(!result.success);
  assert.equal(result.error, 'AUTHENTICATION_FAILED');
});

// ---------------------------------------------------------------------------
// Suite 4 — Incorrect AAD (tenant isolation)
// ---------------------------------------------------------------------------

process.stdout.write('\n── Suite 4: AAD / tenant isolation ───────────────────────────────────\n');

test('wrong agencyId returns AUTHENTICATION_FAILED', () => {
  const envelope = encryptOrThrow(TEST_PLAINTEXT, TEST_CONTEXT, SYNTHETIC_KEY, KEY_VERSION);
  const wrongContext: VaultContext = {
    ...TEST_CONTEXT,
    agencyId: 'wrong-agency-00000000-0000-0000-0000-000000000099',
  };
  const result = decryptCredential(envelope, wrongContext, SYNTHETIC_KEY);
  assert.ok(!result.success);
  assert.equal(result.error, 'AUTHENTICATION_FAILED');
});

test('wrong integrationType returns AUTHENTICATION_FAILED', () => {
  const envelope = encryptOrThrow(TEST_PLAINTEXT, TEST_CONTEXT, SYNTHETIC_KEY, KEY_VERSION);
  const wrongContext: VaultContext = {
    ...TEST_CONTEXT,
    integrationType: 'hubspot',
  };
  const result = decryptCredential(envelope, wrongContext, SYNTHETIC_KEY);
  assert.ok(!result.success);
  assert.equal(result.error, 'AUTHENTICATION_FAILED');
});

test('swapped agency and integration type both fail', () => {
  const ctxA: VaultContext = { agencyId: 'agency-a', integrationType: 'hubspot' };
  const ctxB: VaultContext = { agencyId: 'agency-b', integrationType: 'salesforce' };
  const envelope = encryptOrThrow(TEST_PLAINTEXT, ctxA, SYNTHETIC_KEY, KEY_VERSION);
  // Correct context decrypts OK
  assert.ok(decryptCredential(envelope, ctxA, SYNTHETIC_KEY).success);
  // Wrong context fails
  const result = decryptCredential(envelope, ctxB, SYNTHETIC_KEY);
  assert.ok(!result.success);
  assert.equal(result.error, 'AUTHENTICATION_FAILED');
});

// ---------------------------------------------------------------------------
// Suite 5 — Wrong key
// ---------------------------------------------------------------------------

process.stdout.write('\n── Suite 5: Wrong key ────────────────────────────────────────────────\n');

test('decryption with a different valid key returns AUTHENTICATION_FAILED', () => {
  const envelope = encryptOrThrow(TEST_PLAINTEXT, TEST_CONTEXT, SYNTHETIC_KEY, KEY_VERSION);
  const result = decryptCredential(envelope, TEST_CONTEXT, SYNTHETIC_KEY_2);
  assert.ok(!result.success);
  assert.equal(result.error, 'AUTHENTICATION_FAILED');
});

// ---------------------------------------------------------------------------
// Suite 6 — Malformed ciphertext / envelope
// ---------------------------------------------------------------------------

process.stdout.write('\n── Suite 6: Malformed envelope ───────────────────────────────────────\n');

test('non-JSON input returns MALFORMED_CIPHERTEXT', () => {
  const result = decryptCredential('not-json-at-all!', TEST_CONTEXT, SYNTHETIC_KEY);
  assert.ok(!result.success);
  assert.equal(result.error, 'MALFORMED_CIPHERTEXT');
});

test('empty string input returns MALFORMED_CIPHERTEXT', () => {
  const result = decryptCredential('', TEST_CONTEXT, SYNTHETIC_KEY);
  assert.ok(!result.success);
  assert.equal(result.error, 'MALFORMED_CIPHERTEXT');
});

test('JSON array returns MALFORMED_CIPHERTEXT', () => {
  const result = decryptCredential('[1, 2, 3]', TEST_CONTEXT, SYNTHETIC_KEY);
  assert.ok(!result.success);
  assert.equal(result.error, 'MALFORMED_CIPHERTEXT');
});

test('missing ciphertext field returns MALFORMED_CIPHERTEXT', () => {
  const envelope = encryptOrThrow(TEST_PLAINTEXT, TEST_CONTEXT, SYNTHETIC_KEY, KEY_VERSION);
  const parsed = JSON.parse(envelope);
  delete parsed.ciphertext;
  const result = decryptCredential(JSON.stringify(parsed), TEST_CONTEXT, SYNTHETIC_KEY);
  assert.ok(!result.success);
  assert.equal(result.error, 'MALFORMED_CIPHERTEXT');
});

test('missing iv field returns MALFORMED_CIPHERTEXT', () => {
  const envelope = encryptOrThrow(TEST_PLAINTEXT, TEST_CONTEXT, SYNTHETIC_KEY, KEY_VERSION);
  const parsed = JSON.parse(envelope);
  delete parsed.iv;
  const result = decryptCredential(JSON.stringify(parsed), TEST_CONTEXT, SYNTHETIC_KEY);
  assert.ok(!result.success);
  assert.equal(result.error, 'MALFORMED_CIPHERTEXT');
});

test('missing tag field returns MALFORMED_CIPHERTEXT', () => {
  const envelope = encryptOrThrow(TEST_PLAINTEXT, TEST_CONTEXT, SYNTHETIC_KEY, KEY_VERSION);
  const parsed = JSON.parse(envelope);
  delete parsed.tag;
  const result = decryptCredential(JSON.stringify(parsed), TEST_CONTEXT, SYNTHETIC_KEY);
  assert.ok(!result.success);
  assert.equal(result.error, 'MALFORMED_CIPHERTEXT');
});

test('IV wrong byte length (too short) returns MALFORMED_CIPHERTEXT', () => {
  const envelope = encryptOrThrow(TEST_PLAINTEXT, TEST_CONTEXT, SYNTHETIC_KEY, KEY_VERSION);
  const parsed = JSON.parse(envelope);
  // 8 bytes is too short (needs 12)
  parsed.iv = Buffer.alloc(8).toString('base64');
  const result = decryptCredential(JSON.stringify(parsed), TEST_CONTEXT, SYNTHETIC_KEY);
  assert.ok(!result.success);
  assert.equal(result.error, 'MALFORMED_CIPHERTEXT');
});

test('tag wrong byte length (too short) returns MALFORMED_CIPHERTEXT', () => {
  const envelope = encryptOrThrow(TEST_PLAINTEXT, TEST_CONTEXT, SYNTHETIC_KEY, KEY_VERSION);
  const parsed = JSON.parse(envelope);
  // 8 bytes is too short (needs 16)
  parsed.tag = Buffer.alloc(8).toString('base64');
  const result = decryptCredential(JSON.stringify(parsed), TEST_CONTEXT, SYNTHETIC_KEY);
  assert.ok(!result.success);
  assert.equal(result.error, 'MALFORMED_CIPHERTEXT');
});

// ---------------------------------------------------------------------------
// Suite 7 — Unsupported envelope version
// ---------------------------------------------------------------------------

process.stdout.write('\n── Suite 7: Unsupported envelope version ─────────────────────────────\n');

test('envelope with v:2 returns UNSUPPORTED_ENVELOPE_VERSION', () => {
  const envelope = encryptOrThrow(TEST_PLAINTEXT, TEST_CONTEXT, SYNTHETIC_KEY, KEY_VERSION);
  const parsed = JSON.parse(envelope);
  parsed.v = 2;
  const result = decryptCredential(JSON.stringify(parsed), TEST_CONTEXT, SYNTHETIC_KEY);
  assert.ok(!result.success);
  assert.equal(result.error, 'UNSUPPORTED_ENVELOPE_VERSION');
});

test('envelope with v:0 returns UNSUPPORTED_ENVELOPE_VERSION', () => {
  const envelope = encryptOrThrow(TEST_PLAINTEXT, TEST_CONTEXT, SYNTHETIC_KEY, KEY_VERSION);
  const parsed = JSON.parse(envelope);
  parsed.v = 0;
  const result = decryptCredential(JSON.stringify(parsed), TEST_CONTEXT, SYNTHETIC_KEY);
  assert.ok(!result.success);
  assert.equal(result.error, 'UNSUPPORTED_ENVELOPE_VERSION');
});

// ---------------------------------------------------------------------------
// Suite 8 — Missing / invalid key
// ---------------------------------------------------------------------------

process.stdout.write('\n── Suite 8: Missing / invalid key ────────────────────────────────────\n');

test('null key on encrypt returns MISSING_KEY', () => {
  const result = encryptCredential(TEST_PLAINTEXT, TEST_CONTEXT, null, KEY_VERSION);
  assert.ok(!result.success);
  assert.equal(result.error, 'MISSING_KEY');
});

test('undefined key on encrypt returns MISSING_KEY', () => {
  const result = encryptCredential(TEST_PLAINTEXT, TEST_CONTEXT, undefined, KEY_VERSION);
  assert.ok(!result.success);
  assert.equal(result.error, 'MISSING_KEY');
});

test('empty string key on encrypt returns MISSING_KEY', () => {
  const result = encryptCredential(TEST_PLAINTEXT, TEST_CONTEXT, '', KEY_VERSION);
  assert.ok(!result.success);
  assert.equal(result.error, 'MISSING_KEY');
});

test('null key on decrypt returns MISSING_KEY', () => {
  const envelope = encryptOrThrow(TEST_PLAINTEXT, TEST_CONTEXT, SYNTHETIC_KEY, KEY_VERSION);
  const result = decryptCredential(envelope, TEST_CONTEXT, null);
  assert.ok(!result.success);
  assert.equal(result.error, 'MISSING_KEY');
});

test('undefined key on decrypt returns MISSING_KEY', () => {
  const envelope = encryptOrThrow(TEST_PLAINTEXT, TEST_CONTEXT, SYNTHETIC_KEY, KEY_VERSION);
  const result = decryptCredential(envelope, TEST_CONTEXT, undefined);
  assert.ok(!result.success);
  assert.equal(result.error, 'MISSING_KEY');
});

test('16-byte key (too short) on encrypt returns INVALID_KEY', () => {
  const result = encryptCredential(TEST_PLAINTEXT, TEST_CONTEXT, SHORT_KEY, KEY_VERSION);
  assert.ok(!result.success);
  assert.equal(result.error, 'INVALID_KEY');
});

test('16-byte key (too short) on decrypt returns INVALID_KEY', () => {
  const envelope = encryptOrThrow(TEST_PLAINTEXT, TEST_CONTEXT, SYNTHETIC_KEY, KEY_VERSION);
  const result = decryptCredential(envelope, TEST_CONTEXT, SHORT_KEY);
  assert.ok(!result.success);
  assert.equal(result.error, 'INVALID_KEY');
});

test('hex: prefix with non-hex payload returns INVALID_KEY', () => {
  // 'hex:' followed by clearly non-hex chars — decodeKeyMaterial should return null
  const result = encryptCredential(TEST_PLAINTEXT, TEST_CONTEXT, 'hex:ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ', KEY_VERSION);
  assert.ok(!result.success);
  assert.equal(result.error, 'INVALID_KEY');
});

// ---------------------------------------------------------------------------
// Suite 9 — Invalid key version
// ---------------------------------------------------------------------------

process.stdout.write('\n── Suite 9: Invalid key version ──────────────────────────────────────\n');

test('empty string keyVersion on encrypt returns INVALID_KEY_VERSION', () => {
  const result = encryptCredential(TEST_PLAINTEXT, TEST_CONTEXT, SYNTHETIC_KEY, '');
  assert.ok(!result.success);
  assert.equal(result.error, 'INVALID_KEY_VERSION');
});

test('whitespace-only keyVersion on encrypt returns INVALID_KEY_VERSION', () => {
  const result = encryptCredential(TEST_PLAINTEXT, TEST_CONTEXT, SYNTHETIC_KEY, '   ');
  assert.ok(!result.success);
  assert.equal(result.error, 'INVALID_KEY_VERSION');
});

// ---------------------------------------------------------------------------
// Suite 10 — resolveKeyForVersion helper
// ---------------------------------------------------------------------------

process.stdout.write('\n── Suite 10: resolveKeyForVersion ────────────────────────────────────\n');

test('returns the matching key string', () => {
  const keyMap = { v1: SYNTHETIC_KEY, v2: SYNTHETIC_KEY_2 };
  assert.equal(resolveKeyForVersion(keyMap, 'v1'), SYNTHETIC_KEY);
  assert.equal(resolveKeyForVersion(keyMap, 'v2'), SYNTHETIC_KEY_2);
});

test('returns null for unknown version', () => {
  const keyMap = { v1: SYNTHETIC_KEY };
  assert.equal(resolveKeyForVersion(keyMap, 'v99'), null);
});

test('resolved key decrypts a matching envelope', () => {
  const keyMap = { v1: SYNTHETIC_KEY };
  const envelope = encryptOrThrow(TEST_PLAINTEXT, TEST_CONTEXT, SYNTHETIC_KEY, 'v1');
  const resolvedKey = resolveKeyForVersion(keyMap, 'v1');
  const result = decryptCredential(envelope, TEST_CONTEXT, resolvedKey);
  assert.ok(result.success);
  assert.equal(result.data, TEST_PLAINTEXT);
});

// ---------------------------------------------------------------------------
// Suite 11 — Oversized key rejection (audit: no silent truncation)
// ---------------------------------------------------------------------------

process.stdout.write('\n── Suite 11: Oversized key rejection ─────────────────────────────────\n');

/**
 * 48-byte synthetic key (96 hex chars). decodeKeyMaterial returns a 48-byte Buffer.
 * resolveKeyBuffer must REJECT this (length !== 32), not silently truncate it.
 */
const OVERSIZED_KEY =
  'hex:0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20' +
  '2122232425262728'; // 48 bytes total

test('48-byte key on encrypt returns INVALID_KEY (not silently truncated)', () => {
  const result = encryptCredential(TEST_PLAINTEXT, TEST_CONTEXT, OVERSIZED_KEY, KEY_VERSION);
  assert.ok(!result.success);
  assert.equal(result.error, 'INVALID_KEY');
});

test('48-byte key on decrypt returns INVALID_KEY (not silently truncated)', () => {
  const envelope = encryptOrThrow(TEST_PLAINTEXT, TEST_CONTEXT, SYNTHETIC_KEY, KEY_VERSION);
  const result = decryptCredential(envelope, TEST_CONTEXT, OVERSIZED_KEY);
  assert.ok(!result.success);
  assert.equal(result.error, 'INVALID_KEY');
});

test('64-byte (512-bit) key on encrypt returns INVALID_KEY', () => {
  const longKey = 'hex:' + '01'.repeat(64); // 128 hex chars = 64 bytes
  const result = encryptCredential(TEST_PLAINTEXT, TEST_CONTEXT, longKey, KEY_VERSION);
  assert.ok(!result.success);
  assert.equal(result.error, 'INVALID_KEY');
});

test('exact-32-byte key is accepted; oversized sibling is rejected', () => {
  // First 32 bytes of OVERSIZED_KEY match SYNTHETIC_KEY byte-for-byte.
  // If truncation were enabled, they would behave identically — a silent ambiguity.
  // This test confirms that SYNTHETIC_KEY is accepted and OVERSIZED_KEY is not.
  const r1 = encryptCredential(TEST_PLAINTEXT, TEST_CONTEXT, SYNTHETIC_KEY, KEY_VERSION);
  const r2 = encryptCredential(TEST_PLAINTEXT, TEST_CONTEXT, OVERSIZED_KEY, KEY_VERSION);
  assert.ok(r1.success, 'SYNTHETIC_KEY (32 bytes) must be accepted');
  assert.ok(!r2.success, 'OVERSIZED_KEY (48 bytes) must be rejected');
  assert.equal(r2.error, 'INVALID_KEY');
});

// ---------------------------------------------------------------------------
// Suite 12 — Key rotation end-to-end via resolveKeyForVersion
// ---------------------------------------------------------------------------

process.stdout.write('\n── Suite 12: Key rotation end-to-end ─────────────────────────────────\n');

test('old envelope (kid=v1) decrypts via key map after active key changes to v2', () => {
  const KEY_V1 = SYNTHETIC_KEY;
  const KEY_V2 = SYNTHETIC_KEY_2;

  // Encrypt before rotation: active key is v1
  const oldEnvelope = encryptOrThrow(TEST_PLAINTEXT, TEST_CONTEXT, KEY_V1, 'v1');

  // After rotation: active key is v2; v1 is kept in map for old envelopes
  const keyMap = { v1: KEY_V1, v2: KEY_V2 };
  const parsedOld = JSON.parse(oldEnvelope) as { kid: string };
  const resolvedKey = resolveKeyForVersion(keyMap, parsedOld.kid);

  assert.ok(resolvedKey !== null, 'key map must resolve v1');
  const result = decryptCredential(oldEnvelope, TEST_CONTEXT, resolvedKey);
  assert.ok(result.success, `old envelope must still decrypt: ${!result.success ? result.error : ''}`);
  assert.equal(result.data, TEST_PLAINTEXT);
});

test('new envelope (kid=v2) decrypts with v2 key from same rotation key map', () => {
  const KEY_V1 = SYNTHETIC_KEY;
  const KEY_V2 = SYNTHETIC_KEY_2;

  const newEnvelope = encryptOrThrow(TEST_PLAINTEXT, TEST_CONTEXT, KEY_V2, 'v2');

  const keyMap = { v1: KEY_V1, v2: KEY_V2 };
  const parsedNew = JSON.parse(newEnvelope) as { kid: string };
  const resolvedKey = resolveKeyForVersion(keyMap, parsedNew.kid);

  assert.ok(resolvedKey !== null);
  const result = decryptCredential(newEnvelope, TEST_CONTEXT, resolvedKey);
  assert.ok(result.success);
  assert.equal(result.data, TEST_PLAINTEXT);
});

test('v1 envelope cannot be decrypted with v2 key (even via key map)', () => {
  const oldEnvelope = encryptOrThrow(TEST_PLAINTEXT, TEST_CONTEXT, SYNTHETIC_KEY, 'v1');
  const result = decryptCredential(oldEnvelope, TEST_CONTEXT, SYNTHETIC_KEY_2);
  assert.ok(!result.success);
  assert.equal(result.error, 'AUTHENTICATION_FAILED');
});

test('resolveKeyForVersion returns null when kid is absent → MISSING_KEY on decrypt', () => {
  const envelope = encryptOrThrow(TEST_PLAINTEXT, TEST_CONTEXT, SYNTHETIC_KEY, 'v1');
  // Caller only has v2 — v1 was not archived (catastrophic rotation without archiving)
  const brokenKeyMap = { v2: SYNTHETIC_KEY_2 };
  const parsedEnv = JSON.parse(envelope) as { kid: string };
  const resolvedKey = resolveKeyForVersion(brokenKeyMap, parsedEnv.kid);

  assert.equal(resolvedKey, null, 'must return null for unknown version');
  const result = decryptCredential(envelope, TEST_CONTEXT, resolvedKey);
  assert.ok(!result.success);
  assert.equal(result.error, 'MISSING_KEY');
});

// ---------------------------------------------------------------------------
// Suite 13 — Envelope kid validation (audit: whitespace, oversized)
// ---------------------------------------------------------------------------

process.stdout.write('\n── Suite 13: Envelope kid validation ─────────────────────────────────\n');

test('whitespace-only kid in stored envelope returns MALFORMED_CIPHERTEXT', () => {
  const envelope = encryptOrThrow(TEST_PLAINTEXT, TEST_CONTEXT, SYNTHETIC_KEY, KEY_VERSION);
  const parsed = JSON.parse(envelope);
  parsed.kid = '   ';
  const result = decryptCredential(JSON.stringify(parsed), TEST_CONTEXT, SYNTHETIC_KEY);
  assert.ok(!result.success);
  assert.equal(result.error, 'MALFORMED_CIPHERTEXT');
});

test('oversized kid (65 chars) in stored envelope returns MALFORMED_CIPHERTEXT', () => {
  const envelope = encryptOrThrow(TEST_PLAINTEXT, TEST_CONTEXT, SYNTHETIC_KEY, KEY_VERSION);
  const parsed = JSON.parse(envelope);
  parsed.kid = 'v'.repeat(65);
  const result = decryptCredential(JSON.stringify(parsed), TEST_CONTEXT, SYNTHETIC_KEY);
  assert.ok(!result.success);
  assert.equal(result.error, 'MALFORMED_CIPHERTEXT');
});

test('kid exactly 64 chars passes structural guard (boundary check)', () => {
  // hasEnvelopeShape accepts kid.length <= 64. Because kid is NOT part of the
  // GCM AAD, decryption succeeds when the correct key is supplied — the kid field
  // is used only for key-map lookup by the caller, not for cryptographic binding.
  // This confirms: (a) the structural guard passes, (b) kid is not part of AAD.
  const envelope = encryptOrThrow(TEST_PLAINTEXT, TEST_CONTEXT, SYNTHETIC_KEY, KEY_VERSION);
  const parsed = JSON.parse(envelope);
  parsed.kid = 'v'.repeat(64); // boundary: exactly 64 — passes structural guard
  // Supply the correct key directly (bypassing key-map lookup):
  const result = decryptCredential(JSON.stringify(parsed), TEST_CONTEXT, SYNTHETIC_KEY);
  // kid is not part of AAD — decryption succeeds with the right key regardless of kid value.
  assert.ok(result.success, 'decryption must succeed when correct key is supplied despite different kid');
  assert.equal(result.data, TEST_PLAINTEXT);
});

// ---------------------------------------------------------------------------
// Final report
// ---------------------------------------------------------------------------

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

