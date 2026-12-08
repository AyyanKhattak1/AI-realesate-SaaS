import crypto from 'node:crypto';
import { z } from 'zod';
import type { ApiResponseSuccess, SessionInitResponse } from '../../types/api.ts';
import type { AgencySettings } from '../../types/database.ts';
import type { DemoAgencyDatabaseConfig, SessionSigningConfig } from '../env.ts';
import { readBoundedJson } from '../security/body-reader.ts';
import { buildDisallowedCorsHeaders, buildCorsResponseHeaders, parseCanonicalOrigin } from '../security/cors.ts';
import { getSessionSigningConfig } from '../env.ts';
import { createSessionToken } from '../security/session.ts';
import { extractPublicAgencySettings } from '../validation/session.ts';
import { DEMO_AGENCY_EMBED_TOKEN, DEMO_AGENCY_ID } from '../../modules/demo/demo-agency-identity.ts';
import { z as zod } from 'zod';
import { createSupabaseRestHeaders } from '../supabase-rest-headers.ts';

const requestSchema = z.object({
  embedToken: z.string().trim().min(8).max(128),
  initializationSecret: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
}).strict();
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RESERVATION_TIMEOUT_MS = 15_000;
const reservationRowSchema = z.object({
  result: z.enum(['created', 'replayed', 'expired', 'rejected']),
  session_id: z.string().regex(UUID_V4).nullable(),
  session_started_at: z.string().datetime({ offset: true }).nullable(),
  expires_at: z.string().datetime({ offset: true }),
}).strict();
const conversationRowSchema = z.object({
  conversation_id: z.string().uuid(),
  session_id: z.string().regex(UUID_V4),
}).strict();

export interface DemoSessionInitDependencies {
  databaseConfig: DemoAgencyDatabaseConfig;
  appOrigin: string;
  signingConfig?: SessionSigningConfig;
  getAgencySettings: () => Promise<AgencySettings>;
  fetcher?: typeof fetch;
  /** Test seam for exercising bounded reservation behavior without real waits. */
  reservationTimeoutMs?: number;
  now?: () => number;
}

function fail(status: number, code: string, message: string, originAllowed = false, origin = ''): Response {
  return Response.json({ success: false, error: { code, message } }, {
    status,
    headers: { 'Cache-Control': 'no-store', ...(originAllowed ? buildCorsResponseHeaders(origin) : buildDisallowedCorsHeaders()) },
  });
}

function decodeInitializationSecret(secret: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(secret)) return null;
  try {
    const decoded = Buffer.from(secret, 'base64url');
    if (decoded.length !== 32 || decoded.toString('base64url') !== secret) return null;
    return decoded;
  } catch {
    return null;
  }
}

function oneRow<T>(schema: zod.ZodType<T>, value: unknown): T | null {
  if (!Array.isArray(value) || value.length !== 1) return null;
  const parsed = schema.safeParse(value[0]);
  return parsed.success ? parsed.data : null;
}

function safeDiagnosticText(value: string, sensitiveValues: readonly string[]): string {
  let safeValue = value;
  for (const sensitiveValue of sensitiveValues) {
    if (sensitiveValue) safeValue = safeValue.split(sensitiveValue).join('[REDACTED]');
  }
  return safeValue
    .replace(/\bBearer\s+[^\s"']+/gi, 'Bearer [REDACTED]')
    .replace(/("?(?:authorization|apikey|api_key|service_role_key|initialization.?secret|secret.?hash|session.?token|access.?token|refresh.?token|token)"?\s*[:=]\s*"?)[^",}\s]+/gi, '$1[REDACTED]')
    .replace(/("?(?:request.?body|payload|prompt|visitor.?data|personal.?data)"?\s*[:=]\s*"?)[^"\r\n}]*/gi, '$1[REDACTED]')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[REDACTED_EMAIL]')
    .replace(/\+?[0-9][0-9 ()-]{7,}[0-9]/g, '[REDACTED_PHONE]')
    .slice(0, 500);
}

function errorDiagnostic(error: unknown, sensitiveValues: readonly string[]): { name: string; message: string; cause?: { name: string; code?: string; message: string } } {
  const describe = (value: unknown) => {
    if (typeof value !== 'object' || value === null) return null;
    const record = value as Record<string, unknown>;
    const name = typeof record.name === 'string' ? record.name : 'Error';
    const message = typeof record.message === 'string' ? record.message : 'Unknown error';
    const code = typeof record.code === 'string' && /^[A-Z0-9_-]{1,64}$/i.test(record.code) ? record.code : undefined;
    return { name: safeDiagnosticText(name, sensitiveValues).slice(0, 80), ...(code ? { code } : {}), message: safeDiagnosticText(message, sensitiveValues).slice(0, 300) };
  };
  const root = describe(error) ?? { name: 'UnknownError', message: 'Unknown error' };
  const cause = typeof error === 'object' && error !== null && 'cause' in error ? describe((error as { cause?: unknown }).cause) : null;
  return { ...root, ...(cause ? { cause } : {}) };
}

async function readRpcFailure(response: Response, rpcName: string, sensitiveValues: readonly string[]): Promise<Error> {
  let responseText: string;
  try {
    responseText = await response.text();
  } catch {
    responseText = '[response body unavailable]';
  }
  const body = safeDiagnosticText(responseText, sensitiveValues);
  return new Error(`${rpcName} returned HTTP ${response.status}; response body: ${body || '[empty]'}`);
}

export function createDemoSessionInitHandler(dependencies: DemoSessionInitDependencies): (request: Request) => Promise<Response> {
  const fetcher = dependencies.fetcher ?? fetch;
  const now = dependencies.now ?? (() => Date.now());
  const signingConfig = dependencies.signingConfig;
  const reservationTimeoutMs = dependencies.reservationTimeoutMs ?? RESERVATION_TIMEOUT_MS;

  return async (request) => {
    const rawOrigin = request.headers.get('origin');
    const originResult = parseCanonicalOrigin(rawOrigin);
    if (!originResult.isValid || originResult.canonicalOrigin !== dependencies.appOrigin) {
      return fail(403, 'DOMAIN_UNAUTHORIZED', 'This origin is not authorized for the Fixed Demo Agency.');
    }
    const origin = originResult.canonicalOrigin;
    let body: unknown;
    try {
      body = await readBoundedJson(request, 65536);
    } catch {
      return fail(400, 'BAD_REQUEST', 'A valid session initialization request is required.', false);
    }
    const parsedBody = requestSchema.safeParse(body);
    if (!parsedBody.success || parsedBody.data.embedToken !== DEMO_AGENCY_EMBED_TOKEN) {
      return fail(400, 'BAD_REQUEST', 'A valid session initialization request is required.', false);
    }
    const secretBytes = decodeInitializationSecret(parsedBody.data.initializationSecret);
    if (!secretBytes) return fail(400, 'BAD_REQUEST', 'The initialization secret is invalid.', true, origin);

    const diagnosticSensitiveValues = [
      parsedBody.data.initializationSecret,
      dependencies.databaseConfig.serviceRoleKey,
      dependencies.databaseConfig.supabaseUrl,
    ];
    let stage: 'reserve_session_initialization' | 'create_conversation' | 'read_agency_settings' | 'create_session_token' = 'reserve_session_initialization';
    let issuedSessionToken = '';
    try {
      const secretHash = crypto.createHash('sha256').update(secretBytes).digest('hex');
      diagnosticSensitiveValues.push(secretHash, `\\x${secretHash}`);
      stage = 'reserve_session_initialization';
      const startedAt = Date.now();
      const reservationController = new AbortController();
      let reservationTimedOut = false;
      let reservation: zod.infer<typeof reservationRowSchema> | null = null;
      const onRequestAbort = () => reservationController.abort(request.signal.reason);
      request.signal.addEventListener('abort', onRequestAbort, { once: true });
      const reservationTimer = setTimeout(() => {
        reservationTimedOut = true;
        reservationController.abort(new Error('Supabase session reservation timed out.'));
      }, reservationTimeoutMs);
      if (request.signal.aborted) onRequestAbort();
      try {
      const reservationResponse = await fetcher(new URL('/rest/v1/rpc/reserve_demo_session_initialization', dependencies.databaseConfig.supabaseUrl), {
        method: 'POST',
        cache: 'no-store',
        headers: createSupabaseRestHeaders(dependencies.databaseConfig.serviceRoleKey, {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({ p_secret_hash: `\\x${secretHash}`, p_origin: origin }),
        signal: reservationController.signal,
      });
      if (!reservationResponse.ok) {
        throw await readRpcFailure(reservationResponse, 'reserve_demo_session_initialization', diagnosticSensitiveValues);
      }
      const reservationPayload: unknown = await reservationResponse.json();
      reservation = oneRow(reservationRowSchema, reservationPayload);
      if (!reservation) throw new Error('protocol');
      } catch (error) {
        console.error('[demo-session-init] reservation request failed', {
          elapsedMs: Date.now() - startedAt,
          timedOut: reservationTimedOut,
          ...errorDiagnostic(error, diagnosticSensitiveValues),
        });
        throw error;
      } finally {
        clearTimeout(reservationTimer);
        request.signal.removeEventListener('abort', onRequestAbort);
      }

      if (!reservation) throw new Error('protocol');
      if (reservation.result === 'expired') {
        return fail(409, 'INITIALIZATION_EXPIRED', 'This initialization attempt expired. Start a new session.', true, origin);
      }
      if (reservation.result === 'rejected') {
        return fail(409, 'INITIALIZATION_ORIGIN_CONFLICT', 'This initialization attempt is bound to another origin.', true, origin);
      }
      if (!reservation.session_id || !reservation.session_started_at || Date.parse(reservation.expires_at) <= now()) {
        throw new Error('protocol');
      }

      stage = 'create_conversation';
      const conversationResponse = await fetcher(new URL('/rest/v1/rpc/create_demo_conversation_for_session', dependencies.databaseConfig.supabaseUrl), {
        method: 'POST',
        cache: 'no-store',
        headers: createSupabaseRestHeaders(dependencies.databaseConfig.serviceRoleKey, {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({ p_session_id: reservation.session_id }),
        signal: request.signal,
      });
      if (!conversationResponse.ok) {
        throw await readRpcFailure(conversationResponse, 'create_demo_conversation_for_session', diagnosticSensitiveValues);
      }
      const conversation = oneRow(conversationRowSchema, await conversationResponse.json());
      if (!conversation || conversation.session_id !== reservation.session_id) throw new Error('protocol');

      stage = 'read_agency_settings';
      const settings = await dependencies.getAgencySettings();
      const currentNow = now();
      stage = 'create_session_token';
      issuedSessionToken = createSessionToken({
        sid: reservation.session_id,
        cid: conversation.conversation_id,
        aid: DEMO_AGENCY_ID,
        ori: origin,
        sat: Date.parse(reservation.session_started_at),
        now: currentNow,
      }, signingConfig ?? getSessionSigningConfig());
      diagnosticSensitiveValues.push(issuedSessionToken);
      const responseBody: ApiResponseSuccess<SessionInitResponse> = {
        success: true,
        data: {
          sessionToken: issuedSessionToken,
          sessionId: reservation.session_id,
          conversationId: conversation.conversation_id,
          agency: extractPublicAgencySettings(settings),
        },
      };
      return Response.json(responseBody, {
        status: 200,
        headers: { 'Cache-Control': 'no-store', ...buildCorsResponseHeaders(origin) },
      });
    } catch (error) {
      console.error('[demo-session-init] initialization failed', {
        stage,
        ...errorDiagnostic(error, diagnosticSensitiveValues),
      });
      return fail(503, 'SERVICE_UNAVAILABLE', 'The Fixed Demo Agency could not initialize a session. Please retry.', true, origin);
    }
  };
}
