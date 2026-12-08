/** AES-256-GCM for Central Registry agency database credential records. */
import 'server-only';

import crypto from 'node:crypto';
import { decodeKeyMaterial } from '../env.ts';
import type { TenantDatabaseCredentialKeyring } from './tenant-database-credential-key-source.ts';

const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const MAX_SECRET_BYTES = 16_384;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const VERSION = /^[A-Za-z0-9._-]{1,64}$/;

export type TenantDatabaseCredentialType = 'supabase_service_role_key' | 'postgres_password';
export interface TenantDatabaseCredentialContext {
  agencyId: string;
  credentialType: TenantDatabaseCredentialType;
  credentialId: string;
  recordVersion: number;
  encryptionKeyVersion: string;
}
export interface TenantDatabaseCredentialCiphertext {
  ciphertext: string;
  nonce: string;
  authenticationTag: string;
  encryptionKeyVersion: string;
}
export type TenantDatabaseCredentialVaultError = 'INVALID_INPUT' | 'MISSING_CONFIGURATION' | 'INVALID_CONFIGURATION' | 'MALFORMED_CIPHERTEXT' | 'AUTHENTICATION_FAILED' | 'INTERNAL_ERROR';
export type TenantDatabaseCredentialVaultResult<T> = { success: true; data: T } | { success: false; error: TenantDatabaseCredentialVaultError };

const fail = <T>(error: TenantDatabaseCredentialVaultError): TenantDatabaseCredentialVaultResult<T> => ({ success: false, error });

function isContext(value: unknown): value is TenantDatabaseCredentialContext {
  if (!value || typeof value !== 'object') return false;
  const context = value as Partial<TenantDatabaseCredentialContext>;
  return typeof context.agencyId === 'string' && UUID.test(context.agencyId) &&
    (context.credentialType === 'supabase_service_role_key' || context.credentialType === 'postgres_password') &&
    typeof context.credentialId === 'string' && UUID.test(context.credentialId) &&
    Number.isSafeInteger(context.recordVersion) && (context.recordVersion ?? 0) > 0 &&
    typeof context.encryptionKeyVersion === 'string' && VERSION.test(context.encryptionKeyVersion);
}

function getKey(keyring: TenantDatabaseCredentialKeyring | null | undefined, version: string): Buffer | null {
  if (!keyring || typeof keyring !== 'object' || !keyring.keys || typeof keyring.keys !== 'object') return null;
  const encoded = Object.hasOwn(keyring.keys, version) ? keyring.keys[version] : undefined;
  if (typeof encoded !== 'string') return null;
  const decoded = decodeKeyMaterial(encoded);
  return decoded?.length === KEY_BYTES ? decoded : null;
}

function aad(context: TenantDatabaseCredentialContext): Buffer {
  return Buffer.from(
    `uqab:v1:tenant-database:agency:${context.agencyId}:credential:${context.credentialId}:type:${context.credentialType}:record-version:${context.recordVersion}:key-version:${context.encryptionKeyVersion}`,
    'utf8',
  );
}

/** Encrypt using only the explicitly configured active key version. */
export function encryptTenantDatabaseCredential(
  plaintext: string,
  context: Omit<TenantDatabaseCredentialContext, 'encryptionKeyVersion'>,
  keyring: TenantDatabaseCredentialKeyring | null | undefined,
): TenantDatabaseCredentialVaultResult<TenantDatabaseCredentialCiphertext> {
  if (typeof plaintext !== 'string' || plaintext.length === 0 || Buffer.byteLength(plaintext, 'utf8') > MAX_SECRET_BYTES || !context) return fail('INVALID_INPUT');
  if (!keyring) return fail('MISSING_CONFIGURATION');
  if (typeof keyring.activeKeyVersion !== 'string' || !VERSION.test(keyring.activeKeyVersion)) return fail('INVALID_CONFIGURATION');
  const fullContext = { ...context, encryptionKeyVersion: keyring.activeKeyVersion };
  if (!isContext(fullContext)) return fail('INVALID_INPUT');
  const key = getKey(keyring, fullContext.encryptionKeyVersion);
  if (!key) return fail('INVALID_CONFIGURATION');
  try {
    const nonce = crypto.randomBytes(NONCE_BYTES);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(aad(fullContext));
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return { success: true, data: {
      ciphertext: `\\x${ciphertext.toString('hex')}`,
      nonce: `\\x${nonce.toString('hex')}`,
      authenticationTag: `\\x${cipher.getAuthTag().toString('hex')}`,
      encryptionKeyVersion: fullContext.encryptionKeyVersion,
    } };
  } catch { return fail('INTERNAL_ERROR'); }
}

function parseBytea(value: unknown, expectedLength?: number): Buffer | null {
  if (typeof value !== 'string' || !value.startsWith('\\x') || !/^(?:[0-9a-fA-F]{2})+$/.test(value.slice(2))) return null;
  const bytes = Buffer.from(value.slice(2), 'hex');
  if (bytes.length === 0 || (expectedLength !== undefined && bytes.length !== expectedLength)) return null;
  return bytes;
}

/** Decrypt a SQL BYTEA record. Key version and complete record identity are authenticated as AAD. */
export function decryptTenantDatabaseCredential(
  record: TenantDatabaseCredentialCiphertext,
  context: TenantDatabaseCredentialContext,
  keyring: TenantDatabaseCredentialKeyring | null | undefined,
): TenantDatabaseCredentialVaultResult<string> {
  if (!record || typeof record !== 'object' || !isContext(context) ||
      typeof record.encryptionKeyVersion !== 'string' || record.encryptionKeyVersion !== context.encryptionKeyVersion) return fail('INVALID_INPUT');
  const ciphertext = parseBytea(record.ciphertext);
  const nonce = parseBytea(record.nonce, NONCE_BYTES);
  const tag = parseBytea(record.authenticationTag, TAG_BYTES);
  if (!ciphertext || ciphertext.length > MAX_SECRET_BYTES || !nonce || !tag) return fail('MALFORMED_CIPHERTEXT');
  if (!keyring) return fail('MISSING_CONFIGURATION');
  const key = getKey(keyring, context.encryptionKeyVersion);
  if (!key) return fail('MISSING_CONFIGURATION');
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAAD(aad(context));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    if (!plaintext || Buffer.byteLength(plaintext, 'utf8') > MAX_SECRET_BYTES) return fail('MALFORMED_CIPHERTEXT');
    return { success: true, data: plaintext };
  } catch { return fail('AUTHENTICATION_FAILED'); }
}
