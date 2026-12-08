/* eslint-disable @typescript-eslint/ban-ts-comment, @typescript-eslint/no-unused-vars */
/**
 * UqabAI Real Estate AI Assistant - Phase 1 Security Primitives Test Suite
 *
 * Verifies:
 * 1. Environment validation & session signing keys (entropy, active kid, build-safety)
 * 2. Trusted client IP extraction (Vercel header, validation, production vs dev boundaries)
 * 3. Session token HMAC-SHA256 (signing, timing-safe verification, rolling renewal, rotation)
 * 4. Canonical Origin parsing & minimal CORS headers
 * 5. In-memory rate limiter (sliding window & unconditional production guard)
 *
 * Run with: node --experimental-strip-types scripts/test-phase1-primitives.ts
 */

// @ts-ignore - Node strip-types runtime requires .ts extension; tsc resolves it via allowImportingTsExtensions
import {
  getServerEnv,
  getSessionSigningConfig,
  isValidKeyMaterial,
  decodeKeyMaterial,
  resetEnvCacheForTesting,
  type SessionSigningConfig,
  type ServerEnv,
} from '../src/lib/env.ts';

// @ts-ignore - Node strip-types runtime requires .ts extension; tsc resolves it via allowImportingTsExtensions
import { getClientIp } from '../src/lib/security/ip.ts';

// @ts-ignore - Node strip-types runtime requires .ts extension; tsc resolves it via allowImportingTsExtensions
import {
  createSessionToken,
  verifySessionToken,
  shouldRenewSessionToken,
  renewSessionToken,
  TOKEN_VERSION,
  TOKEN_AUDIENCE,
  TOKEN_PURPOSE,
  TOKEN_MAX_SIZE,
  TOKEN_LIFETIME_MS,
  RENEWAL_THRESHOLD_MS,
  MAX_SESSION_LIFETIME_MS,
  sessionTokenPayloadSchema,
  type SessionTokenPayload,
} from '../src/lib/security/session.ts';

// @ts-ignore - Node strip-types runtime requires .ts extension; tsc resolves it via allowImportingTsExtensions
import {
  parseCanonicalOrigin,
  buildCorsPreflightHeaders,
  buildCorsResponseHeaders,
  buildDisallowedCorsHeaders,
  CORS_ALLOWED_METHODS,
  CORS_ALLOWED_HEADERS,
} from '../src/lib/security/cors.ts';

// @ts-ignore - Node strip-types runtime requires .ts extension; tsc resolves it via allowImportingTsExtensions
import { InMemoryRateLimiter } from '../src/lib/security/rate-limiter.ts';

// ============================================================================
// TEST HARNESS
// ============================================================================

let passed = 0;
let failed = 0;
const errors: string[] = [];

function assert(label: string, condition: boolean, message?: string): void {
  if (condition) {
    console.log(`  ✅ PASS  ${label}`);
    passed++;
  } else {
    const detail = message ? `: ${message}` : '';
    console.log(`  ❌ FAIL  ${label}${detail}`);
    errors.push(`${label}${detail}`);
    failed++;
  }
}

async function assertAsync(label: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`  ✅ PASS  ${label}`);
    passed++;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.log(`  ❌ FAIL  ${label} — threw: ${message}`);
    errors.push(`${label}: ${message}`);
    failed++;
  }
}

// 32-byte hex keys for testing
const TEST_KEY_1 = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'; // 64 hex chars = 32 bytes
const TEST_KEY_2 = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
const SHORT_KEY = 'short_insecure_key_16_bytes!'; // 28 chars < 32 bytes

const validConfig: SessionSigningConfig = {
  activeKid: 'k1',
  keys: {
    k1: TEST_KEY_1,
    k2: TEST_KEY_2,
  },
};

const MOCK_AGENCY_ID = '11111111-1111-4111-8111-111111111111';
const MOCK_CONV_ID = '22222222-2222-4222-8222-222222222222';
const MOCK_SESSION_ID = 'sess_abc123';
const MOCK_ORIGIN = 'https://summitrealty.com';

// ============================================================================
// SECTION 1: ENVIRONMENT & SESSION SIGNING CONFIGURATION
// ============================================================================

console.log('\n=== 1. ENVIRONMENT & SIGNING CONFIGURATION ===');

// 1.1 isValidKeyMaterial & decodeKeyMaterial
assert('Entropy: 64-char hex key (32 bytes) is valid', isValidKeyMaterial(TEST_KEY_1));
assert('Entropy: short key (< 32 bytes) is rejected', !isValidKeyMaterial(SHORT_KEY));
assert('Entropy: 32-byte UTF-8 string is valid', isValidKeyMaterial('this-is-a-valid-32-byte-secret!!'));
assert('Entropy: 31-byte UTF-8 string is rejected', !isValidKeyMaterial('a'.repeat(31)));
assert('Entropy: empty string is rejected', !isValidKeyMaterial(''));

// Explicit 'hex:' prefix validation
const explicitHexValid = decodeKeyMaterial(`hex:${TEST_KEY_1}`);
assert('Explicit hex: 64-char hex decodes to 32 bytes', explicitHexValid !== null && explicitHexValid.length === 32);

const explicitHexOdd = decodeKeyMaterial(`hex:${TEST_KEY_1}a`); // 65 chars (odd length)
assert('Explicit hex: odd length hex is rejected', explicitHexOdd === null);

const explicitHexMalformed = decodeKeyMaterial(`hex:${TEST_KEY_1.slice(0, 62)}zz`); // non-hex 'zz'
assert('Explicit hex: non-hex characters are rejected', explicitHexMalformed === null);

const explicitHexShort = decodeKeyMaterial('hex:0123456789abcdef0123456789abcdef'); // 32 hex chars = 16 bytes
assert('Explicit hex: short hex (< 32 bytes) is rejected and NOT reinterpreted as UTF-8', explicitHexShort === null);

// Explicit 'base64:' prefix validation
const base64Key32 = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64');
const explicitBase64Valid = decodeKeyMaterial(`base64:${base64Key32}`);
assert('Explicit base64: 44-char base64 decodes to 32 bytes', explicitBase64Valid !== null && explicitBase64Valid.length === 32);

const explicitBase64Malformed = decodeKeyMaterial('base64:this-is-not-valid-base64!@#$%^&*()_+~');
assert('Explicit base64: malformed base64 is rejected', explicitBase64Malformed === null);

const shortBase64 = Buffer.from('short_16_bytes!').toString('base64');
const explicitBase64Short = decodeKeyMaterial(`base64:${shortBase64}`);
assert('Explicit base64: short base64 (< 32 bytes) is rejected and NOT reinterpreted as UTF-8', explicitBase64Short === null);

// Explicit 'utf8:' prefix validation
const explicitUtf8Valid = decodeKeyMaterial(`utf8:${'a'.repeat(32)}`);
assert('Explicit utf8: 32-byte UTF-8 string decodes to 32 bytes', explicitUtf8Valid !== null && explicitUtf8Valid.length === 32);

const explicitUtf8Short = decodeKeyMaterial('utf8:short_key');
assert('Explicit utf8: short UTF-8 string (< 32 bytes) is rejected', explicitUtf8Short === null);

// Unrecognized prefix validation
const unrecognizedPrefix = decodeKeyMaterial(`rot13:${'a'.repeat(40)}`);
assert('Prefixes: unrecognized prefix returns null', unrecognizedPrefix === null);

// Un-prefixed keys validation:
// Pure 64-char hex
const decodedHex = decodeKeyMaterial(TEST_KEY_1);
assert('Un-prefixed: 64-char hex decodes to 32 bytes', decodedHex !== null && decodedHex.length === 32);

// Un-prefixed 32-char hex (16 bytes) MUST NOT be silently treated as 32 UTF-8 bytes
const unprefixedShortHex = decodeKeyMaterial('0123456789abcdef0123456789abcdef');
assert('Un-prefixed: 32-char hex (16 bytes) is rejected (not silently treated as UTF-8)', unprefixedShortHex === null);

// Un-prefixed short string
const decodedTinyKey = decodeKeyMaterial('tooshort');
assert('Un-prefixed: 8-byte UTF-8 string returns null (< 32 bytes)', decodedTinyKey === null);

// 1.2 getSessionSigningConfig validation
const validEnvMock: ServerEnv = {
  NODE_ENV: 'test',
  APP_URL: 'http://localhost:3000',
  DEMO_MODE_ENABLED: false,
  RATE_LIMIT_PER_MINUTE: 60,
  AI_MODEL_NAME: 'gemini-2.5-flash',
  AI_PROVIDER: 'gemini',
  GEMINI_MODEL: 'gemini-2.5-flash',
  TENANT_VAULT_KEY_VERSION: 'v1',
  SESSION_ACTIVE_KID: 'k1',
  SESSION_SIGNING_KEYS: JSON.stringify({ k1: TEST_KEY_1, k2: TEST_KEY_2 }),
};

const configResult = getSessionSigningConfig(validEnvMock);
assert('getSessionSigningConfig: parses activeKid', configResult.activeKid === 'k1');
assert('getSessionSigningConfig: parses keys map', Object.keys(configResult.keys).length === 2);

// Rejection: activeKid not in keys map
let threwMissingKid = false;
try {
  getSessionSigningConfig({
    ...validEnvMock,
    SESSION_ACTIVE_KID: 'k99',
  });
} catch (err) {
  threwMissingKid = (err as Error).message.includes('SESSION_ACTIVE_KID');
}
assert('getSessionSigningConfig: throws if activeKid not in keys map', threwMissingKid);

// Rejection: key with insufficient entropy
let threwLowEntropy = false;
try {
  getSessionSigningConfig({
    ...validEnvMock,
    SESSION_SIGNING_KEYS: JSON.stringify({ k1: SHORT_KEY }),
  });
} catch (err) {
  threwLowEntropy = (err as Error).message.includes('Insufficient entropy');
}
assert('getSessionSigningConfig: throws if any key has insufficient entropy', threwLowEntropy);

// Rejection: production mode without signing keys
let threwProductionMissing = false;
try {
  getSessionSigningConfig({
    ...validEnvMock,
    NODE_ENV: 'production',
    SESSION_ACTIVE_KID: undefined,
    SESSION_SIGNING_KEYS: undefined,
  });
} catch (err) {
  threwProductionMissing = (err as Error).message.includes('Security Violation');
}
assert('getSessionSigningConfig: strictly throws in production when keys are missing', threwProductionMissing);

// Build safety: getServerEnv() does not require SESSION_SIGNING_KEYS to be defined
resetEnvCacheForTesting();
const currentEnv = getServerEnv();
assert('getServerEnv: build-safe without requiring runtime session keys', !!currentEnv.APP_URL);

// ============================================================================
// SECTION 2: TRUSTED CLIENT IP EXTRACTION
// ============================================================================

console.log('\n=== 2. TRUSTED CLIENT IP EXTRACTION ===');

// 2.1 Vercel production mode
const vercelIp = getClientIp({
  headers: { 'x-vercel-forwarded-for': '203.0.113.195' },
  nodeEnv: 'production',
});
assert('Client IP (Prod): extracts valid IP from x-vercel-forwarded-for', vercelIp.ip === '203.0.113.195' && vercelIp.isValid);
assert('Client IP (Prod): reports vercel source', vercelIp.source === 'vercel');

// Comma-separated Vercel header (take first)
const multiVercel = getClientIp({
  headers: { 'x-vercel-forwarded-for': '203.0.113.195, 10.0.0.1' },
  nodeEnv: 'production',
});
assert('Client IP (Prod): picks first IP from comma-separated x-vercel-forwarded-for', multiVercel.ip === '203.0.113.195');

// Untrusted x-forwarded-for rejected in production
const spoofedProd = getClientIp({
  headers: { 'x-forwarded-for': '1.2.3.4' }, // attacker header without Vercel edge
  nodeEnv: 'production',
});
assert('Client IP (Prod): rejects raw x-forwarded-for without vercel edge', spoofedProd.source === 'quarantined' && !spoofedProd.isValid);

// Untrusted x-real-ip rejected in production (only x-vercel-forwarded-for is trusted)
const realIpProd = getClientIp({
  headers: { 'x-real-ip': '203.0.113.50' },
  nodeEnv: 'production',
});
assert('Client IP (Prod): rejects x-real-ip in production', realIpProd.source === 'quarantined' && !realIpProd.isValid && realIpProd.ip === '0.0.0.0');

// Missing headers in production returns quarantined
const missingProd = getClientIp({
  headers: {},
  nodeEnv: 'production',
});
assert('Client IP (Prod): returns quarantined when trusted header is missing', missingProd.source === 'quarantined' && !missingProd.isValid && missingProd.ip === '0.0.0.0');

// Malformed IP rejected in production
const malformedProd = getClientIp({
  headers: { 'x-vercel-forwarded-for': 'not-an-ip; DROP TABLE users' },
  nodeEnv: 'production',
});
assert('Client IP (Prod): rejects malformed IP address safely', malformedProd.source === 'quarantined' && !malformedProd.isValid);

// 2.2 Development mode fallback
const devFallback = getClientIp({
  headers: { 'x-forwarded-for': '198.51.100.25' },
  nodeEnv: 'development',
});
assert('Client IP (Dev): accepts x-forwarded-for in development', devFallback.ip === '198.51.100.25' && devFallback.isValid);

const devRealIpFallback = getClientIp({
  headers: { 'x-real-ip': '198.51.100.30' },
  nodeEnv: 'development',
});
assert('Client IP (Dev): accepts x-real-ip in development', devRealIpFallback.ip === '198.51.100.30' && devRealIpFallback.isValid);

const devLoopback = getClientIp({
  headers: {},
  nodeEnv: 'development',
});
assert('Client IP (Dev): defaults to 127.0.0.1 when no headers present', devLoopback.ip === '127.0.0.1');

// ============================================================================
// SECTION 3: SESSION TOKEN MANAGEMENT (HMAC-SHA256)
// ============================================================================

console.log('\n=== 3. SESSION TOKEN MANAGEMENT (HMAC-SHA256) ===');

const now = Date.now();
const token = createSessionToken(
  {
    sid: MOCK_SESSION_ID,
    cid: MOCK_CONV_ID,
    aid: MOCK_AGENCY_ID,
    ori: MOCK_ORIGIN,
    now,
  },
  validConfig
);

assert('Session Token: token is non-empty string', typeof token === 'string' && token.length > 50);
assert('Session Token: within max size limit (1024 bytes)', token.length <= TOKEN_MAX_SIZE);

// Verification succeeds with matching context
const verifyResult = verifySessionToken(
  token,
  {
    expectedAid: MOCK_AGENCY_ID,
    expectedOri: MOCK_ORIGIN,
    expectedSid: MOCK_SESSION_ID,
    now,
  },
  validConfig
);

assert('Session Token: verifies successfully with valid context', verifyResult.valid);
if (verifyResult.valid) {
  const p = verifyResult.payload;
  assert('Session Token: v === 1', p.v === TOKEN_VERSION);
  assert('Session Token: kid === k1', p.kid === 'k1');
  assert('Session Token: aud === uqab:widget:chat', p.aud === TOKEN_AUDIENCE);
  assert('Session Token: pur === session', p.pur === TOKEN_PURPOSE);
  assert('Session Token: sid preserved', p.sid === MOCK_SESSION_ID);
  assert('Session Token: cid preserved', p.cid === MOCK_CONV_ID);
  assert('Session Token: aid preserved', p.aid === MOCK_AGENCY_ID);
  assert('Session Token: ori preserved', p.ori === MOCK_ORIGIN);
  assert('Session Token: sat === now', p.sat === now);
  assert('Session Token: iat === now', p.iat === now);
  assert('Session Token: exp === now + 2 hours', p.exp === now + TOKEN_LIFETIME_MS);
}

// Tampering tests
const [pPart, sPart] = token.split('.');
const tamperedPayloadStr = Buffer.from(
  JSON.stringify({ ...JSON.parse(Buffer.from(pPart, 'base64url').toString('utf8')), cid: '33333333-3333-4333-8333-333333333333' }),
  'utf8'
).toString('base64url');
const tamperedToken = `${tamperedPayloadStr}.${sPart}`;

const tamperedVerify = verifySessionToken(
  tamperedToken,
  { expectedAid: MOCK_AGENCY_ID, expectedOri: MOCK_ORIGIN, expectedSid: MOCK_SESSION_ID, now },
  validConfig
);
assert('Session Token: tampered conversationId is rejected', !tamperedVerify.valid);

// Tampered signature
const invalidSigToken = `${pPart}.${'a'.repeat(sPart.length)}`;
const invalidSigVerify = verifySessionToken(
  invalidSigToken,
  { expectedAid: MOCK_AGENCY_ID, expectedOri: MOCK_ORIGIN, expectedSid: MOCK_SESSION_ID, now },
  validConfig
);
assert('Session Token: invalid HMAC signature is rejected', !invalidSigVerify.valid);

// Context mismatches
const wrongAidVerify = verifySessionToken(
  token,
  { expectedAid: '99999999-9999-4999-8999-999999999999', expectedOri: MOCK_ORIGIN, now },
  validConfig
);
assert('Session Token: agency ID mismatch is rejected', !wrongAidVerify.valid);

const wrongOriVerify = verifySessionToken(
  token,
  { expectedAid: MOCK_AGENCY_ID, expectedOri: 'https://evil-spoofed.com', now },
  validConfig
);
assert('Session Token: origin mismatch is rejected', !wrongOriVerify.valid);

const wrongSidVerify = verifySessionToken(
  token,
  { expectedAid: MOCK_AGENCY_ID, expectedOri: MOCK_ORIGIN, expectedSid: 'sess_other', now },
  validConfig
);
assert('Session Token: session ID mismatch is rejected', !wrongSidVerify.valid);

// Expiration
const expiredVerify = verifySessionToken(
  token,
  { expectedAid: MOCK_AGENCY_ID, expectedOri: MOCK_ORIGIN, now: now + TOKEN_LIFETIME_MS + 1000 },
  validConfig
);
assert('Session Token: expired token is rejected', !expiredVerify.valid);

// Key Rotation: token signed with k2 verifies when active is k1 (as long as k2 is in keys map)
const tokenK2 = createSessionToken(
  { sid: MOCK_SESSION_ID, cid: MOCK_CONV_ID, aid: MOCK_AGENCY_ID, ori: MOCK_ORIGIN, now },
  { activeKid: 'k2', keys: { k1: TEST_KEY_1, k2: TEST_KEY_2 } }
);

const verifyK2 = verifySessionToken(
  tokenK2,
  { expectedAid: MOCK_AGENCY_ID, expectedOri: MOCK_ORIGIN, now },
  validConfig // validConfig has both k1 and k2 in keys
);
assert('Session Token (Rotation): verifies token signed with k2', verifyK2.valid);

// Key Invalidation: token signed with retired key (not in keys map) fails
const verifyRetiredKey = verifySessionToken(
  tokenK2,
  { expectedAid: MOCK_AGENCY_ID, expectedOri: MOCK_ORIGIN, now },
  { activeKid: 'k1', keys: { k1: TEST_KEY_1 } } // k2 retired/removed
);
assert('Session Token (Rotation): rejects token signed with retired key', !verifyRetiredKey.valid);

// Rolling Renewal
if (verifyResult.valid) {
  const p = verifyResult.payload;

  // Age < 15 min -> should NOT renew
  assert('Rolling Renewal: age < 15 min does not trigger renewal', !shouldRenewSessionToken(p, now + 10 * 60 * 1000));

  // Age >= 15 min -> SHOULD renew
  const renewalTime = now + 16 * 60 * 1000;
  assert('Rolling Renewal: age >= 15 min triggers renewal', shouldRenewSessionToken(p, renewalTime));

  const renewedToken = renewSessionToken(p, validConfig, renewalTime);
  const renewedVerify = verifySessionToken(
    renewedToken,
    { expectedAid: MOCK_AGENCY_ID, expectedOri: MOCK_ORIGIN, now: renewalTime },
    validConfig
  );

  assert('Rolling Renewal: renewed token verifies successfully', renewedVerify.valid);
  if (renewedVerify.valid) {
    const rp = renewedVerify.payload;
    assert('Rolling Renewal: preserves original sat anchor', rp.sat === p.sat);
    assert('Rolling Renewal: updates iat to renewal time', rp.iat === renewalTime);
    assert('Rolling Renewal: updates exp', rp.exp === renewalTime + TOKEN_LIFETIME_MS);
  }

  // Absolute session cap (12 hours): once sat + 12h is reached, renewal is capped
  const nearCapTime = now + 11 * 60 * 60 * 1000; // 11 hours into session
  const cappedToken = renewSessionToken(p, validConfig, nearCapTime);
  const cappedVerify = verifySessionToken(
    cappedToken,
    { expectedAid: MOCK_AGENCY_ID, expectedOri: MOCK_ORIGIN, now: nearCapTime },
    validConfig
  );
  if (cappedVerify.valid) {
    const cp = cappedVerify.payload;
    assert('Rolling Renewal: exp does not exceed sat + 12h', cp.exp === p.sat + MAX_SESSION_LIFETIME_MS);
  }

  // Beyond 12 hours: cannot renew
  assert('Rolling Renewal: beyond 12h cap is not eligible for renewal', !shouldRenewSessionToken(p, now + 13 * 60 * 60 * 1000));
}

// ----------------------------------------------------------------------------
// SESSION TIMING BOUNDARY TESTS (new corrections)
// ----------------------------------------------------------------------------
console.log('\n=== 3b. SESSION TIMING BOUNDARY TESTS ===');

// Verification: exp must be strictly after iat
// Craft a forged token payload with exp === iat (schema refine would normally catch this,
// but we test the post-signature check by building a raw token manually)
{
  const badTimingPayload = {
    v: 1,
    kid: 'k1',
    aud: TOKEN_AUDIENCE,
    pur: TOKEN_PURPOSE,
    sid: MOCK_SESSION_ID,
    cid: MOCK_CONV_ID,
    aid: MOCK_AGENCY_ID,
    ori: MOCK_ORIGIN,
    sat: now,
    iat: now,
    exp: now, // exp === iat: not strictly after
  };

  // The Zod schema enforces iat < exp, so safeParse would reject this.
  // Verify that the schema itself catches this (testing the schema refine).
  // @ts-ignore - intentional test of schema rejection
  const schemaResult = sessionTokenPayloadSchema.safeParse(badTimingPayload);
  assert('Timing: schema rejects exp === iat', !schemaResult.success);
}

// Verification: exp - iat must not exceed TOKEN_LIFETIME_MS
// Create a valid token and then synthesize one with an inflated exp
{
  const baseToken = createSessionToken(
    { sid: MOCK_SESSION_ID, cid: MOCK_CONV_ID, aid: MOCK_AGENCY_ID, ori: MOCK_ORIGIN, now },
    validConfig
  );
  // Parse to get base payload, then inflate exp far beyond TOKEN_LIFETIME_MS
  const [basePart] = baseToken.split('.');
  const basePayload = JSON.parse(Buffer.from(basePart, 'base64url').toString('utf8')) as SessionTokenPayload;
  const inflatedPayload = { ...basePayload, exp: basePayload.iat + TOKEN_LIFETIME_MS + 60_000 }; // 1 min over
  const inflatedPart = Buffer.from(JSON.stringify(inflatedPayload)).toString('base64url');
  // Re-sign with k1
  const { createHmac } = await import('node:crypto');
  const keyBuf = Buffer.from(TEST_KEY_1, 'hex');
  const inflatedSig = createHmac('sha256', keyBuf).update(inflatedPart).digest('base64url');
  const inflatedToken = `${inflatedPart}.${inflatedSig}`;

  const inflatedResult = verifySessionToken(
    inflatedToken,
    { expectedAid: MOCK_AGENCY_ID, expectedOri: MOCK_ORIGIN, now },
    validConfig
  );
  assert(
    'Timing: token with exp - iat > TOKEN_LIFETIME_MS is rejected',
    !inflatedResult.valid &&
      (inflatedResult as { valid: false; reason: string }).reason.includes('lifetime exceeds maximum')
  );
}

// Verification: exp must not exceed sat + MAX_SESSION_LIFETIME_MS
{
  const baseToken2 = createSessionToken(
    { sid: MOCK_SESSION_ID, cid: MOCK_CONV_ID, aid: MOCK_AGENCY_ID, ori: MOCK_ORIGIN, now },
    validConfig
  );
  const [bp2] = baseToken2.split('.');
  const basePayload2 = JSON.parse(Buffer.from(bp2, 'base64url').toString('utf8')) as SessionTokenPayload;
  // Set exp beyond sat + 12h (keep exp - iat <= 2h, but sat is very old)
  const oldSat = now - MAX_SESSION_LIFETIME_MS - 1000; // sat is 12h+1s in the past
  const overCeilPayload = { ...basePayload2, sat: oldSat, exp: now + TOKEN_LIFETIME_MS };
  const overCeilPart = Buffer.from(JSON.stringify(overCeilPayload)).toString('base64url');
  const { createHmac: createHmac2 } = await import('node:crypto');
  const keyBuf2 = Buffer.from(TEST_KEY_1, 'hex');
  const overCeilSig = createHmac2('sha256', keyBuf2).update(overCeilPart).digest('base64url');
  const overCeilToken = `${overCeilPart}.${overCeilSig}`;

  // sat is old enough that now >= sat + MAX_SESSION_LIFETIME_MS — but first the
  // structural check fires: exp > sat + MAX_SESSION_LIFETIME_MS
  const overCeilResult = verifySessionToken(
    overCeilToken,
    { expectedAid: MOCK_AGENCY_ID, expectedOri: MOCK_ORIGIN, now },
    validConfig
  );
  assert(
    'Timing: token with exp > sat + MAX_SESSION_LIFETIME_MS is rejected',
    !overCeilResult.valid
  );
}

// createSessionToken: explicitly reject sat > now (future session anchor)
{
  let threwOnFutureSat = false;
  try {
    createSessionToken(
      {
        sid: MOCK_SESSION_ID,
        cid: MOCK_CONV_ID,
        aid: MOCK_AGENCY_ID,
        ori: MOCK_ORIGIN,
        sat: now + 5000, // in the future
        now,
      },
      validConfig
    );
  } catch (err) {
    threwOnFutureSat = err instanceof Error && err.message.includes('session anchor time (sat) cannot be in the future');
  }
  assert('createSessionToken: explicitly rejects sat > now', threwOnFutureSat);
}

// createSessionToken: reject invalid timestamps
{
  let threwOnInvalidNow = false;
  try {
    createSessionToken(
      { sid: MOCK_SESSION_ID, cid: MOCK_CONV_ID, aid: MOCK_AGENCY_ID, ori: MOCK_ORIGIN, now: -100 },
      validConfig
    );
  } catch (err) {
    threwOnInvalidNow = err instanceof Error && err.message.includes('issuance timestamp (now) must be a positive integer');
  }
  assert('createSessionToken: rejects invalid now timestamp (negative)', threwOnInvalidNow);

  let threwOnInvalidSat = false;
  try {
    createSessionToken(
      { sid: MOCK_SESSION_ID, cid: MOCK_CONV_ID, aid: MOCK_AGENCY_ID, ori: MOCK_ORIGIN, sat: 0, now },
      validConfig
    );
  } catch (err) {
    threwOnInvalidSat = err instanceof Error && err.message.includes('session anchor timestamp (sat) must be a positive integer');
  }
  assert('createSessionToken: rejects invalid sat timestamp (zero)', threwOnInvalidSat);
}

// createSessionToken: reject invalid session identifiers
{
  let threwOnInvalidSid = false;
  try {
    createSessionToken(
      { sid: '', cid: MOCK_CONV_ID, aid: MOCK_AGENCY_ID, ori: MOCK_ORIGIN, now },
      validConfig
    );
  } catch (err) {
    threwOnInvalidSid = err instanceof Error && err.message.includes('invalid session identifier');
  }
  assert('createSessionToken: rejects empty sid', threwOnInvalidSid);

  let threwOnInvalidCid = false;
  try {
    createSessionToken(
      { sid: MOCK_SESSION_ID, cid: 'not-a-valid-uuid', aid: MOCK_AGENCY_ID, ori: MOCK_ORIGIN, now },
      validConfig
    );
  } catch (err) {
    threwOnInvalidCid = err instanceof Error && err.message.includes('invalid session identifier');
  }
  assert('createSessionToken: rejects non-UUID cid', threwOnInvalidCid);

  let threwOnInvalidAid = false;
  try {
    createSessionToken(
      { sid: MOCK_SESSION_ID, cid: MOCK_CONV_ID, aid: 'not-a-valid-uuid', ori: MOCK_ORIGIN, now },
      validConfig
    );
  } catch (err) {
    threwOnInvalidAid = err instanceof Error && err.message.includes('invalid session identifier');
  }
  assert('createSessionToken: rejects non-UUID aid', threwOnInvalidAid);

  let threwOnInvalidOri = false;
  try {
    createSessionToken(
      { sid: MOCK_SESSION_ID, cid: MOCK_CONV_ID, aid: MOCK_AGENCY_ID, ori: '', now },
      validConfig
    );
  } catch (err) {
    threwOnInvalidOri = err instanceof Error && err.message.includes('invalid session identifier');
  }
  assert('createSessionToken: rejects empty ori', threwOnInvalidOri);
}

// createSessionToken throws when sat is too old (session fully consumed)
{
  let threwOnExhaustedSession = false;
  try {
    createSessionToken(
      {
        sid: MOCK_SESSION_ID,
        cid: MOCK_CONV_ID,
        aid: MOCK_AGENCY_ID,
        ori: MOCK_ORIGIN,
        sat: now - MAX_SESSION_LIFETIME_MS - 1000, // sat exhausted: exp would be <= iat
        now,
      },
      validConfig
    );
  } catch (err) {
    threwOnExhaustedSession =
      err instanceof Error && err.message.includes('absolute session lifetime has been fully consumed');
  }
  assert('Timing: createSessionToken throws when session lifetime is fully consumed', threwOnExhaustedSession);
}

// renewSessionToken throws when session is beyond the 12h ceiling
{
  const basePayload3: SessionTokenPayload = {
    v: 1,
    kid: 'k1',
    aud: TOKEN_AUDIENCE,
    pur: TOKEN_PURPOSE,
    sid: MOCK_SESSION_ID,
    cid: MOCK_CONV_ID,
    aid: MOCK_AGENCY_ID,
    ori: MOCK_ORIGIN,
    sat: now - MAX_SESSION_LIFETIME_MS - 1000, // sat exhausted
    iat: now - 3600_000,
    exp: now - 1000, // already expired
  };

  let threwOnExhaustedRenewal = false;
  try {
    renewSessionToken(basePayload3, validConfig, now);
  } catch (err) {
    threwOnExhaustedRenewal =
      err instanceof Error && err.message.includes('Cannot renew session token');
  }
  assert('Timing: renewSessionToken throws when absolute session lifetime is consumed', threwOnExhaustedRenewal);
}

// Verification: expired token is still rejected (expiry check itself)
{
  const expiredPayload: SessionTokenPayload = (() => {
    const t = createSessionToken(
      { sid: MOCK_SESSION_ID, cid: MOCK_CONV_ID, aid: MOCK_AGENCY_ID, ori: MOCK_ORIGIN, now },
      validConfig
    );
    const [p] = t.split('.');
    return JSON.parse(Buffer.from(p, 'base64url').toString('utf8')) as SessionTokenPayload;
  })();

  const expiredResult = verifySessionToken(
    token,
    { expectedAid: MOCK_AGENCY_ID, expectedOri: MOCK_ORIGIN, now: expiredPayload.exp + 1000 },
    validConfig
  );
  assert('Timing: expired token is rejected at verification', !expiredResult.valid);
}

// Absolute session ceiling: now >= sat + 12h rejects even a structurally valid token
{
  // Token issued at now=0, now we verify at sat+12h+1ms
  const pastNow = now - MAX_SESSION_LIFETIME_MS - 2000;
  const pastToken = createSessionToken(
    { sid: MOCK_SESSION_ID, cid: MOCK_CONV_ID, aid: MOCK_AGENCY_ID, ori: MOCK_ORIGIN, now: pastNow },
    validConfig
  );
  // Verify at a time past the 12h absolute ceiling
  const pastVerify = verifySessionToken(
    pastToken,
    {
      expectedAid: MOCK_AGENCY_ID,
      expectedOri: MOCK_ORIGIN,
      now: pastNow + MAX_SESSION_LIFETIME_MS + 1000,
    },
    validConfig
  );
  assert('Timing: verification rejects token when now >= sat + 12h', !pastVerify.valid);
}

// ============================================================================
// SECTION 4: CANONICAL ORIGIN PARSING & CORS
// ============================================================================

console.log('\n=== 4. CANONICAL ORIGIN PARSING & CORS ===');

// Valid origins
const valid1 = parseCanonicalOrigin('https://summitrealty.com');
assert('Origin: parses canonical https origin', valid1.isValid && valid1.canonicalOrigin === 'https://summitrealty.com');

const validPort = parseCanonicalOrigin('http://localhost:3000');
assert('Origin: preserves non-default port', validPort.isValid && validPort.canonicalOrigin === 'http://localhost:3000');

const defaultPort = parseCanonicalOrigin('https://summitrealty.com:443');
assert('Origin: strips default port 443', defaultPort.isValid && defaultPort.canonicalOrigin === 'https://summitrealty.com');

const defaultPortHttp = parseCanonicalOrigin('http://summitrealty.com:80');
assert('Origin: strips default port 80', defaultPortHttp.isValid && defaultPortHttp.canonicalOrigin === 'http://summitrealty.com');

const upperOrigin = parseCanonicalOrigin('HTTPS://SUMMITREALTY.COM');
assert('Origin: normalizes to lowercase', upperOrigin.isValid && upperOrigin.canonicalOrigin === 'https://summitrealty.com');

// Invalid / rejected origins
assert('Origin Rejection: null origin rejected', !parseCanonicalOrigin('null').isValid);
assert('Origin Rejection: empty origin rejected', !parseCanonicalOrigin('').isValid);
assert('Origin Rejection: about:blank rejected', !parseCanonicalOrigin('about:blank').isValid);
assert('Origin Rejection: data: origin rejected', !parseCanonicalOrigin('data:text/html,test').isValid);
assert('Origin Rejection: credentials rejected', !parseCanonicalOrigin('https://user:pass@summitrealty.com').isValid);
assert('Origin Rejection: path rejected', !parseCanonicalOrigin('https://summitrealty.com/listings').isValid);
assert('Origin Rejection: query parameter rejected', !parseCanonicalOrigin('https://summitrealty.com?search=dubai').isValid);
assert('Origin Rejection: hash fragment rejected', !parseCanonicalOrigin('https://summitrealty.com#contact').isValid);
assert('Origin Rejection: ftp protocol rejected', !parseCanonicalOrigin('ftp://summitrealty.com').isValid);

// CORS headers
const preflightHeaders = buildCorsPreflightHeaders('https://summitrealty.com');
assert('CORS Preflight: contains Access-Control-Allow-Origin', preflightHeaders['Access-Control-Allow-Origin'] === 'https://summitrealty.com');
assert('CORS Preflight: allows only POST, OPTIONS', preflightHeaders['Access-Control-Allow-Methods'] === CORS_ALLOWED_METHODS);
assert('CORS Preflight: allows minimal headers', preflightHeaders['Access-Control-Allow-Headers'] === CORS_ALLOWED_HEADERS);
assert('CORS Preflight: includes 86400 max age', preflightHeaders['Access-Control-Max-Age'] === '86400');
assert('CORS Preflight: includes Vary Origin', preflightHeaders['Vary'] === 'Origin');

const responseHeaders = buildCorsResponseHeaders('https://summitrealty.com');
assert('CORS Response: includes Access-Control-Allow-Origin', responseHeaders['Access-Control-Allow-Origin'] === 'https://summitrealty.com');
assert('CORS Response: includes Vary Origin', responseHeaders['Vary'] === 'Origin');

const disallowedHeaders = buildDisallowedCorsHeaders();
assert('CORS Disallowed: omits Access-Control-Allow-Origin', disallowedHeaders['Access-Control-Allow-Origin'] === undefined);

// ============================================================================
// SECTION 5: IN-MEMORY RATE LIMITER
// ============================================================================

console.log('\n=== 5. IN-MEMORY RATE LIMITER ===');

await assertAsync('RateLimiter: sliding window enforces limit and resets', async () => {
  const limiter = new InMemoryRateLimiter();
  const testKey = 'test_ip_192.0.2.1';

  // Allow 3 requests in a 1-second window
  const r1 = await limiter.checkLimit({ key: testKey, limit: 3, windowSeconds: 1 });
  assert('  r1: allowed', r1.allowed && r1.remaining === 2);

  const r2 = await limiter.checkLimit({ key: testKey, limit: 3, windowSeconds: 1 });
  assert('  r2: allowed', r2.allowed && r2.remaining === 1);

  const r3 = await limiter.checkLimit({ key: testKey, limit: 3, windowSeconds: 1 });
  assert('  r3: allowed', r3.allowed && r3.remaining === 0);

  // 4th request exceeds limit
  const r4 = await limiter.checkLimit({ key: testKey, limit: 3, windowSeconds: 1 });
  assert('  r4: blocked', !r4.allowed && r4.remaining === 0);
  assert('  r4: reports retryAfterMs', (r4.retryAfterMs ?? 0) > 0);

  // Wait for window to expire
  await new Promise((resolve) => setTimeout(resolve, 1100));

  const r5 = await limiter.checkLimit({ key: testKey, limit: 3, windowSeconds: 1 });
  assert('  r5: allowed after window expires', r5.allowed && r5.remaining === 2);
});

// Production Guard: throws error unconditionally if NODE_ENV === 'production'
let threwProductionGuard = false;
const originalEnv = process.env.NODE_ENV;
try {
  (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
  new InMemoryRateLimiter();
} catch (err) {
  threwProductionGuard = (err as Error).message.includes('Security Violation');
} finally {
  (process.env as Record<string, string | undefined>).NODE_ENV = originalEnv;
}
assert('RateLimiter: unconditionally rejects instantiation in production environment', threwProductionGuard);

// ============================================================================
// SUMMARY
// ============================================================================

const total = passed + failed;
console.log('\n' + '='.repeat(60));
console.log(`  Phase 1 Security Tests: ${total}  |  Passed: ${passed}  |  Failed: ${failed}`);
console.log('='.repeat(60));

if (failed > 0) {
  console.log('\nFailed tests:');
  for (const e of errors) console.log(`  ${e}`);
  process.exit(1);
}

