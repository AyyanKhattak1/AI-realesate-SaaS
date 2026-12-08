import crypto from 'node:crypto';
import { z } from 'zod';
import type { SessionSigningConfig } from '../env.ts';
import { decodeKeyMaterial } from '../env.ts';
import { MAX_SESSION_LIFETIME_MS } from './session.ts';

function hashEmbedToken(embedToken: string): string {
  return crypto.createHash('sha256').update(embedToken, 'utf8').digest('hex');
}

const assertionSchema = z.object({
  v: z.literal(1),
  kid: z.string().min(1).max(64),
  tokenHash: z.string().regex(/^[a-f0-9]{64}$/),
  origin: z.string().min(1).max(512),
  iat: z.number().int().positive(),
  exp: z.number().int().positive(),
}).strict();

/** Creates a server-signed parent-origin candidate for the hosted iframe. */
export function createWidgetOriginAssertion(
  embedToken: string,
  origin: string,
  config: SessionSigningConfig,
  now = Date.now(),
): string {
  const activeKey = config.keys[config.activeKid];
  const key = activeKey ? decodeKeyMaterial(activeKey) : null;
  if (!key || !Number.isSafeInteger(now) || now <= 0) throw new Error('Widget origin signing is unavailable.');

  const payload = assertionSchema.parse({
    v: 1,
    kid: config.activeKid,
    tokenHash: hashEmbedToken(embedToken),
    origin,
    iat: now,
    exp: now + MAX_SESSION_LIFETIME_MS,
  });
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = crypto.createHmac('sha256', key).update(encoded, 'utf8').digest('base64url');
  return `${encoded}.${signature}`;
}

/** Verifies signature, token binding, origin binding, and bounded assertion lifetime. */
export function verifyWidgetOriginAssertion(
  assertion: string,
  embedToken: string,
  origin: string,
  config: SessionSigningConfig,
  now = Date.now(),
): boolean {
  if (typeof assertion !== 'string' || assertion.length > 2048 || !Number.isSafeInteger(now)) return false;
  const parts = assertion.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return false;

  let rawPayload: unknown;
  try {
    rawPayload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as unknown;
  } catch {
    return false;
  }
  const parsed = assertionSchema.safeParse(rawPayload);
  if (!parsed.success) return false;
  const payload = parsed.data;
  const keyText = config.keys[payload.kid];
  const key = keyText ? decodeKeyMaterial(keyText) : null;
  if (!key) return false;

  const expected = crypto.createHmac('sha256', key).update(parts[0], 'utf8').digest();
  let actual: Buffer;
  try { actual = Buffer.from(parts[1], 'base64url'); } catch { return false; }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return false;

  const tokenHash = Buffer.from(hashEmbedToken(embedToken), 'hex');
  const assertedTokenHash = Buffer.from(payload.tokenHash, 'hex');
  return tokenHash.length === assertedTokenHash.length &&
    crypto.timingSafeEqual(tokenHash, assertedTokenHash) &&
    payload.origin === origin &&
    payload.iat <= now + 60_000 &&
    payload.exp > now &&
    payload.exp > payload.iat &&
    payload.exp - payload.iat <= MAX_SESSION_LIFETIME_MS;
}
