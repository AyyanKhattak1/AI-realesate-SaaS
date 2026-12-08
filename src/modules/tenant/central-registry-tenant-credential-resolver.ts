/** Server-only resolver for Central Registry agency database credential records. */
import 'server-only';

import { z } from 'zod';
import { getCentralRegistryDatabaseConfig, type CentralRegistryDatabaseConfig } from '../../lib/env.ts';
import { createSupabaseRestHeaders } from '../../lib/supabase-rest-headers.ts';
import { createDeploymentTenantDatabaseCredentialKeySource, type TenantDatabaseCredentialKeySource } from '../../lib/security/tenant-database-credential-key-source.ts';
import { decryptTenantDatabaseCredential, type TenantDatabaseCredentialType } from '../../lib/security/tenant-database-credential-vault.ts';
import type {
  ITenantCredentialResolver, ITenantRegistryRepository, TenantCredentialReference,
  TenantDatabaseCredentials, TenantDirectDatabaseCredentials, TenantRegistryRecord, TenantContext,
} from '../../types/tenant.ts';

const uuid = z.string().uuid();
const recordSchema = z.object({
  id: uuid,
  agency_id: uuid,
  credential_type: z.enum(['supabase_service_role_key', 'postgres_password']),
  record_version: z.number().int().positive(),
  encryption_key_version: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
  ciphertext: z.string().max(32_772),
  nonce: z.string(),
  authentication_tag: z.string(),
  revoked_at: z.null(),
}).strict();

export class TenantCredentialResolutionError extends Error {
  constructor() {
    super('Agency database credentials are unavailable or invalid.');
    this.name = 'TenantCredentialResolutionError';
  }
}

export interface EncryptedTenantCredentialReader {
  findActiveCredential(input: {
    agencyId: string; credentialId: string; credentialType: TenantDatabaseCredentialType; recordVersion: number;
  }): Promise<unknown[]>;
}

export interface CentralRegistryTenantCredentialResolverDependencies {
  registry: ITenantRegistryRepository;
  credentials: EncryptedTenantCredentialReader;
  keySource: TenantDatabaseCredentialKeySource;
}

function sameReference(actual: TenantCredentialReference, expected: TenantCredentialReference): boolean {
  return actual.secretId === expected.secretId && actual.version === expected.version;
}

function versionFromReference(reference: TenantCredentialReference): number | null {
  if (!reference || typeof reference.secretId !== 'string' || !uuid.safeParse(reference.secretId).success ||
      typeof reference.version !== 'string' || !/^[1-9][0-9]{0,8}$/.test(reference.version)) return null;
  const version = Number(reference.version);
  return Number.isSafeInteger(version) && version > 0 ? version : null;
}

function credentialReference(record: TenantRegistryRecord, type: TenantDatabaseCredentialType): TenantCredentialReference {
  return type === 'supabase_service_role_key'
    ? record.databaseRoute.credentialReferences.supabaseServiceRoleKey
    : record.databaseRoute.credentialReferences.directDatabasePassword;
}

function secretIsValid(secret: string, type: TenantDatabaseCredentialType): boolean {
  if (secret.length === 0 || Buffer.byteLength(secret, 'utf8') > 16_384 || secret.includes('\0')) return false;
  if (type === 'supabase_service_role_key') return secret.length >= 20 && !/[\r\n\t ]/.test(secret);
  return true;
}

/** Validates the context against fresh registry state and decrypts only its currently referenced record. */
export class CentralRegistryTenantCredentialResolver implements ITenantCredentialResolver {
  private readonly dependencies: CentralRegistryTenantCredentialResolverDependencies;
  constructor(dependencies: CentralRegistryTenantCredentialResolverDependencies) { this.dependencies = dependencies; }

  async resolveServiceRoleCredentials(context: TenantContext, reference: TenantCredentialReference): Promise<TenantDatabaseCredentials> {
    const resolved = await this.resolve(context, reference, 'supabase_service_role_key');
    return { supabaseUrl: resolved.record.databaseRoute.projectUrl, supabaseServiceRoleKey: resolved.secret };
  }

  async resolveDirectDatabaseCredentials(context: TenantContext, reference: TenantCredentialReference): Promise<TenantDirectDatabaseCredentials> {
    const resolved = await this.resolve(context, reference, 'postgres_password');
    return { ...resolved.record.databaseRoute.directDatabase, password: resolved.secret };
  }

  private async resolve(context: TenantContext, reference: TenantCredentialReference, type: TenantDatabaseCredentialType): Promise<{ record: TenantRegistryRecord; secret: string }> {
    try {
      const agencyId = context?.agency?.id;
      if (typeof agencyId !== 'string' || !uuid.safeParse(agencyId).success || context.agency.status !== 'active') throw new TenantCredentialResolutionError();
      const referenceVersion = versionFromReference(reference);
      if (referenceVersion === null) throw new TenantCredentialResolutionError();

      // TenantContext is a snapshot. The active agency and route are re-read before any ciphertext lookup.
      const current = await this.dependencies.registry.findByAgencyId(agencyId);
      if (!current || current.agencyId !== agencyId || current.status !== 'active' ||
          current.databaseRoute.agencyId !== agencyId ||
          !sameReference(credentialReference(current, type), reference)) throw new TenantCredentialResolutionError();

      const rows = await this.dependencies.credentials.findActiveCredential({
        agencyId, credentialId: reference.secretId, credentialType: type, recordVersion: referenceVersion,
      });
      if (rows.length !== 1) throw new TenantCredentialResolutionError();
      const parsed = recordSchema.safeParse(rows[0]);
      if (!parsed.success || parsed.data.agency_id !== agencyId || parsed.data.id !== reference.secretId ||
          parsed.data.credential_type !== type || parsed.data.record_version !== referenceVersion || parsed.data.revoked_at !== null) {
        throw new TenantCredentialResolutionError();
      }

      const keyring = await this.dependencies.keySource.getKeyring();
      const decrypted = decryptTenantDatabaseCredential({
        ciphertext: parsed.data.ciphertext, nonce: parsed.data.nonce,
        authenticationTag: parsed.data.authentication_tag, encryptionKeyVersion: parsed.data.encryption_key_version,
      }, {
        agencyId, credentialId: parsed.data.id, credentialType: type,
        recordVersion: parsed.data.record_version, encryptionKeyVersion: parsed.data.encryption_key_version,
      }, keyring);
      if (!decrypted.success || !secretIsValid(decrypted.data, type)) throw new TenantCredentialResolutionError();
      return { record: current, secret: decrypted.data };
    } catch {
      // Do not retain causes: fetch/config/crypto errors may contain sensitive response material.
      throw new TenantCredentialResolutionError();
    }
  }
}

/** PostgREST reader which requests encrypted fields only for an already validated exact reference. */
export class CentralRegistryTenantCredentialRecordReader implements EncryptedTenantCredentialReader {
  private readonly fetcher: typeof fetch;
  private readonly getDatabase: () => CentralRegistryDatabaseConfig;
  constructor(
    getDatabase: () => CentralRegistryDatabaseConfig = getCentralRegistryDatabaseConfig,
    fetcher: typeof fetch = fetch,
  ) { this.getDatabase = getDatabase; this.fetcher = fetcher; }

  async findActiveCredential(input: { agencyId: string; credentialId: string; credentialType: TenantDatabaseCredentialType; recordVersion: number }): Promise<unknown[]> {
    if (!uuid.safeParse(input.agencyId).success || !uuid.safeParse(input.credentialId).success ||
        !Number.isSafeInteger(input.recordVersion) || input.recordVersion < 1) throw new TenantCredentialResolutionError();
    try {
      const database = this.getDatabase();
      const query = new URLSearchParams({
        select: 'id,agency_id,credential_type,record_version,encryption_key_version,ciphertext,nonce,authentication_tag,revoked_at',
        id: `eq.${input.credentialId}`, agency_id: `eq.${input.agencyId}`,
        credential_type: `eq.${input.credentialType}`, record_version: `eq.${input.recordVersion}`,
        revoked_at: 'is.null', limit: '2',
      });
      const url = new URL(`/rest/v1/agency_database_credentials?${query.toString()}`, database.supabaseUrl);
      const response = await this.fetcher(url, {
        method: 'GET', headers: createSupabaseRestHeaders(database.serviceRoleKey, { accept: 'application/json' }),
        cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(8_000),
      });
      if (!response.ok) throw new TenantCredentialResolutionError();
      const body: unknown = await response.json();
      if (!Array.isArray(body)) throw new TenantCredentialResolutionError();
      return body;
    } catch { throw new TenantCredentialResolutionError(); }
  }
}

/** Production composition helper; hosted access occurs only when resolve is called. */
export function createCentralRegistryTenantCredentialResolver(
  registry: ITenantRegistryRepository,
  options: { credentials?: EncryptedTenantCredentialReader; keySource?: TenantDatabaseCredentialKeySource } = {},
): CentralRegistryTenantCredentialResolver {
  return new CentralRegistryTenantCredentialResolver({
    registry,
    credentials: options.credentials ?? new CentralRegistryTenantCredentialRecordReader(),
    keySource: options.keySource ?? createDeploymentTenantDatabaseCredentialKeySource(),
  });
}
