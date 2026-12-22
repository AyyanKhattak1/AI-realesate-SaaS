/** Server-only distributed tenant-aware rate limiter backed by Central Registry RPC. */
import 'server-only';

import crypto from 'node:crypto';
import net from 'node:net';
import { getAgencyDeploymentDatabaseConfig, getCentralRegistryDatabaseConfig, type CentralRegistryDatabaseConfig } from '../env.ts';
import { createSupabaseRestHeaders } from '../supabase-rest-headers.ts';
import { createDeploymentDistributedRateLimitKeySource, type DistributedRateLimitKeySource } from './distributed-rate-limit-key-source.ts';
import type { TenantContext } from '../../types/tenant.ts';

export const RATE_LIMIT_ENDPOINTS = ['chat', 'session_init', 'session_restore', 'lead_contact'] as const;
export type RateLimitEndpoint = (typeof RATE_LIMIT_ENDPOINTS)[number];
export type DistributedRateLimitScope = 'ip' | 'tenant' | 'session';

export interface DistributedRateLimitPolicy {
  limit: number;
  windowSeconds: number;
}

export type DistributedRateLimitDecision =
  | { outcome: 'allowed'; remaining: number; resetAt: Date }
  | { outcome: 'limited'; remaining: 0; resetAt: Date; retryAfterMs: number }
  | { outcome: 'unavailable' }
  | { outcome: 'invalid_request' };

export interface DistributedRateLimitBucketRequest {
  scope: DistributedRateLimitScope;
  bucketHash: string;
  limit: number;
  windowSeconds: number;
}

/** Only a pseudonymous bucket hash crosses the storage boundary. */
export interface DistributedRateLimitStorage {
  consume(request: DistributedRateLimitBucketRequest): Promise<unknown>;
}

export interface IDistributedRateLimiter {
  checkIp(identifier: string, endpoint: RateLimitEndpoint, policy: DistributedRateLimitPolicy): Promise<DistributedRateLimitDecision>;
  checkTenant(context: TenantContext, endpoint: RateLimitEndpoint, policy: DistributedRateLimitPolicy): Promise<DistributedRateLimitDecision>;
  /** sessionId must come from a session token already verified against this context. */
  checkSession(context: TenantContext, sessionId: string, endpoint: RateLimitEndpoint, policy: DistributedRateLimitPolicy): Promise<DistributedRateLimitDecision>;
}

export interface CentralRegistryDistributedRateLimitStorageDependencies {
  getDatabase(): CentralRegistryDatabaseConfig;
  rpcName?: 'consume_distributed_rate_limit' | 'consume_deployment_rate_limit';
  fetcher?: typeof fetch;
  timeoutMs?: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HASH = /^[0-9a-f]{64}$/;
const MAX_RESPONSE_BYTES = 4096;
const DEFAULT_TIMEOUT_MS = 8000;

function validEndpoint(value: unknown): value is RateLimitEndpoint {
  return typeof value === 'string' && RATE_LIMIT_ENDPOINTS.some((endpoint) => endpoint === value);
}

function validPolicy(policy: DistributedRateLimitPolicy): boolean {
  return Boolean(policy && Number.isSafeInteger(policy.limit) && policy.limit >= 1 && policy.limit <= 1_000_000 &&
    Number.isSafeInteger(policy.windowSeconds) && policy.windowSeconds >= 1 && policy.windowSeconds <= 86_400);
}

function normalizeIp(value: string): string | null {
  if (typeof value !== 'string' || value.length > 64 || net.isIP(value) === 0) return null;
  if (!value.includes(':')) return value;
  try {
    const hostname = new URL(`http://[${value}]/`).hostname;
    return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1).toLowerCase() : null;
  } catch { return null; }
}

function safeDatabaseConfig(database: CentralRegistryDatabaseConfig): boolean {
  if (!database || typeof database.supabaseUrl !== 'string' || typeof database.serviceRoleKey !== 'string' || !database.serviceRoleKey.trim()) return false;
  try {
    const url = new URL(database.supabaseUrl);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port && url.pathname === '/' && !url.search && !url.hash;
  } catch { return false; }
}

async function readBounded(response: Response): Promise<string | null> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } catch { return null; }
  finally { reader.releaseLock(); }
  return new TextDecoder().decode(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))));
}

/** PostgREST adapter for the isolated atomic counter RPC. */
export class CentralRegistryDistributedRateLimitStorage implements DistributedRateLimitStorage {
  private readonly getDatabase: () => CentralRegistryDatabaseConfig;
  private readonly fetcher: typeof fetch;
  private readonly timeoutMs: number;
  private readonly rpcName: 'consume_distributed_rate_limit' | 'consume_deployment_rate_limit';

  constructor(dependencies: CentralRegistryDistributedRateLimitStorageDependencies = { getDatabase: getCentralRegistryDatabaseConfig }) {
    this.getDatabase = dependencies.getDatabase;
    this.fetcher = dependencies.fetcher ?? fetch;
    this.timeoutMs = dependencies.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.rpcName = dependencies.rpcName ?? 'consume_distributed_rate_limit';
  }

  async consume(request: DistributedRateLimitBucketRequest): Promise<unknown> {
    if (!request || !['ip', 'tenant', 'session'].includes(request.scope) || !HASH.test(request.bucketHash) || !validPolicy(request)) {
      throw new Error('Distributed rate-limit request is invalid.');
    }
    try {
      const database = this.getDatabase();
      if (!safeDatabaseConfig(database)) throw new Error('Registry unavailable.');
      const response = await this.fetcher(new URL(`/rest/v1/rpc/${this.rpcName}`, database.supabaseUrl), {
        method: 'POST',
        headers: createSupabaseRestHeaders(database.serviceRoleKey, { 'content-type': 'application/json', accept: 'application/json' }),
        body: JSON.stringify({
          p_scope: request.scope,
          p_bucket_hash: request.bucketHash,
          p_limit: request.limit,
          p_window_seconds: request.windowSeconds,
        }),
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) {
        try { await response.body?.cancel(); } catch { /* Ignore raw response details. */ }
        throw new Error('Registry unavailable.');
      }
      const body = await readBounded(response);
      if (body === null || body.length === 0) throw new Error('Registry unavailable.');
      try { return JSON.parse(body) as unknown; }
      catch { throw new Error('Registry unavailable.'); }
    } catch {
      // Do not preserve request, response, credential, or database error details.
      throw new Error('Distributed rate-limit storage is unavailable.');
    }
  }
}

function parseRpcResult(value: unknown, policy: DistributedRateLimitPolicy, nowMs: number): DistributedRateLimitDecision {
  if (!Array.isArray(value) || value.length !== 1) return { outcome: 'unavailable' };
  const row: unknown = value[0];
  if (!row || typeof row !== 'object' || Array.isArray(row)) return { outcome: 'unavailable' };
  const record = row as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.join(',') !== 'allowed,current_count,reset_at' || typeof record.allowed !== 'boolean') return { outcome: 'unavailable' };
  const count = typeof record.current_count === 'number'
    ? record.current_count
    : typeof record.current_count === 'string' && /^[1-9][0-9]{0,6}$/.test(record.current_count)
      ? Number(record.current_count)
      : NaN;
  if (!Number.isSafeInteger(count) || count < 1 || (record.allowed && count > policy.limit) || (!record.allowed && count < policy.limit)) {
    return { outcome: 'unavailable' };
  }
  if (typeof record.reset_at !== 'string' || record.reset_at.length > 64 ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(record.reset_at)) return { outcome: 'unavailable' };
  const resetAtMs = Date.parse(record.reset_at);
  if (!Number.isFinite(resetAtMs)) return { outcome: 'unavailable' };
  const resetAt = new Date(resetAtMs);
  if (!record.allowed) return { outcome: 'limited', remaining: 0, resetAt, retryAfterMs: Math.max(0, resetAtMs - nowMs) };
  return { outcome: 'allowed', remaining: Math.max(0, policy.limit - count), resetAt };
}

/**
 * Privacy-preserving limiter with only injected shared storage. Production uses
 * Central Registry atomic RPC; this class has no process-memory fallback.
 */
export class DistributedRateLimiter implements IDistributedRateLimiter {
  private readonly keySource: DistributedRateLimitKeySource;
  private readonly storage: DistributedRateLimitStorage;
  private readonly now: () => number;

  constructor(dependencies: { keySource: DistributedRateLimitKeySource; storage: DistributedRateLimitStorage; now?: () => number }) {
    this.keySource = dependencies.keySource;
    this.storage = dependencies.storage;
    this.now = dependencies.now ?? Date.now;
  }

  checkIp(identifier: string, endpoint: RateLimitEndpoint, policy: DistributedRateLimitPolicy): Promise<DistributedRateLimitDecision> {
    const normalized = normalizeIp(identifier);
    if (!normalized || !validEndpoint(endpoint) || !validPolicy(policy)) return Promise.resolve({ outcome: 'invalid_request' });
    return this.consume('ip', endpoint, normalized, policy);
  }

  checkTenant(context: TenantContext, endpoint: RateLimitEndpoint, policy: DistributedRateLimitPolicy): Promise<DistributedRateLimitDecision> {
    const agencyId = context?.agency?.id;
    if (context?.agency?.status !== 'active' || typeof agencyId !== 'string' || !UUID.test(agencyId) || !validEndpoint(endpoint) || !validPolicy(policy)) {
      return Promise.resolve({ outcome: 'invalid_request' });
    }
    return this.consume('tenant', endpoint, agencyId.toLowerCase(), policy);
  }

  checkSession(context: TenantContext, sessionId: string, endpoint: RateLimitEndpoint, policy: DistributedRateLimitPolicy): Promise<DistributedRateLimitDecision> {
    const agencyId = context?.agency?.id;
    if (context?.agency?.status !== 'active' || typeof agencyId !== 'string' || !UUID.test(agencyId) ||
        typeof sessionId !== 'string' || !UUID_V4.test(sessionId) || !validEndpoint(endpoint) || !validPolicy(policy)) {
      return Promise.resolve({ outcome: 'invalid_request' });
    }
    return this.consume('session', endpoint, `${agencyId.toLowerCase()}:${sessionId.toLowerCase()}`, policy);
  }

  private async consume(scope: DistributedRateLimitScope, endpoint: RateLimitEndpoint, identifier: string, policy: DistributedRateLimitPolicy): Promise<DistributedRateLimitDecision> {
    try {
      const key = await this.keySource.getKey();
      if (!(key instanceof Uint8Array) || key.length !== 32) return { outcome: 'unavailable' };
      const bucketHash = crypto.createHmac('sha256', key)
        .update(`uqab:distributed-rate-limit:v1:${scope}:${endpoint}:${identifier}`, 'utf8')
        .digest('hex');
      const result = await this.storage.consume({ scope, bucketHash, limit: policy.limit, windowSeconds: policy.windowSeconds });
      return parseRpcResult(result, policy, this.now());
    } catch {
      return { outcome: 'unavailable' };
    }
  }
}

/** Server composition only. It always uses shared Postgres storage; no in-memory fallback exists. */
export function createCentralRegistryDistributedRateLimiter(
  options: { keySource?: DistributedRateLimitKeySource; storage?: DistributedRateLimitStorage } = {},
): DistributedRateLimiter {
  return new DistributedRateLimiter({
    keySource: options.keySource ?? createDeploymentDistributedRateLimitKeySource(),
    storage: options.storage ?? new CentralRegistryDistributedRateLimitStorage({ getDatabase: getCentralRegistryDatabaseConfig }),
  });
}

/** Production deployment-local limiter. Only the RPC storage target changes; HMAC and policies are shared. */
export function createAgencyDeploymentDistributedRateLimiter(
  options: { keySource?: DistributedRateLimitKeySource; storage?: DistributedRateLimitStorage } = {},
): DistributedRateLimiter {
  return new DistributedRateLimiter({
    keySource: options.keySource ?? createDeploymentDistributedRateLimitKeySource(),
    storage: options.storage ?? new CentralRegistryDistributedRateLimitStorage({
      getDatabase: () => {
        // Lazy configuration lookup keeps construction safe while all checks fail closed when absent.
        return getAgencyDeploymentDatabaseConfig();
      },
      rpcName: 'consume_deployment_rate_limit',
    }),
  });
}
