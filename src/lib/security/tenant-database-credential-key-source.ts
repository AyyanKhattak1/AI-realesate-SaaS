/** Dedicated server-only key source for encrypted tenant database credentials. */
import 'server-only';

import { z } from 'zod';
import { decodeKeyMaterial, getServerEnv } from '../env.ts';

const versionPattern = /^[A-Za-z0-9._-]{1,64}$/;
const schema = z.object({
  activeKeyVersion: z.string().regex(versionPattern),
  keys: z.array(z.object({ version: z.string().regex(versionPattern), key: z.string().min(1) }).strict()).min(1).max(32),
}).strict();

export interface TenantDatabaseCredentialKeyring {
  activeKeyVersion: string;
  /** Encoded key materials keyed by the exact version stored on each registry record. */
  keys: Readonly<Record<string, string>>;
}

export interface TenantDatabaseCredentialKeySource {
  getKeyring(): Promise<TenantDatabaseCredentialKeyring>;
}

export type TenantDatabaseCredentialKeySourceErrorCode = 'MISSING_CONFIGURATION' | 'MALFORMED_CONFIGURATION' | 'INVALID_KEYRING';

export class TenantDatabaseCredentialKeySourceError extends Error {
  readonly code: TenantDatabaseCredentialKeySourceErrorCode;
  constructor(code: TenantDatabaseCredentialKeySourceErrorCode) {
    super('Tenant database credential keyring configuration is unavailable or invalid.');
    this.name = 'TenantDatabaseCredentialKeySourceError';
    this.code = code;
  }
}

function decodeDeploymentKey(value: string): Buffer | null {
  if (value.startsWith('hex:')) {
    if (!/^hex:[0-9a-fA-F]{64}$/.test(value)) return null;
    return decodeKeyMaterial(value);
  }
  if (value.startsWith('base64:')) {
    const encoded = value.slice(7);
    if (!/^[A-Za-z0-9+/]{43}=$/.test(encoded)) return null;
    const key = decodeKeyMaterial(value);
    return key?.toString('base64') === encoded ? key : null;
  }
  return null;
}

function hasKeyDiversity(key: Buffer): boolean {
  const counts = new Set(key);
  if (counts.size < 16) return false;
  const frequencies = new Map<number, number>();
  for (const byte of key) frequencies.set(byte, (frequencies.get(byte) ?? 0) + 1);
  const entropy = [...frequencies.values()].reduce((sum, count) => {
    const probability = count / key.length;
    return sum - probability * Math.log2(probability);
  }, 0);
  return entropy >= 3.5;
}

export function parseTenantDatabaseCredentialKeyring(raw: string | null | undefined): TenantDatabaseCredentialKeyring {
  if (raw === undefined || raw === null || raw.length === 0) {
    throw new TenantDatabaseCredentialKeySourceError('MISSING_CONFIGURATION');
  }
  let value: unknown;
  try { value = JSON.parse(raw) as unknown; }
  catch { throw new TenantDatabaseCredentialKeySourceError('MALFORMED_CONFIGURATION'); }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new TenantDatabaseCredentialKeySourceError('MALFORMED_CONFIGURATION');

  const keys: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const entry of parsed.data.keys) {
    if (Object.hasOwn(keys, entry.version)) throw new TenantDatabaseCredentialKeySourceError('INVALID_KEYRING');
    const decoded = decodeDeploymentKey(entry.key);
    if (!decoded || decoded.length !== 32 || !hasKeyDiversity(decoded)) {
      throw new TenantDatabaseCredentialKeySourceError('INVALID_KEYRING');
    }
    keys[entry.version] = entry.key;
  }
  if (!Object.hasOwn(keys, parsed.data.activeKeyVersion)) {
    throw new TenantDatabaseCredentialKeySourceError('INVALID_KEYRING');
  }
  return Object.freeze({ activeKeyVersion: parsed.data.activeKeyVersion, keys: Object.freeze(keys) });
}

/** Replaceable deployment implementation; a KMS adapter can implement the same async interface. */
export function createDeploymentTenantDatabaseCredentialKeySource(
  readValue: () => string | undefined = () => getServerEnv().TENANT_DATABASE_CREDENTIAL_KEYRING_JSON,
): TenantDatabaseCredentialKeySource {
  return {
    async getKeyring() {
      let raw: string | undefined;
      try { raw = readValue(); }
      catch { throw new TenantDatabaseCredentialKeySourceError('MISSING_CONFIGURATION'); }
      return parseTenantDatabaseCredentialKeyring(raw);
    },
  };
}
