import 'server-only';

import { timingSafeEqual } from 'node:crypto';
import {
  getDemoAgencyDatabaseConfig,
  getServerEnv,
  getZohoOAuthConfig,
  type DemoAgencyDatabaseConfig,
  type ZohoOAuthConfig,
} from '../env.ts';
import { createSupabaseRestHeaders } from '../supabase-rest-headers.ts';
import { dispatchPendingLeadEvents, type DispatchSummary } from '../integrations/zoho/zoho-sync.ts';
import { DEMO_AGENCY_ID } from '../../modules/demo/demo-agency-identity.ts';

export interface CronDispatchHandlerOptions {
  cronSecret?: string;
  databaseConfig?: DemoAgencyDatabaseConfig;
  vaultKey?: string;
  zohoConfig?: ZohoOAuthConfig;
  fetcher?: typeof fetch;
  now?: () => Date;
  batchSize?: number;
  workerId?: string;
  leaseSeconds?: number;
  checkDbAvailability?: (config: DemoAgencyDatabaseConfig, fetcher?: typeof fetch) => Promise<boolean>;
}

export interface CronDispatchResponseData {
  processed: number;
  synced: number;
  failed: number;
  deadLettered: number;
  durationMs: number;
  workerId: string;
  batchSize: number;
}

export interface CronDispatchSuccessResponse {
  success: true;
  data: CronDispatchResponseData;
}

export interface CronDispatchErrorResponse {
  success: false;
  error: {
    code: string;
    message: string;
  };
}

export type CronDispatchResponse = CronDispatchSuccessResponse | CronDispatchErrorResponse;

/**
 * Extracts the bearer token from the Authorization header.
 * Rejects non-Bearer or malformed headers.
 */
export function extractBearerToken(authHeader: string | null): string | null {
  if (!authHeader) return null;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

/**
 * Performs a timing-safe comparison between an incoming bearer token
 * and the expected secret to protect against timing side-channel attacks.
 * Never logs or exposes either value.
 */
export function verifyCronAuthorization(
  authHeader: string | null,
  expectedSecret: string
): boolean {
  if (!authHeader || !expectedSecret) return false;
  const token = extractBearerToken(authHeader);
  if (!token) return false;

  const bufToken = Buffer.from(token, 'utf8');
  const bufExpected = Buffer.from(expectedSecret, 'utf8');

  if (bufToken.length !== bufExpected.length) {
    // Constant-time comparison to prevent length leak
    timingSafeEqual(bufExpected, bufExpected);
    return false;
  }

  return timingSafeEqual(bufToken, bufExpected);
}

/**
 * Pre-flight health check to verify that PostgREST and the agency database are reachable.
 */
async function defaultCheckDbAvailability(
  config: DemoAgencyDatabaseConfig,
  fetcher: typeof fetch = fetch
): Promise<boolean> {
  try {
    const url = new URL('/rest/v1/lead_events?select=id&limit=1', config.supabaseUrl);
    const res = await fetcher(url.toString(), {
      method: 'GET',
      headers: createSupabaseRestHeaders(config.serviceRoleKey, {
        Accept: 'application/json',
      }),
      signal: AbortSignal.timeout(5000),
      cache: 'no-store',
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Creates the Next.js Route Handler for the scheduled Zoho outbox dispatcher.
 */
export function createCronZohoDispatchHandler(options: CronDispatchHandlerOptions = {}) {
  const fetcher = options.fetcher ?? fetch;
  const defaultWorkerId = options.workerId ?? 'cron-zoho-dispatcher';
  const defaultBatchSize = options.batchSize ?? 10;
  const defaultLeaseSeconds = options.leaseSeconds ?? 60;
  const checkDb = options.checkDbAvailability ?? defaultCheckDbAvailability;

  return async function handleCronDispatch(request: Request): Promise<Response> {
    const startTime = Date.now();

    // 1. Resolve Cron Secret & Authenticate
    let expectedSecret: string;
    try {
      if (options.cronSecret) {
        expectedSecret = options.cronSecret;
      } else {
        const env = getServerEnv();
        if (!env.CRON_SECRET || env.CRON_SECRET.length < 32) {
          return Response.json(
            { success: false, error: { code: 'CRON_NOT_CONFIGURED', message: 'Cron secret is not configured.' } },
            { status: 503, headers: { 'Cache-Control': 'no-store' } }
          );
        }
        expectedSecret = env.CRON_SECRET;
      }
    } catch {
      return Response.json(
        { success: false, error: { code: 'CRON_NOT_CONFIGURED', message: 'Cron secret is not configured.' } },
        { status: 503, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    const authHeader = request.headers.get('authorization');
    if (!verifyCronAuthorization(authHeader, expectedSecret)) {
      return Response.json(
        { success: false, error: { code: 'UNAUTHORIZED', message: 'Unauthorized scheduled invocation.' } },
        { status: 401, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    // 2. Resolve Demo Agency Runtime Dependencies
    let databaseConfig: DemoAgencyDatabaseConfig;
    let vaultKey: string;
    let zohoConfig: ZohoOAuthConfig;

    try {
      const env = getServerEnv();

      // Database config
      const resolvedDb = options.databaseConfig ?? getDemoAgencyDatabaseConfig();
      if (!resolvedDb) {
        return Response.json(
          { success: false, error: { code: 'DEMO_AGENCY_NOT_CONFIGURED', message: 'Demo Agency database is not configured.' } },
          { status: 503, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      databaseConfig = resolvedDb;

      // Vault key
      const resolvedVault = options.vaultKey ?? env.TENANT_VAULT_ENCRYPTION_KEY;
      if (!resolvedVault) {
        return Response.json(
          { success: false, error: { code: 'VAULT_NOT_CONFIGURED', message: 'Tenant vault encryption key is not configured.' } },
          { status: 503, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      vaultKey = resolvedVault;

      // Zoho OAuth config
      const resolvedZoho = options.zohoConfig ?? getZohoOAuthConfig(env);
      zohoConfig = resolvedZoho;
    } catch {
      return Response.json(
        { success: false, error: { code: 'RUNTIME_INIT_FAILED', message: 'Failed to initialize Demo Agency runtime.' } },
        { status: 503, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    // 3. Pre-flight Check: Database Availability
    const isDbAvailable = await checkDb(databaseConfig, fetcher);
    if (!isDbAvailable) {
      console.error(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          source: 'zoho-cron-dispatcher',
          event: 'database_unavailable',
          errorCode: 'DATABASE_UNAVAILABLE',
        })
      );
      return Response.json(
        { success: false, error: { code: 'DATABASE_UNAVAILABLE', message: 'Database/RPC service is unavailable.' } },
        { status: 503, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    // 4. Dispatch Pending Events
    try {
      const summary: DispatchSummary = await dispatchPendingLeadEvents({
        databaseConfig,
        vaultKey,
        zohoConfig,
        agencyId: DEMO_AGENCY_ID,
        batchSize: defaultBatchSize,
        workerId: defaultWorkerId,
        leaseSeconds: defaultLeaseSeconds,
        fetcher,
        now: options.now ? () => options.now!() : undefined,
      });

      const durationMs = Date.now() - startTime;

      // Safe structured log: metrics and aggregates strictly, zero PII
      console.log(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          source: 'zoho-cron-dispatcher',
          event: 'dispatch_completed',
          workerId: defaultWorkerId,
          batchSize: defaultBatchSize,
          claimed: summary.processed,
          synced: summary.synced,
          failed: summary.failed,
          deadLettered: summary.deadLettered,
          durationMs,
        })
      );

      const responseBody: CronDispatchSuccessResponse = {
        success: true,
        data: {
          processed: summary.processed,
          synced: summary.synced,
          failed: summary.failed,
          deadLettered: summary.deadLettered,
          durationMs,
          workerId: defaultWorkerId,
          batchSize: defaultBatchSize,
        },
      };

      return Response.json(responseBody, {
        status: 200,
        headers: {
          'Cache-Control': 'no-store',
          'Content-Type': 'application/json',
        },
      });
    } catch (err: unknown) {
      const durationMs = Date.now() - startTime;
      const errorMessage = err instanceof Error ? err.message : 'Unknown dispatch error';

      console.error(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          source: 'zoho-cron-dispatcher',
          event: 'dispatch_exception',
          workerId: defaultWorkerId,
          durationMs,
          errorMessage,
        })
      );

      const errorBody: CronDispatchErrorResponse = {
        success: false,
        error: {
          code: 'DISPATCH_FAILED',
          message: 'An error occurred during scheduled outbox dispatch.',
        },
      };

      return Response.json(errorBody, {
        status: 500,
        headers: {
          'Cache-Control': 'no-store',
          'Content-Type': 'application/json',
        },
      });
    }
  };
}

