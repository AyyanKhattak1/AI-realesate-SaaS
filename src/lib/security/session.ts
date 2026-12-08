/**
 * UqabAI Real Estate AI Assistant - Cryptographic Session Token Management
 *
 * Implements versioned HMAC-SHA256 session tokens with strict timing-safe verification,
 * rolling renewal, and multi-key rotation support.
 *
 * SECURITY INVARIANTS:
 * 1. Cryptographically binds (sid, cid, aid, ori, sat, iat, exp, kid, v, aud, pur).
 * 2. Token signatures are verified using constant-time comparison (crypto.timingSafeEqual).
 * 3. Supports accepted older keys for verification while signing strictly with the active key.
 * 4. Token lifetime is bounded by a 2-hour sliding window, 15-minute renewal threshold,
 *    and a strict 12-hour absolute session ceiling (measured from sat).
 * 5. Tokens and signing secrets are never logged.
 */

import crypto from 'node:crypto';
import { z } from 'zod';
import type { SessionSigningConfig } from '../env.ts';
import { isValidKeyMaterial, decodeKeyMaterial } from '../env.ts';

export const TOKEN_VERSION = 1;
export const TOKEN_AUDIENCE = 'uqab:widget:chat' as const;
export const TOKEN_PURPOSE = 'session' as const;
export const TOKEN_MAX_SIZE = 1024; // 1 KB max token length
export const TOKEN_LIFETIME_MS = 2 * 60 * 60 * 1000; // 2 hours rolling lifetime
export const RENEWAL_THRESHOLD_MS = 15 * 60 * 1000; // 15 minutes before eligible for renewal
export const MAX_SESSION_LIFETIME_MS = 12 * 60 * 60 * 1000; // 12 hours absolute maximum

export interface SessionTokenPayload {
  v: 1;
  kid: string;
  aud: 'uqab:widget:chat';
  pur: 'session';
  sid: string;
  cid: string;
  aid: string;
  ori: string;
  sat: number;
  iat: number;
  exp: number;
}

export const sessionTokenPayloadSchema = z
  .object({
    v: z.literal(1),
    kid: z.string().min(1).max(64),
    aud: z.literal(TOKEN_AUDIENCE),
    pur: z.literal(TOKEN_PURPOSE),
    sid: z.string().min(1).max(128),
    cid: z.string().uuid(),
    aid: z.string().uuid(),
    ori: z.string().min(1).max(500),
    sat: z.number().int().positive(),
    iat: z.number().int().positive(),
    exp: z.number().int().positive(),
  })
  .refine((d) => d.sat <= d.iat, {
    message: 'Session anchor time (sat) cannot be in the future relative to issuance time (iat)',
  })
  .refine((d) => d.iat < d.exp, {
    message: 'Expiration time (exp) must be strictly after issuance time (iat)',
  });

export interface CreateSessionTokenParams {
  sid: string;
  cid: string;
  aid: string;
  ori: string;
  sat?: number;
  now?: number;
}

export interface VerifySessionTokenParams {
  expectedAid: string;
  expectedOri: string;
  expectedSid?: string;
  now?: number;
}

export type SessionVerificationResult =
  | { valid: true; payload: SessionTokenPayload }
  | { valid: false; reason: string };

function getKeyBuffer(keyMaterial: string): Buffer {
  const buf = decodeKeyMaterial(keyMaterial);
  if (!buf) {
    throw new Error('Invalid signing key: unable to decode key material with at least 32 bytes.');
  }
  return buf;
}

function computeHmac(payloadBase64Url: string, keyMaterial: string): Buffer {
  const keyBuf = getKeyBuffer(keyMaterial);
  return crypto.createHmac('sha256', keyBuf).update(payloadBase64Url).digest();
}

/**
 * Creates a cryptographically signed HMAC-SHA256 session token.
 *
 * Validates all session identifiers, timestamps, and structural timing invariants
 * BEFORE generating the HMAC signature.
 */
export function createSessionToken(
  params: CreateSessionTokenParams,
  config: SessionSigningConfig
): string {
  const { sid, cid, aid, ori } = params;
  const now = params.now ?? Date.now();
  const sat = params.sat ?? now;
  const iat = now;

  // 1. Timestamp validation: now and sat must be positive integers
  if (typeof now !== 'number' || !Number.isFinite(now) || !Number.isInteger(now) || now <= 0) {
    throw new Error('Cannot create session token: issuance timestamp (now) must be a positive integer.');
  }

  if (typeof sat !== 'number' || !Number.isFinite(sat) || !Number.isInteger(sat) || sat <= 0) {
    throw new Error('Cannot create session token: session anchor timestamp (sat) must be a positive integer.');
  }

  // 2. Explicitly reject sat > now (session anchor in the future relative to issuance)
  if (sat > now) {
    throw new Error(
      'Cannot create session token: session anchor time (sat) cannot be in the future relative to issuance time (iat).'
    );
  }

  // 3. Absolute session ceiling: now must be strictly less than sat + MAX_SESSION_LIFETIME_MS
  if (now >= sat + MAX_SESSION_LIFETIME_MS) {
    throw new Error(
      'Cannot create session token: absolute session lifetime has been fully consumed. ' +
      'The session anchor (sat) is too old to issue a token with a valid expiration.'
    );
  }

  const exp = Math.min(now + TOKEN_LIFETIME_MS, sat + MAX_SESSION_LIFETIME_MS);

  // 4. Structural timing rules matching verification expectations
  // exp must be strictly after iat
  if (exp <= iat) {
    throw new Error(
      'Cannot create session token: token expiration time must be strictly after issuance time.'
    );
  }

  // Token lifetime must not exceed TOKEN_LIFETIME_MS
  if (exp - iat > TOKEN_LIFETIME_MS) {
    throw new Error(
      'Cannot create session token: token lifetime exceeds maximum allowed duration.'
    );
  }

  // exp must not exceed sat + MAX_SESSION_LIFETIME_MS
  if (exp > sat + MAX_SESSION_LIFETIME_MS) {
    throw new Error(
      'Cannot create session token: token expiration exceeds absolute session lifetime ceiling.'
    );
  }

  // 5. Active signing key validation
  const activeKey = config.keys[config.activeKid];
  if (!activeKey || !isValidKeyMaterial(activeKey)) {
    throw new Error(
      `Active signing key '${config.activeKid}' is not configured or has insufficient entropy.`
    );
  }

  // 6. Identifier and payload schema validation
  const payload: SessionTokenPayload = {
    v: TOKEN_VERSION,
    kid: config.activeKid,
    aud: TOKEN_AUDIENCE,
    pur: TOKEN_PURPOSE,
    sid,
    cid,
    aid,
    ori,
    sat,
    iat,
    exp,
  };

  const parsedPayload = sessionTokenPayloadSchema.safeParse(payload);
  if (!parsedPayload.success) {
    const firstIssue = parsedPayload.error.issues[0];
    throw new Error(
      `Cannot create session token: invalid session identifier or payload (${firstIssue?.path.join('.')}: ${firstIssue?.message})`
    );
  }

  const payloadJson = JSON.stringify(payload);
  const payloadBase64Url = Buffer.from(payloadJson, 'utf8').toString('base64url');
  const signatureBuf = computeHmac(payloadBase64Url, activeKey);
  const signatureBase64Url = signatureBuf.toString('base64url');

  const token = `${payloadBase64Url}.${signatureBase64Url}`;
  if (token.length > TOKEN_MAX_SIZE) {
    throw new Error(`Generated session token exceeds maximum size of ${TOKEN_MAX_SIZE} bytes.`);
  }

  return token;
}

/**
 * Verifies an HMAC-SHA256 session token strictly.
 */
export function verifySessionToken(
  token: string,
  expected: VerifySessionTokenParams,
  config: SessionSigningConfig
): SessionVerificationResult {
  if (!token || typeof token !== 'string') {
    return { valid: false, reason: 'Session token is missing or not a string' };
  }

  if (token.length > TOKEN_MAX_SIZE || token.length < 10) {
    return { valid: false, reason: 'Session token size is invalid' };
  }

  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { valid: false, reason: 'Malformed session token structure' };
  }

  const [payloadBase64Url, signatureBase64Url] = parts;

  // Strict base64url character set validation
  if (!/^[A-Za-z0-9_-]+$/.test(payloadBase64Url) || !/^[A-Za-z0-9_-]+$/.test(signatureBase64Url)) {
    return { valid: false, reason: 'Session token contains invalid base64url characters' };
  }

  let rawPayload: unknown;
  try {
    const payloadJson = Buffer.from(payloadBase64Url, 'base64url').toString('utf8');
    rawPayload = JSON.parse(payloadJson);
  } catch {
    return { valid: false, reason: 'Unable to parse session token payload JSON' };
  }

  const parsedPayload = sessionTokenPayloadSchema.safeParse(rawPayload);
  if (!parsedPayload.success) {
    return { valid: false, reason: `Invalid payload schema: ${parsedPayload.error.issues[0]?.message}` };
  }

  const payload = parsedPayload.data;

  // Key lookup: support accepted historical keys for rotation
  const signingKey = config.keys[payload.kid];
  if (!signingKey || !isValidKeyMaterial(signingKey)) {
    return { valid: false, reason: `Token key ID '${payload.kid}' is unknown, retired, or invalid` };
  }

  // Constant-time signature comparison
  const expectedSigBuf = computeHmac(payloadBase64Url, signingKey);
  let actualSigBuf: Buffer;
  try {
    actualSigBuf = Buffer.from(signatureBase64Url, 'base64url');
  } catch {
    return { valid: false, reason: 'Unable to decode signature base64url' };
  }

  if (actualSigBuf.length !== expectedSigBuf.length || expectedSigBuf.length !== 32) {
    return { valid: false, reason: 'Signature buffer length mismatch' };
  }

  if (!crypto.timingSafeEqual(expectedSigBuf, actualSigBuf)) {
    return { valid: false, reason: 'Invalid HMAC signature' };
  }

  // Timestamp and expiration structural integrity checks
  const now = expected.now ?? Date.now();

  // exp must be strictly after iat (enforced by schema, but double-check post-signature)
  if (payload.exp <= payload.iat) {
    return { valid: false, reason: 'Token expiration is not strictly after issuance time' };
  }

  // Token lifetime must not exceed TOKEN_LIFETIME_MS (2 hours)
  if (payload.exp - payload.iat > TOKEN_LIFETIME_MS) {
    return { valid: false, reason: 'Token lifetime exceeds maximum allowed duration' };
  }

  // Absolute session ceiling: exp must not extend beyond sat + MAX_SESSION_LIFETIME_MS
  if (payload.exp > payload.sat + MAX_SESSION_LIFETIME_MS) {
    return { valid: false, reason: 'Token expiration exceeds absolute session lifetime ceiling' };
  }

  // Current time must be before token expiration
  if (now >= payload.exp) {
    return { valid: false, reason: 'Session token has expired' };
  }

  // Clock drift tolerance (max 60 seconds in the future)
  if (payload.iat > now + 60000) {
    return { valid: false, reason: 'Session token was issued in the future' };
  }

  // Absolute session ceiling enforcement against current time (12 hours from sat)
  if (now >= payload.sat + MAX_SESSION_LIFETIME_MS) {
    return { valid: false, reason: 'Maximum absolute session lifetime (12h) has been exceeded' };
  }

  // Context bindings
  if (payload.aid !== expected.expectedAid) {
    return { valid: false, reason: 'Session token agency ID mismatch' };
  }

  if (payload.ori !== expected.expectedOri) {
    return { valid: false, reason: 'Session token Origin mismatch' };
  }

  if (expected.expectedSid && payload.sid !== expected.expectedSid) {
    return { valid: false, reason: 'Session token session ID mismatch' };
  }

  return { valid: true, payload };
}

/**
 * Checks whether an active, valid token has reached the rolling renewal threshold.
 */
export function shouldRenewSessionToken(payload: SessionTokenPayload, now = Date.now()): boolean {
  const isPastRenewalThreshold = now - payload.iat >= RENEWAL_THRESHOLD_MS;
  const isBeforeAbsoluteCap = now + 60000 < payload.sat + MAX_SESSION_LIFETIME_MS;
  return isPastRenewalThreshold && isBeforeAbsoluteCap;
}

/**
 * Renews an existing session token, preserving the session anchor time (sat)
 * while refreshing issuance and expiration times with the active key.
 *
 * Throws if the session's absolute lifetime has been fully consumed and
 * no valid token can be issued.
 */
export function renewSessionToken(
  payload: SessionTokenPayload,
  config: SessionSigningConfig,
  now = Date.now()
): string {
  // Pre-check: if sat + MAX_SESSION_LIFETIME_MS <= now, createSessionToken will
  // throw because exp <= iat. Provide a clear renewal-specific error message.
  if (payload.sat + MAX_SESSION_LIFETIME_MS <= now) {
    throw new Error(
      'Cannot renew session token: the absolute session lifetime (12h) has been fully consumed. ' +
      'A new session must be established.'
    );
  }

  return createSessionToken(
    {
      sid: payload.sid,
      cid: payload.cid,
      aid: payload.aid,
      ori: payload.ori,
      sat: payload.sat, // Preserve original session creation anchor
      now,
    },
    config
  );
}
