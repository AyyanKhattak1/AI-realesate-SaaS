/** Server-only atomic message quota reservations through PostgREST RPCs. */
import 'server-only';

import { getAgencyDeploymentDatabaseConfig, getCentralRegistryDatabaseConfig, type CentralRegistryDatabaseConfig } from '../../lib/env.ts';
import { createSupabaseRestHeaders } from '../../lib/supabase-rest-headers.ts';
import type { TenantContext } from '../../types/tenant.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_RPC_RESPONSE_BYTES = 4096;
const RESERVATION_TIMEOUT_MS = 8_000;

export type AgencyMessageQuotaReservation =
  | { outcome: 'reserved' | 'replayed'; reservationOutcome: 'reserved'; usedCount: string; periodStart: string }
  | { outcome: 'replayed'; reservationOutcome: 'exhausted'; periodStart: string }
  | { outcome: 'exhausted' }
  | { outcome: 'conflict' }
  | { outcome: 'inactive_agency' }
  | { outcome: 'invalid_request' }
  | { outcome: 'registry_failure' };

export interface IAgencyMessageQuotaRepository {
  /** Agency identity is taken only from an already-authorized TenantContext. */
  reserveMessage(context: TenantContext, idempotencyKey: string, requestFingerprint: string): Promise<AgencyMessageQuotaReservation>;
}

export interface CentralRegistryAgencyMessageQuotaDependencies {
  getDatabase(): CentralRegistryDatabaseConfig;
  rpcName?: 'reserve_agency_message_v2' | 'reserve_deployment_message';
  deploymentLocal?: boolean;
  fetcher?: typeof fetch;
  now?: () => Date;
  timeoutMs?: number;
}

function periodStartFor(date: Date): string | null {
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) return null;
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-01`;
}

function validDatabaseConfig(database: CentralRegistryDatabaseConfig): boolean {
  if (!database || typeof database.supabaseUrl !== 'string' || typeof database.serviceRoleKey !== 'string' || !database.serviceRoleKey.trim()) return false;
  try {
    const url = new URL(database.supabaseUrl);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      url.pathname === '/' && !url.search && !url.hash;
  } catch { return false; }
}

async function readBounded(response: Response): Promise<string | null> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RPC_RESPONSE_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder().decode(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))));
}

function parseUsedCount(value: unknown): string | null {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 1) return null;
    return String(value);
  }
  if (typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value)) return value;
  return null;
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const FINGERPRINT = /^[0-9a-f]{64}$/;

/** Calls the configured atomic RPC; it never infers usage from a snapshot. */
export class CentralRegistryAgencyMessageQuotaRepository implements IAgencyMessageQuotaRepository {
  private readonly fetcher: typeof fetch;
  private readonly now: () => Date;
  private readonly timeoutMs: number;
  private readonly rpcName: 'reserve_agency_message_v2' | 'reserve_deployment_message';
  private readonly deploymentLocal: boolean;

  constructor(dependencies: CentralRegistryAgencyMessageQuotaDependencies = { getDatabase: getCentralRegistryDatabaseConfig }) {
    this.dependencies = dependencies;
    this.fetcher = dependencies.fetcher ?? fetch;
    this.now = dependencies.now ?? (() => new Date());
    this.timeoutMs = dependencies.timeoutMs ?? RESERVATION_TIMEOUT_MS;
    this.rpcName = dependencies.rpcName ?? 'reserve_agency_message_v2';
    this.deploymentLocal = dependencies.deploymentLocal ?? false;
  }

  async reserveMessage(context: TenantContext, idempotencyKey: string, requestFingerprint: string): Promise<AgencyMessageQuotaReservation> {
    const agencyId = context?.agency?.id;
    const periodStart = periodStartFor(this.now());
    if (typeof agencyId !== 'string' || !UUID.test(agencyId) || !periodStart ||
        typeof idempotencyKey !== 'string' || !UUID_V4.test(idempotencyKey) ||
        typeof requestFingerprint !== 'string' || !FINGERPRINT.test(requestFingerprint)) {
      return { outcome: 'invalid_request' };
    }
    if (context.agency.status !== 'active' && !this.deploymentLocal) return { outcome: 'invalid_request' };

    try {
      const database = this.getDatabase();
      if (!validDatabaseConfig(database)) return { outcome: 'registry_failure' };
      const url = new URL(`/rest/v1/rpc/${this.rpcName}`, database.supabaseUrl);
      const body = this.deploymentLocal
        ? {
            p_period_start: periodStart,
            p_idempotency_key: idempotencyKey,
            p_request_fingerprint: requestFingerprint,
            p_monthly_limit: context.agency.monthlyMessageQuota,
            p_agency_active: context.agency.status === 'active',
          }
        : { p_agency_id: agencyId, p_period_start: periodStart, p_idempotency_key: idempotencyKey, p_request_fingerprint: requestFingerprint };
      const response = await this.fetcher(url, {
        method: 'POST',
        headers: createSupabaseRestHeaders(database.serviceRoleKey, { 'content-type': 'application/json', accept: 'application/json' }),
        body: JSON.stringify(body),
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const bodyText = await readBounded(response);
      if (bodyText === null) return { outcome: 'registry_failure' };
      let payload: unknown;
      try { payload = bodyText.length === 0 ? null : JSON.parse(bodyText) as unknown; }
      catch { return { outcome: 'registry_failure' }; }

      if (!response.ok || !Array.isArray(payload) || payload.length !== 1 || !payload[0] || typeof payload[0] !== 'object') return { outcome: 'registry_failure' };
      const row = payload[0] as Record<string, unknown>;
      if (Object.keys(row).sort().join(',') !== 'outcome,reservation_outcome,reservation_period,used_count') return { outcome: 'registry_failure' };
      const { outcome, reservation_outcome: reservationOutcome, reservation_period: reservationPeriodRaw, used_count: usedCountRaw } = row;
      if (outcome === 'storage_failure') return { outcome: 'registry_failure' };
      if (typeof reservationPeriodRaw !== 'string' || !/^\d{4}-\d{2}-01$/.test(reservationPeriodRaw)) {
        if (outcome === 'conflict' || outcome === 'inactive_agency' || outcome === 'invalid_request') return { outcome };
        return { outcome: 'registry_failure' };
      }
      const reservationPeriod = reservationPeriodRaw;
      if (outcome === 'reserved' || (outcome === 'replayed' && reservationOutcome === 'reserved')) {
        if (reservationOutcome !== 'reserved') return { outcome: 'registry_failure' };
        const usedCount = parseUsedCount(usedCountRaw);
        return usedCount ? { outcome, reservationOutcome: 'reserved', usedCount, periodStart: reservationPeriod } : { outcome: 'registry_failure' };
      }
      if (outcome === 'replayed' && reservationOutcome === 'exhausted' && usedCountRaw === null) return { outcome: 'replayed', reservationOutcome: 'exhausted', periodStart: reservationPeriod };
      if (outcome === 'exhausted' && reservationOutcome === 'exhausted' && usedCountRaw === null) return { outcome: 'exhausted' };
      if (outcome === 'conflict' && (reservationOutcome === 'reserved' || reservationOutcome === 'exhausted')) return { outcome: 'conflict' };
      if (outcome === 'inactive_agency') return { outcome: 'inactive_agency' };
      if (outcome === 'invalid_request') return { outcome: 'invalid_request' };
      return { outcome: 'registry_failure' };
    } catch {
      return { outcome: 'registry_failure' };
    }
  }

  private getDatabase(): CentralRegistryDatabaseConfig {
    return this.dependencies.getDatabase();
  }

  private readonly dependencies: CentralRegistryAgencyMessageQuotaDependencies;
}

/** Default server-side composition, with no cached client or registry snapshot. */
export function createCentralRegistryAgencyMessageQuotaRepository(): CentralRegistryAgencyMessageQuotaRepository {
  return new CentralRegistryAgencyMessageQuotaRepository({ getDatabase: getCentralRegistryDatabaseConfig });
}

/** Deployment-local quota storage using the same strict response validator and reservation contract. */
export function createAgencyDeploymentMessageQuotaRepository(): CentralRegistryAgencyMessageQuotaRepository {
  return new CentralRegistryAgencyMessageQuotaRepository({
    getDatabase: getAgencyDeploymentDatabaseConfig,
    rpcName: 'reserve_deployment_message',
    deploymentLocal: true,
  });
}
