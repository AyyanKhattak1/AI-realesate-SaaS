/**
 * UqabAI Real Estate AI Assistant - Tenant Credential Vault
 *
 * Implements AES-256-GCM authenticated encryption for agency integration credentials.
 *
 * SECURITY INVARIANTS:
 * 1. Server-only module — never imported in browser or client components.
 * 2. Each encryption uses a fresh cryptographically random 12-byte IV.
 * 3. The GCM authentication tag is always verified before returning any plaintext.
 * 4. Additional authenticated data (AAD) cryptographically binds ciphertext to:
 *      - agencyId (tenant isolation — cross-agency decryption fails at the tag level)
 *      - integrationType (purpose binding — wrong-slot decryption fails at the tag level)
 * 5. Ciphertext is stored as a versioned JSON envelope that carries all metadata
 *    needed for future key rotation without re-encryption on every read.
 * 6. Plaintext, keys, IV, and GCM tags are never logged.
 * 7. All errors collapse to typed discriminated-union results — no internal detail leaks.
 * 8. No fallback keys, no hardcoded secrets, no insecure defaults.
 * 9. Keys must decode to EXACTLY 32 bytes. Keys longer than 32 bytes are REJECTED,
 *    not silently truncated, so that the stored key string unambiguously maps to the
 *    effective key material used in the AES-256 key schedule.
 *
 * KEY ROTATION — CURRENT LIMITATION:
 * The environment supports a single active key (TENANT_VAULT_ENCRYPTION_KEY) plus a
 * single version tag (TENANT_VAULT_KEY_VERSION). Multi-key rotation requires the caller
 * to build a key map (Record<string, string>) and pass it to resolveKeyForVersion()
 * before calling decryptCredential(). There is no env-level multi-key configuration
 * analogous to SESSION_SIGNING_KEYS. This is an intentional design choice for the
 * current milestone — full key rotation support is tracked as a future enhancement.
 */

import 'server-only';

import crypto from 'node:crypto';
import { decodeKeyMaterial } from '../env.ts';
import type { IntegrationType } from '../../types/database.ts';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** AES-256-GCM uses a 12-byte IV (96 bits) — the NIST-recommended nonce length. */
const IV_BYTES = 12;

/** AES-256-GCM authentication tag length (16 bytes = 128-bit tag). */
const TAG_BYTES = 16;

/** Required key size for AES-256. */
const KEY_BYTES = 32;

/** Current envelope schema version. Increment when the envelope format changes. */
const ENVELOPE_VERSION = 1 as const;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type VaultOperationResult<T> =
  | { success: true; data: T }
  | { success: false; error: VaultError };

export type VaultError =
  | 'MISSING_KEY'
  | 'INVALID_KEY'
  | 'INVALID_KEY_VERSION'
  | 'UNSUPPORTED_ENVELOPE_VERSION'
  | 'MALFORMED_CIPHERTEXT'
  | 'AUTHENTICATION_FAILED'
  | 'INTERNAL_ERROR';

/** Serialized form stored in `integrations.credentials_encrypted`. */
interface CredentialEnvelope {
  /** Schema version — must be 1. Future formats increment this. */
  v: 1;
  /** Encryption key version tag, e.g. 'v1'. Matches TENANT_VAULT_KEY_VERSION. */
  kid: string;
  /** Base64-encoded 12-byte AES-GCM IV. */
  iv: string;
  /** Base64-encoded GCM authentication tag (16 bytes). */
  tag: string;
  /** Base64-encoded ciphertext bytes. */
  ciphertext: string;
}

export interface VaultContext {
  /** Agency UUID — becomes part of AAD, cryptographically binds ciphertext to this tenant. */
  agencyId: string;
  /** Integration type — becomes part of AAD, cryptographically binds ciphertext to this slot. */
  integrationType: IntegrationType;
}

// ---------------------------------------------------------------------------
// Key resolution
// ---------------------------------------------------------------------------

/**
 * Decodes a raw TENANT_VAULT_ENCRYPTION_KEY string into exactly a 32-byte Buffer.
 * Uses the shared `decodeKeyMaterial()` logic (supports hex:, base64:, utf8: prefixes).
 *
 * Returns null if the key is missing, malformed, below 32 bytes, OR ABOVE 32 bytes.
 *
 * Keys longer than 32 bytes are REJECTED rather than silently truncated.
 * Silent truncation would mean an operator who supplies a 48-byte key believes all 48
 * bytes contribute to the key schedule, when in fact only the first 32 do — a
 * misleading mismatch between the stored key and the effective key material.
 * Requiring exactly 32 bytes forces the caller to encode the key unambiguously.
 */
function resolveKeyBuffer(rawKey: string | undefined | null): Buffer | null {
  if (!rawKey || typeof rawKey !== 'string') return null;
  const buf = decodeKeyMaterial(rawKey);
  if (!buf || buf.length !== KEY_BYTES) return null; // must be exactly 32 bytes
  return buf;
}

// ---------------------------------------------------------------------------
// AAD construction
// ---------------------------------------------------------------------------

/**
 * Builds the Additional Authenticated Data (AAD) string for GCM.
 * The AAD is deterministic (same context → same AAD) and is never stored.
 * Any decryption attempt with a different agencyId or integrationType will
 * fail the GCM tag verification, producing AUTHENTICATION_FAILED.
 */
function buildAad(context: VaultContext): Buffer {
  // Canonical AAD: "uqab:v1:agency:<agencyId>:integration:<integrationType>"
  const aad = `uqab:v1:agency:${context.agencyId}:integration:${context.integrationType}`;
  return Buffer.from(aad, 'utf8');
}

// ---------------------------------------------------------------------------
// Encrypt
// ---------------------------------------------------------------------------

/**
 * Encrypts a plaintext credential string with AES-256-GCM.
 *
 * @param plaintext       - Credential JSON or token string to encrypt.
 * @param context         - Tenant/integration binding for AAD.
 * @param rawKey          - TENANT_VAULT_ENCRYPTION_KEY value from env.
 * @param keyVersion      - TENANT_VAULT_KEY_VERSION tag (stored in envelope, e.g. 'v1').
 * @returns               - JSON envelope string on success, or a typed error.
 *
 * Security properties:
 * - Fresh IV per call → different ciphertext on every invocation of the same plaintext.
 * - AAD binds ciphertext to agencyId + integrationType.
 * - GCM tag is embedded in the envelope for integrity verification on decryption.
 */
export function encryptCredential(
  plaintext: string,
  context: VaultContext,
  rawKey: string | undefined | null,
  keyVersion: string
): VaultOperationResult<string> {
  if (!rawKey) return { success: false, error: 'MISSING_KEY' };

  const keyBuf = resolveKeyBuffer(rawKey);
  if (!keyBuf) return { success: false, error: 'INVALID_KEY' };

  if (!keyVersion || typeof keyVersion !== 'string' || keyVersion.trim().length === 0) {
    return { success: false, error: 'INVALID_KEY_VERSION' };
  }

  try {
    const iv = crypto.randomBytes(IV_BYTES);
    const aad = buildAad(context);

    const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv);
    cipher.setAAD(aad);

    const ciphertextBuf = Buffer.concat([
      cipher.update(Buffer.from(plaintext, 'utf8')),
      cipher.final(),
    ]);

    const tag = cipher.getAuthTag();
    if (tag.length !== TAG_BYTES) {
      return { success: false, error: 'INTERNAL_ERROR' };
    }

    const envelope: CredentialEnvelope = {
      v: ENVELOPE_VERSION,
      kid: keyVersion.trim(),
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ciphertext: ciphertextBuf.toString('base64'),
    };

    return { success: true, data: JSON.stringify(envelope) };
  } catch {
    return { success: false, error: 'INTERNAL_ERROR' };
  }
}

// ---------------------------------------------------------------------------
// Decrypt
// ---------------------------------------------------------------------------

/**
 * Decrypts an encrypted credential envelope with AES-256-GCM.
 *
 * @param envelopeJson   - The stored `credentials_encrypted` column value.
 * @param context        - Must exactly match the context used at encryption time.
 * @param rawKey         - TENANT_VAULT_ENCRYPTION_KEY for the key version in the envelope.
 * @returns              - Plaintext string on success, or a typed error.
 *
 * Security properties:
 * - GCM authentication tag is verified before ANY plaintext is returned.
 * - Incorrect agencyId or integrationType → AUTHENTICATION_FAILED (not a helpful error).
 * - Tampered ciphertext or tag → AUTHENTICATION_FAILED.
 * - Wrong key → AUTHENTICATION_FAILED.
 * - Callers should supply the correct key for the `kid` in the envelope.
 *   Future key rotation: resolve key by envelope.kid from a key map before calling.
 */
export function decryptCredential(
  envelopeJson: string,
  context: VaultContext,
  rawKey: string | undefined | null
): VaultOperationResult<string> {
  if (!rawKey) return { success: false, error: 'MISSING_KEY' };

  const keyBuf = resolveKeyBuffer(rawKey);
  if (!keyBuf) return { success: false, error: 'INVALID_KEY' };

  // Parse envelope
  let parsed: unknown;
  try {
    parsed = JSON.parse(envelopeJson);
  } catch {
    return { success: false, error: 'MALFORMED_CIPHERTEXT' };
  }

  // Check structural shape first (version-agnostic) so we can distinguish
  // UNSUPPORTED_ENVELOPE_VERSION from MALFORMED_CIPHERTEXT.
  if (!hasEnvelopeShape(parsed)) {
    return { success: false, error: 'MALFORMED_CIPHERTEXT' };
  }

  if (parsed.v !== ENVELOPE_VERSION) {
    return { success: false, error: 'UNSUPPORTED_ENVELOPE_VERSION' };
  }

  // Now we know v === ENVELOPE_VERSION — apply the strict type guard.
  if (!isCredentialEnvelope(parsed)) {
    return { success: false, error: 'MALFORMED_CIPHERTEXT' };
  }

  const envelope = parsed;

  // Decode base64 fields
  let iv: Buffer;
  let tag: Buffer;
  let ciphertext: Buffer;
  try {
    iv = Buffer.from(envelope.iv, 'base64');
    tag = Buffer.from(envelope.tag, 'base64');
    ciphertext = Buffer.from(envelope.ciphertext, 'base64');
  } catch {
    return { success: false, error: 'MALFORMED_CIPHERTEXT' };
  }

  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    return { success: false, error: 'MALFORMED_CIPHERTEXT' };
  }

  // Decrypt — GCM tag check is atomic; any tampering throws
  try {
    const aad = buildAad(context);
    const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);

    const plaintext = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]);

    return { success: true, data: plaintext.toString('utf8') };
  } catch {
    // GCM tag verification failure, wrong key, or corrupted IV/ciphertext
    // all collapse to the same error to prevent oracle attacks.
    return { success: false, error: 'AUTHENTICATION_FAILED' };
  }
}

// ---------------------------------------------------------------------------
// Type guards
// ---------------------------------------------------------------------------

/**
 * Loose structural guard: checks field presence and types but NOT the version number.
 * Used to distinguish UNSUPPORTED_ENVELOPE_VERSION from MALFORMED_CIPHERTEXT.
 *
 * Note: `ciphertext` may be empty (zero-length plaintext produces empty ciphertext).
 * `kid` must be a non-empty, non-whitespace string capped at 64 chars to prevent
 * crafted envelopes with arbitrarily large `kid` values reaching key-lookup code.
 */
function hasEnvelopeShape(value: unknown): value is { v: unknown; kid: string; iv: string; tag: string; ciphertext: string } {
  if (typeof value !== 'object' || value === null) return false;
  const e = value as Record<string, unknown>;
  return (
    'v' in e &&
    typeof e['kid'] === 'string' && e['kid'].trim().length > 0 && e['kid'].length <= 64 &&
    typeof e['iv'] === 'string' && e['iv'].length > 0 &&
    typeof e['tag'] === 'string' && e['tag'].length > 0 &&
    typeof e['ciphertext'] === 'string'
    // ciphertext.length may be 0 for empty plaintext — that is valid
  );
}

function isCredentialEnvelope(value: unknown): value is CredentialEnvelope {
  return hasEnvelopeShape(value) && value.v === ENVELOPE_VERSION;
}

// ---------------------------------------------------------------------------
// Key rotation helper
// ---------------------------------------------------------------------------

/**
 * Returns the key material from a versioned key map for the given key version.
 * Intended for future multi-key rotation: callers maintain a Record<string, string>
 * keyed by version tag (e.g. { 'v1': 'hex:...', 'v2': 'hex:...' }).
 *
 * Usage:
 *   const keyForEnvelope = resolveKeyForVersion(keyMap, envelope.kid);
 *   const result = decryptCredential(envelopeJson, context, keyForEnvelope);
 */
export function resolveKeyForVersion(
  keyMap: Record<string, string>,
  version: string
): string | null {
  return keyMap[version] ?? null;
}
