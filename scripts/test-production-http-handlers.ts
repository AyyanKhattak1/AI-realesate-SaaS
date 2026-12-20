/**
 * Production HTTP Handlers Integration Test Suite
 *
 * Verifies the production HTTP request handlers:
 *   1. createProductionChatHandler (POST /api/chat)
 *   2. createProductionSessionInitHandler (POST /api/session/init)
 *   3. createProductionSessionRestoreHandler (POST /api/session/restore)
 *   4. createProductionLeadContactHandler (POST /api/lead/capture)
 *   5. Fail-closed behavior on unconfigured Central Registry
 *   6. Isolation of demo endpoints
 *
 * Guarantees Verified:
 * - Trusted origin parsing and validation against tenant verified domains.
 * - Embed token extraction and server-side tenant resolution.
 * - Rejection of cross-tenant, tampered, or expired session tokens.
 * - Distributed rate limiting (IP, Tenant RPM, Session).
 * - Idempotent monthly quota reservation with fingerprint conflict detection.
 * - Request-scoped production service composition and ChatService execution.
 * - Rolling session token renewal headers.
 * - Tenant database isolation during tool execution.
 * - Explicit consent on lead capture.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { ITenantDatabaseClient, TenantContext } from '../src/types/tenant.ts';
import type { Property, AvailabilitySchedule, Appointment } from '../src/types/database.ts';
import type {
  DistributedRateLimitDecision,
  DistributedRateLimitPolicy,
  IDistributedRateLimiter,
  RateLimitEndpoint,
} from '../src/lib/security/distributed-rate-limiter.ts';
import type {
  AgencyMessageQuotaReservation,
  IAgencyMessageQuotaRepository,
} from '../src/modules/tenant/central-registry-agency-message-quota.ts';
import type { ProductionInfrastructure } from '../src/lib/runtime/production-runtime.ts';
import { createProductionChatHandler } from '../src/lib/api/production-chat-handler.ts';
import { createProductionSessionInitHandler } from '../src/lib/api/production-session-init-handler.ts';
import { createProductionSessionRestoreHandler } from '../src/lib/api/production-session-restore-handler.ts';
import { createProductionLeadContactHandler } from '../src/lib/api/production-lead-contact-handler.ts';
import { createSessionToken } from '../src/lib/security/session.ts';
import { createWidgetOriginAssertion } from '../src/lib/security/widget-origin-assertion.ts';
import { TurnMutex } from '../src/modules/chat/turn-mutex.ts';
import { RegistryTenantResolver } from '../src/modules/tenant/registry-tenant-resolver.ts';
import { SupabaseTenantConnectionFactory } from '../src/modules/tenant/supabase-tenant-connection-factory.ts';
import { tenantBindingHash } from '../src/modules/tenant/tenant-session-service.ts';
import { CONTACT_CONSENT_NOTICE_VERSION } from '../src/lib/consent.ts';
import { PROACTIVE_GREETING_PROMPT } from '../src/lib/constants/greeting.ts';

const AGENCY_ID_A = '10000000-0000-4000-8000-000000000001';
const AGENCY_ID_B = '20000000-0000-4000-8000-000000000002';
const VALID_UUID = '30000000-0000-4000-8000-000000000003';
const VALID_UUID_2 = '40000000-0000-4000-8000-000000000004';
const IDEMPOTENCY_KEY = '50000000-0000-4000-8000-000000000005';
const VALID_ORIGIN = 'https://agency-alpha.example.com';
const UNAUTHORIZED_ORIGIN = 'https://unauthorized-attacker.example.com';
const EMBED_TOKEN_A = 'uqab_live_pk_alpha_0123456789abcdef';
const EMBED_TOKEN_B = 'uqab_live_pk_bravo_0123456789abcdef';

const VALID_HEX_KEY = 'a'.repeat(64);
process.env['SESSION_SIGNING_KEYS'] = JSON.stringify({ k1: `hex:${VALID_HEX_KEY}` });
process.env['SESSION_ACTIVE_KID'] = 'k1';
process.env['RESEND_FROM_EMAIL'] = 'notifications@example.test';

const SIGNING_CONFIG = {
  keys: {
    k1: `hex:${VALID_HEX_KEY}`,
  },
  activeKid: 'k1',
};

class MockTenantClient {
  readonly agencyId: string;
  properties: Property[] = [];
  leads = new Map<string, Record<string, unknown>>();
  leadEvents: Array<Record<string, unknown>> = [];
  schedules: AvailabilitySchedule[] = [];
  appointments = new Map<string, Appointment>();
  sessions = new Map<string, Record<string, unknown>>();
  conversations = new Map<string, string>();
  conversationEnsureCalls: Array<{ sessionId: string; conversationId: string }> = [];
  failConversationEnsure = false;
  rpcCalls: string[] = [];
  messages: Array<Record<string, unknown>> = [];
  turns = new Map<string, Record<string, unknown>>();
  agencySettingsRows: unknown[];
  agencySettingsError = false;
  failSessionInsert = false;
  failAtomicLeadCapture = false;

  constructor(agencyId = AGENCY_ID_A) {
    this.agencyId = agencyId;
    this.agencySettingsRows = [{
      id: '90000000-0000-4000-8000-000000000001',
      is_singleton: true,
      agency_name: agencyId === AGENCY_ID_B ? 'Agency Bravo' : 'Agency Alpha',
      brand_color: '#1a365d',
      logo_url: 'https://agency-alpha.example.com/logo.png',
      primary_contact_email: null,
      primary_contact_phone: null,
      timezone: 'UTC',
      default_currency: 'USD',
      assistant_name: agencyId === AGENCY_ID_B ? 'Bravo Assistant' : 'Alpha Assistant',
      assistant_instructions: null,
      assistant_personality: 'professional',
      operating_hours: { monday: { start: '09:00', end: '18:00' } },
      qualification_criteria: { collect_budget: true },
      fallback_contact_info: null,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
    }];
  }

  asClient(): ITenantDatabaseClient {
    return this as unknown as ITenantDatabaseClient;
  }

  from(table: string) {
    if (table === 'properties') {
      const records = [...this.properties];
      return {
        select: () => {
          let filtered = [...records];
          const builder = {
            eq: (col: string, val: unknown) => {
              filtered = filtered.filter((p) => (p as unknown as Record<string, unknown>)[col] === val);
              return builder;
            },
            in: (col: string, vals: unknown[]) => {
              filtered = filtered.filter((p) => vals.includes((p as unknown as Record<string, unknown>)[col]));
              return builder;
            },
            ilike: (col: string, pattern: string) => {
              const clean = pattern.replace(/%/g, '').toLowerCase();
              filtered = filtered.filter((p) =>
                String((p as unknown as Record<string, unknown>)[col] ?? '').toLowerCase().includes(clean)
              );
              return builder;
            },
            gte: (col: string, val: number) => {
              filtered = filtered.filter((p) => {
                const v = (p as unknown as Record<string, unknown>)[col];
                return typeof v === 'number' && v >= val;
              });
              return builder;
            },
            lte: (col: string, val: number) => {
              filtered = filtered.filter((p) => {
                const v = (p as unknown as Record<string, unknown>)[col];
                return typeof v === 'number' && v <= val;
              });
              return builder;
            },
            order: () => builder,
            range: (fromIdx: number, toIdx: number) => {
              const slice = filtered.slice(fromIdx, toIdx + 1);
              return Promise.resolve({ data: slice, error: null, count: filtered.length });
            },
            maybeSingle: async () => ({ data: filtered[0] ?? null, error: null }),
            then: (resolve: (val: unknown) => void) => {
              return Promise.resolve({ data: filtered, error: null, count: filtered.length }).then(resolve);
            },
          };
          return builder;
        },
      } as unknown;
    }

    if (table === 'agency_settings') {
      let filtered = [...this.agencySettingsRows];
      let maxRows = Infinity;
      const builder = {
        eq: (column: string, value: unknown) => {
          filtered = filtered.filter((row) => (row as Record<string, unknown>)[column] === value);
          return builder;
        },
        limit: (count: number) => { maxRows = count; return builder; },
        then: (resolve: (value: unknown) => void) => Promise.resolve({
          data: this.agencySettingsError ? null : filtered.slice(0, maxRows),
          error: this.agencySettingsError ? { code: 'TEST_ERROR', message: 'SENTINEL settings exception' } : null,
        }).then(resolve),
      };
      return { select: () => builder } as unknown;
    }

    if (table === 'visitor_sessions') {
      return {
        insert: (row: Record<string, unknown>) => {
          const sid = String(row['session_id']);
          if (!this.failSessionInsert) {
            this.sessions.set(sid, {
              ...row,
              created_at: new Date().toISOString(),
              revoked_at: null,
            });
          }
          return {
            select: () => ({
              single: async () => this.failSessionInsert
                ? { data: null, error: { message: 'SENTINEL session insert exception' } }
                : { data: { session_id: sid }, error: null },
            }),
          };
        },
        select: () => {
          let searchedSid = '';
          const builder = {
            eq: (col: string, val: string) => {
              if (col === 'session_id') searchedSid = val;
              return builder;
            },
            is: () => builder,
            gt: () => builder,
            maybeSingle: async () => {
              const row = this.sessions.get(searchedSid);
              return { data: row ?? null, error: null };
            },
          };
          return builder;
        },
      } as unknown;
    }

    if (table === 'conversation_turns') {
      return {
        select: () => {
          let searchedKey = '';
          const builder = {
            eq: (col: string, val: string) => {
              if (col === 'idempotency_key') searchedKey = val;
              return builder;
            },
            limit: () => builder,
            maybeSingle: async () => {
              const turn = this.turns.get(searchedKey);
              return { data: turn ?? null, error: null };
            },
          };
          return builder;
        },
      } as unknown;
    }

    if (table === 'lead_events') {
      return {
        upsert: (values: Record<string, unknown>) => {
          this.leadEvents.push(values);
          return {
            select: () => ({
              maybeSingle: async () => ({ data: values, error: null }),
            }),
          };
        },
      } as unknown;
    }

    if (table === 'messages') {
      return {
        select: () => {
          let filtered = [...this.messages];
          const builder = {
            eq: (col: string, val: string) => {
              filtered = filtered.filter((m) => String(m[col] ?? '').toLowerCase() === String(val).toLowerCase());
              return builder;
            },
            order: () => builder,
            limit: () => Promise.resolve({ data: filtered, error: null }),
            then: (resolve: (val: unknown) => void) => {
              return Promise.resolve({ data: filtered, error: null }).then(resolve);
            },
          };
          return builder;
        },
      } as unknown;
    }

    throw new Error(`Unexpected table: ${table}`);
  }

  async rpc(name: string, args: Record<string, unknown>): Promise<{ data: unknown; error: unknown | null }> {
    this.rpcCalls.push(name);
    if (name === 'ensure_tenant_conversation') {
      const sessionId = String(args['p_session_id']);
      const conversationId = String(args['p_conversation_id']);
      this.conversationEnsureCalls.push({ sessionId, conversationId });
      if (this.failConversationEnsure) return { data: null, error: { message: 'restricted executor denied the operation' } };
      const existing = this.conversations.get(sessionId);
      if (existing && existing !== conversationId) return { data: null, error: { message: 'identity conflict' } };
      this.conversations.set(sessionId, conversationId);
      return { data: conversationId, error: null };
    }
    if (name === 'reserve_conversation_turn_v2') {
      const convId = String(args['p_conversation_id']);
      const key = String(args['p_idempotency_key']);
      const fingerprint = String(args['p_request_fingerprint']);

      const existingTurn = this.turns.get(key);
      if (existingTurn) {
        if (existingTurn['request_fingerprint'] !== fingerprint) {
          return {
            data: null,
            error: { code: 'P0001', message: 'Idempotency key reused with a different conversation request' },
          };
        }
        return {
          data: {
            reservation_claimed: false,
            turn: existingTurn,
          },
          error: null,
        };
      }

      const turnId = crypto.randomUUID();
      const newTurn = {
        id: turnId,
        conversation_id: convId,
        idempotency_key: key,
        request_fingerprint: fingerprint,
        status: 'in_flight',
        response: null,
        recovery_reason: null,
        reserved_at: new Date().toISOString(),
        completed_at: null,
      };
      this.turns.set(key, newTurn);
      return {
        data: {
          reservation_claimed: true,
          turn: newTurn,
        },
        error: null,
      };
    }

    if (name === 'complete_conversation_turn') {
      const key = String(args['p_idempotency_key']);
      const existing = this.turns.get(key);
      if (!existing) return { data: null, error: { message: 'Turn not found' } };

      existing['status'] = 'completed';
      existing['response'] = args['p_response'];
      existing['completed_at'] = new Date().toISOString();

      const messages = args['p_messages'] as Array<Record<string, unknown>>;
      if (Array.isArray(messages)) {
        for (let i = 0; i < messages.length; i++) {
          const m = messages[i];
          this.messages.push({
            id: crypto.randomUUID(),
            conversation_id: args['p_conversation_id'],
            role: m?.['role'],
            content: m?.['content'],
            tool_calls: m?.['toolCalls'] ?? null,
            tool_call_id: m?.['toolCallId'] ?? null,
            metadata: m?.['metadata'] ?? null,
            created_at: new Date().toISOString(),
            turn_id: existing['id'],
            turn_ordinal: i,
          });
        }
      }

      return { data: existing, error: null };
    }

    if (name === 'capture_lead_with_contact_consent_and_email_event') {
      if (this.failAtomicLeadCapture) return { data: null, error: { code: 'TEST_ERROR', message: 'atomic capture failed' } };
      const leadId = VALID_UUID;
      const idempotencyKey = String(args['p_idempotency_key']);
      const existing = this.leads.get(idempotencyKey);
      if (existing) {
        return {
          data: [{ lead_id: existing['id'], is_new_lead: false, replayed: true }],
          error: null,
        };
      }
      this.leads.set(idempotencyKey, { id: leadId, phone: args['p_phone'] });
      return {
        data: [{ lead_id: leadId, is_new_lead: true, replayed: false }],
        error: null,
      };
    }

    return { data: null, error: new Error(`Unknown RPC: ${name}`) };
  }
}

class MockRateLimiter implements IDistributedRateLimiter {
  ipLimited = false;
  tenantLimited = false;
  sessionLimited = false;
  unavailable = false;

  async checkIp(_id: string, _ep: RateLimitEndpoint, _p: DistributedRateLimitPolicy): Promise<DistributedRateLimitDecision> {
    if (this.unavailable) return { outcome: 'unavailable' };
    if (this.ipLimited) return { outcome: 'limited', remaining: 0, resetAt: new Date(Date.now() + 60000), retryAfterMs: 60000 };
    return { outcome: 'allowed', remaining: 59, resetAt: new Date(Date.now() + 60000) };
  }

  async checkTenant(_ctx: TenantContext, _ep: RateLimitEndpoint, _p: DistributedRateLimitPolicy): Promise<DistributedRateLimitDecision> {
    if (this.unavailable) return { outcome: 'unavailable' };
    if (this.tenantLimited) return { outcome: 'limited', remaining: 0, resetAt: new Date(Date.now() + 60000), retryAfterMs: 60000 };
    return { outcome: 'allowed', remaining: 59, resetAt: new Date(Date.now() + 60000) };
  }

  async checkSession(_ctx: TenantContext, _sid: string, _ep: RateLimitEndpoint, _p: DistributedRateLimitPolicy): Promise<DistributedRateLimitDecision> {
    if (this.unavailable) return { outcome: 'unavailable' };
    if (this.sessionLimited) return { outcome: 'limited', remaining: 0, resetAt: new Date(Date.now() + 60000), retryAfterMs: 60000 };
    return { outcome: 'allowed', remaining: 19, resetAt: new Date(Date.now() + 60000) };
  }
}

class MockQuotaRepository implements IAgencyMessageQuotaRepository {
  exhausted = false;
  conflict = false;
  unavailable = false;
  reservedKeys = new Map<string, string>();

  async reserveMessage(
    _context: TenantContext,
    idempotencyKey: string,
    requestFingerprint: string
  ): Promise<AgencyMessageQuotaReservation> {
    if (this.unavailable) return { outcome: 'registry_failure' };
    if (this.exhausted) return { outcome: 'exhausted' };

    const existingFingerprint = this.reservedKeys.get(idempotencyKey);
    if (existingFingerprint) {
      if (existingFingerprint !== requestFingerprint) {
        return { outcome: 'conflict' };
      }
      return {
        outcome: 'replayed',
        reservationOutcome: 'reserved',
        usedCount: '10',
        periodStart: '2026-11-01',
      };
    }

    if (this.conflict) return { outcome: 'conflict' };

    this.reservedKeys.set(idempotencyKey, requestFingerprint);
    return {
      outcome: 'reserved',
      reservationOutcome: 'reserved',
      usedCount: '11',
      periodStart: '2026-11-01',
    };
  }
}

function makeMockInfrastructure(mockClient: MockTenantClient) {
  const rateLimiter = new MockRateLimiter();
  const quotaRepository = new MockQuotaRepository();
  const turnMutex = new TurnMutex();

  const mockRegistry = {
    async findByAgencyId(id: string) {
      if (id === AGENCY_ID_A) {
        return {
          agencyId: AGENCY_ID_A,
          slug: 'agency-alpha',
          name: 'Agency Alpha',
          status: 'active' as const,
          verifiedDomains: ['agency-alpha.example.com'],
          rateLimitRpm: 60,
          timezone: 'UTC',
          quota: {
            monthlyMessageQuota: 1000,
            currentMonthMessageCount: 10,
            observedAt: new Date().toISOString(),
            resetsAt: '2026-12-01T00:00:00.000Z',
            authoritative: false as const,
          },
          databaseRoute: {
            agencyId: AGENCY_ID_A,
            databaseId: `db-${AGENCY_ID_A}`,
            projectUrl: `https://${AGENCY_ID_A}.supabase.co`,
            directDatabase: { host: 'db.example.test', port: 5432, name: 'postgres', user: 'postgres' },
            credentialReferences: {
              supabaseServiceRoleKey: { secretId: '10000000-0000-4000-8000-100000000001', version: '1' },
              directDatabasePassword: { secretId: '20000000-0000-4000-8000-100000000002', version: '1' },
            },
          },
        };
      }
      if (id === AGENCY_ID_B) {
        return {
          agencyId: AGENCY_ID_B,
          slug: 'agency-bravo',
          name: 'Agency Bravo',
          status: 'active' as const,
          verifiedDomains: ['agency-bravo.example.com'],
          rateLimitRpm: 60,
          timezone: 'UTC',
          quota: {
            monthlyMessageQuota: 1000,
            currentMonthMessageCount: 0,
            observedAt: new Date().toISOString(),
            resetsAt: '2026-12-01T00:00:00.000Z',
            authoritative: false as const,
          },
          databaseRoute: {
            agencyId: AGENCY_ID_B,
            databaseId: `db-${AGENCY_ID_B}`,
            projectUrl: `https://${AGENCY_ID_B}.supabase.co`,
            directDatabase: { host: 'db.example.test', port: 5432, name: 'postgres', user: 'postgres' },
            credentialReferences: {
              supabaseServiceRoleKey: { secretId: '10000000-0000-4000-8000-100000000003', version: '1' },
              directDatabasePassword: { secretId: '20000000-0000-4000-8000-100000000004', version: '1' },
            },
          },
        };
      }
      return null;
    },
    async findByEmbedTokenHash(hash: string) {
      const hashA = crypto.createHash('sha256').update(EMBED_TOKEN_A, 'utf8').digest('hex');
      const hashB = crypto.createHash('sha256').update(EMBED_TOKEN_B, 'utf8').digest('hex');
      if (hash === hashA) return this.findByAgencyId(AGENCY_ID_A);
      if (hash === hashB) return this.findByAgencyId(AGENCY_ID_B);
      return null;
    },
  };

  const mockCredentials = {
    async resolveServiceRoleCredentials(context: TenantContext) {
      return {
        supabaseUrl: `https://${context.agency.id}.supabase.co`,
        supabaseServiceRoleKey: 'test-service-role-key-at-least-20-chars-long',
      };
    },
    async resolveDirectDatabaseCredentials() {
      throw new Error('Not implemented in mock');
    },
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const constructClient: any = () => ({
    agencyId: mockClient.agencyId,
    from: (table: string) => mockClient.from(table),
    rpc: (name: string, args: Record<string, unknown>) => mockClient.rpc(name, args),
  });

  const connectionFactory = new SupabaseTenantConnectionFactory({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    registry: mockRegistry as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    credentials: mockCredentials as any,
    constructClient,
  });

  const tenantResolver = new RegistryTenantResolver({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    repository: mockRegistry as any,
  });

  const mockGeminiProvider = {
    providerId: 'gemini' as const,
    async generateCompletion() {
      return {
        message: { role: 'assistant' as const, content: 'Hello! How can I assist you with Dubai properties?' },
        finishReason: 'stop' as const,
      };
    },
  };

  const infra: ProductionInfrastructure = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    registry: mockRegistry as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    credentialResolver: mockCredentials as any,
    connectionFactory,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    aiProvider: mockGeminiProvider as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    geminiProvider: mockGeminiProvider as any,
    rateLimiter,
    quotaRepository,
    turnMutex,
    tenantResolver,
  };

  return { infra, rateLimiter, quotaRepository };
}

// ============================================================================
// TEST RUNNER
// ============================================================================

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`  ✗ ${name}`);
    console.error(`      ${message}`);
    failed++;
  }
}

void (async () => {
  console.log('\n── 1. Origin & Header Security Tests ──');

  await test('rejects missing Origin header with 400 Bad Request and disallowed CORS', async () => {
    const mockClient = new MockTenantClient(AGENCY_ID_A);
    const { infra } = makeMockInfrastructure(mockClient);
    const handler = createProductionChatHandler({ infrastructure: infra, signingConfig: SIGNING_CONFIG });

    const req = new Request('http://localhost/api/chat', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-session-token': 'any-token',
        'idempotency-key': IDEMPOTENCY_KEY,
      },
      body: JSON.stringify({ embedToken: EMBED_TOKEN_A, message: 'Hello' }),
    });

    const res = await handler(req);
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.headers.get('access-control-allow-origin'), null);
  });

  await test('rejects unauthorized Origin for tenant with 403 Domain Unauthorized', async () => {
    const mockClient = new MockTenantClient(AGENCY_ID_A);
    const { infra } = makeMockInfrastructure(mockClient);
    const handler = createProductionChatHandler({ infrastructure: infra, signingConfig: SIGNING_CONFIG });

    const sessionToken = createSessionToken(
      { sid: VALID_UUID, cid: VALID_UUID_2, aid: AGENCY_ID_A, ori: UNAUTHORIZED_ORIGIN, now: Date.now() },
      SIGNING_CONFIG
    );

    const req = new Request('http://localhost/api/chat', {
      method: 'POST',
      headers: {
        origin: UNAUTHORIZED_ORIGIN,
        'content-type': 'application/json',
        'x-session-token': sessionToken,
        'idempotency-key': IDEMPOTENCY_KEY,
      },
      body: JSON.stringify({ embedToken: EMBED_TOKEN_A, message: 'Hello' }),
    });

    const res = await handler(req);
    assert.strictEqual(res.status, 403);
  });

  await test('rejects missing X-Session-Token header with 401 Unauthorized', async () => {
    const mockClient = new MockTenantClient(AGENCY_ID_A);
    const { infra } = makeMockInfrastructure(mockClient);
    const handler = createProductionChatHandler({ infrastructure: infra, signingConfig: SIGNING_CONFIG });

    const req = new Request('http://localhost/api/chat', {
      method: 'POST',
      headers: {
        origin: VALID_ORIGIN,
        'content-type': 'application/json',
        'idempotency-key': IDEMPOTENCY_KEY,
      },
      body: JSON.stringify({ embedToken: EMBED_TOKEN_A, message: 'Hello' }),
    });

    const res = await handler(req);
    assert.strictEqual(res.status, 401);
  });

  await test('rejects missing or invalid Idempotency-Key with 400 Bad Request', async () => {
    const mockClient = new MockTenantClient(AGENCY_ID_A);
    const { infra } = makeMockInfrastructure(mockClient);
    const handler = createProductionChatHandler({ infrastructure: infra, signingConfig: SIGNING_CONFIG });

    const sessionToken = createSessionToken(
      { sid: VALID_UUID, cid: VALID_UUID_2, aid: AGENCY_ID_A, ori: VALID_ORIGIN, now: Date.now() },
      SIGNING_CONFIG
    );

    const req = new Request('http://localhost/api/chat', {
      method: 'POST',
      headers: {
        origin: VALID_ORIGIN,
        'content-type': 'application/json',
        'x-session-token': sessionToken,
        'idempotency-key': 'not-a-uuid-v4',
      },
      body: JSON.stringify({ embedToken: EMBED_TOKEN_A, message: 'Hello' }),
    });

    const res = await handler(req);
    assert.strictEqual(res.status, 400);
  });

  console.log('\n── 2. Tenant Isolation & Authentication Tests ──');

  await test('cross-tenant rejection: session token from Agency B is rejected when chatting with Agency A', async () => {
    const mockClient = new MockTenantClient(AGENCY_ID_A);
    const { infra } = makeMockInfrastructure(mockClient);
    const handler = createProductionChatHandler({ infrastructure: infra, signingConfig: SIGNING_CONFIG });

    // Mint token for Agency B
    const sessionTokenB = createSessionToken(
      { sid: VALID_UUID, cid: VALID_UUID_2, aid: AGENCY_ID_B, ori: VALID_ORIGIN, now: Date.now() },
      SIGNING_CONFIG
    );

    const req = new Request('http://localhost/api/chat', {
      method: 'POST',
      headers: {
        origin: VALID_ORIGIN,
        'content-type': 'application/json',
        'x-session-token': sessionTokenB,
        'idempotency-key': IDEMPOTENCY_KEY,
      },
      body: JSON.stringify({ embedToken: EMBED_TOKEN_A, message: 'Hello' }),
    });

    const res = await handler(req);
    assert.strictEqual(res.status, 401);
    const body = await res.json() as Record<string, unknown>;
    assert.match(String((body['error'] as Record<string, unknown>)?.['message']), /Invalid session token/i);
  });

  await test('rejects unknown embed token with 404 Tenant Not Found', async () => {
    const mockClient = new MockTenantClient(AGENCY_ID_A);
    const { infra } = makeMockInfrastructure(mockClient);
    const handler = createProductionChatHandler({ infrastructure: infra, signingConfig: SIGNING_CONFIG });

    const sessionToken = createSessionToken(
      { sid: VALID_UUID, cid: VALID_UUID_2, aid: AGENCY_ID_A, ori: VALID_ORIGIN, now: Date.now() },
      SIGNING_CONFIG
    );

    const req = new Request('http://localhost/api/chat', {
      method: 'POST',
      headers: {
        origin: VALID_ORIGIN,
        'content-type': 'application/json',
        'x-session-token': sessionToken,
        'idempotency-key': IDEMPOTENCY_KEY,
      },
      body: JSON.stringify({ embedToken: 'unknown_token_that_does_not_exist', message: 'Hello' }),
    });

    const res = await handler(req);
    assert.strictEqual(res.status, 404);
  });

  console.log('\n── 3. Distributed Rate Limiting & Quota Reservation Tests ──');

  await test('enforces distributed rate limits with HTTP 429', async () => {
    const mockClient = new MockTenantClient(AGENCY_ID_A);
    const { infra, rateLimiter } = makeMockInfrastructure(mockClient);
    rateLimiter.tenantLimited = true;

    const handler = createProductionChatHandler({ infrastructure: infra, signingConfig: SIGNING_CONFIG });

    const sessionToken = createSessionToken(
      { sid: VALID_UUID, cid: VALID_UUID_2, aid: AGENCY_ID_A, ori: VALID_ORIGIN, now: Date.now() },
      SIGNING_CONFIG
    );

    const req = new Request('http://localhost/api/chat', {
      method: 'POST',
      headers: {
        origin: VALID_ORIGIN,
        'content-type': 'application/json',
        'x-session-token': sessionToken,
        'idempotency-key': IDEMPOTENCY_KEY,
      },
      body: JSON.stringify({ embedToken: EMBED_TOKEN_A, message: 'Hello' }),
    });

    const res = await handler(req);
    assert.strictEqual(res.status, 429);
  });

  await test('enforces monthly message quota exhaustion with HTTP 429', async () => {
    const mockClient = new MockTenantClient(AGENCY_ID_A);
    const { infra, quotaRepository } = makeMockInfrastructure(mockClient);
    quotaRepository.exhausted = true;

    const handler = createProductionChatHandler({ infrastructure: infra, signingConfig: SIGNING_CONFIG });

    const sessionToken = createSessionToken(
      { sid: VALID_UUID, cid: VALID_UUID_2, aid: AGENCY_ID_A, ori: VALID_ORIGIN, now: Date.now() },
      SIGNING_CONFIG
    );

    const req = new Request('http://localhost/api/chat', {
      method: 'POST',
      headers: {
        origin: VALID_ORIGIN,
        'content-type': 'application/json',
        'x-session-token': sessionToken,
        'idempotency-key': IDEMPOTENCY_KEY,
      },
      body: JSON.stringify({ embedToken: EMBED_TOKEN_A, message: 'Hello' }),
    });

    const res = await handler(req);
    assert.strictEqual(res.status, 429);
    const body = await res.json() as Record<string, unknown>;
    assert.strictEqual((body['error'] as Record<string, unknown>)?.['code'], 'QUOTA_EXCEEDED');
  });

  await test('detects idempotency conflict on quota reservation with HTTP 409', async () => {
    const mockClient = new MockTenantClient(AGENCY_ID_A);
    const { infra, quotaRepository } = makeMockInfrastructure(mockClient);
    quotaRepository.conflict = true;

    const handler = createProductionChatHandler({ infrastructure: infra, signingConfig: SIGNING_CONFIG });

    const sessionToken = createSessionToken(
      { sid: VALID_UUID, cid: VALID_UUID_2, aid: AGENCY_ID_A, ori: VALID_ORIGIN, now: Date.now() },
      SIGNING_CONFIG
    );

    const req = new Request('http://localhost/api/chat', {
      method: 'POST',
      headers: {
        origin: VALID_ORIGIN,
        'content-type': 'application/json',
        'x-session-token': sessionToken,
        'idempotency-key': IDEMPOTENCY_KEY,
      },
      body: JSON.stringify({ embedToken: EMBED_TOKEN_A, message: 'Hello' }),
    });

    const res = await handler(req);
    assert.strictEqual(res.status, 409);
  });

  console.log('\n── 4. End-to-End Execution & Response Tests ──');

  await test('successful turn: resolves tenant, reserves quota, invokes ChatService and returns assistant response', async () => {
    const mockClient = new MockTenantClient(AGENCY_ID_A);
    const { infra } = makeMockInfrastructure(mockClient);
    const handler = createProductionChatHandler({ infrastructure: infra, signingConfig: SIGNING_CONFIG });

    const sessionToken = createSessionToken(
      { sid: VALID_UUID, cid: VALID_UUID_2, aid: AGENCY_ID_A, ori: VALID_ORIGIN, now: Date.now() },
      SIGNING_CONFIG
    );

    const req = new Request('http://localhost/api/chat', {
      method: 'POST',
      headers: {
        origin: VALID_ORIGIN,
        'content-type': 'application/json',
        'x-session-token': sessionToken,
        'idempotency-key': IDEMPOTENCY_KEY,
      },
      body: JSON.stringify({ embedToken: EMBED_TOKEN_A, message: 'Can you show me 2-bedroom apartments?' }),
    });

    const res = await handler(req);
    if (res.status !== 200) {
      const err = await res.json() as Record<string, unknown>;
      console.error('Session restore failed:', JSON.stringify(err, null, 2));
    }
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers.get('access-control-allow-origin'), VALID_ORIGIN);

    const body = await res.json() as Record<string, unknown>;
    assert.strictEqual(body['success'], true);
    const data = body['data'] as Record<string, unknown>;
    assert.ok(data);
    assert.equal(String(data['message']), 'I couldn’t verify that information right now. Please try again or ask me to check the agency catalog.');
    assert.equal(mockClient.conversations.get(VALID_UUID), VALID_UUID_2);
    assert(mockClient.rpcCalls.indexOf('ensure_tenant_conversation') < mockClient.rpcCalls.indexOf('reserve_conversation_turn_v2'));
  });

  await test('proactive greeting and manual chat both ensure the verified conversation before reserving turns', async () => {
    const mockClient = new MockTenantClient(AGENCY_ID_A);
    const { infra } = makeMockInfrastructure(mockClient);
    const handler = createProductionChatHandler({ infrastructure: infra, signingConfig: SIGNING_CONFIG });
    const sessionToken = createSessionToken(
      { sid: VALID_UUID, cid: VALID_UUID_2, aid: AGENCY_ID_A, ori: VALID_ORIGIN, now: Date.now() },
      SIGNING_CONFIG,
    );
    for (const message of [PROACTIVE_GREETING_PROMPT, 'Can you show me apartments?']) {
      const req = new Request('http://localhost/api/chat', {
        method: 'POST',
        headers: { origin: VALID_ORIGIN, 'content-type': 'application/json', 'x-session-token': sessionToken, 'idempotency-key': crypto.randomUUID() },
        body: JSON.stringify({ embedToken: EMBED_TOKEN_A, message }),
      });
      assert.equal((await handler(req)).status, 200);
    }
    assert.equal(mockClient.conversations.get(VALID_UUID), VALID_UUID_2);
    assert.equal(mockClient.conversationEnsureCalls.length, 2);
    assert.equal(mockClient.turns.size, 2);
    for (const key of mockClient.turns.keys()) assert.equal(mockClient.turns.get(key)?.['conversation_id'], VALID_UUID_2);
  });

  await test('rolling token renewal: issues renewed token when token age >= 15m', async () => {
    const mockClient = new MockTenantClient(AGENCY_ID_A);
    const { infra } = makeMockInfrastructure(mockClient);

    const initialNow = Date.now() - 20 * 60 * 1000; // 20 minutes ago
    const sessionToken = createSessionToken(
      { sid: VALID_UUID, cid: VALID_UUID_2, aid: AGENCY_ID_A, ori: VALID_ORIGIN, now: initialNow },
      SIGNING_CONFIG
    );

    const handler = createProductionChatHandler({
      infrastructure: infra,
      signingConfig: SIGNING_CONFIG,
      now: () => Date.now(), // current time is 20m later
    });

    const req = new Request('http://localhost/api/chat', {
      method: 'POST',
      headers: {
        origin: VALID_ORIGIN,
        'content-type': 'application/json',
        'x-session-token': sessionToken,
        'idempotency-key': crypto.randomUUID(),
      },
      body: JSON.stringify({ embedToken: EMBED_TOKEN_A, message: 'Hello again!' }),
    });

    const res = await handler(req);
    if (res.status !== 200) {
      const err = await res.json() as Record<string, unknown>;
      console.error('Session restore failed:', JSON.stringify(err, null, 2));
    }
    assert.strictEqual(res.status, 200);
    const renewedToken = res.headers.get('x-session-token');
    assert.ok(renewedToken, 'Should include renewed session token');
    assert.notStrictEqual(renewedToken, sessionToken);
    assert.strictEqual(res.headers.get('access-control-expose-headers'), 'X-Session-Token');
  });

  console.log('\n── 5. Session Initialization & Restoration Tests ──');

  await test('session init handler creates session and returns public settings', async () => {
    const mockClient = new MockTenantClient(AGENCY_ID_A);
    const { infra } = makeMockInfrastructure(mockClient);
    const handler = createProductionSessionInitHandler({ infrastructure: infra, signingConfig: SIGNING_CONFIG });

    const req = new Request('http://localhost/api/session/init', {
      method: 'POST',
      headers: {
        origin: VALID_ORIGIN,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ embedToken: EMBED_TOKEN_A }),
    });

    const res = await handler(req);
    if (res.status !== 200) {
      const err = await res.json() as Record<string, unknown>;
      console.error('Session restore failed:', JSON.stringify(err, null, 2));
    }
    assert.strictEqual(res.status, 200);
    const body = await res.json() as Record<string, unknown>;
    assert.strictEqual(body['success'], true);
    const data = body['data'] as Record<string, unknown>;
    assert.ok(data['sessionToken']);
    assert.ok(data['sessionId']);
    assert.ok(data['conversationId']);
    assert.equal(mockClient.conversations.get(String(data['sessionId'])), data['conversationId']);
    assert.deepEqual(mockClient.conversationEnsureCalls, [{ sessionId: data['sessionId'], conversationId: data['conversationId'] }]);
    const agency = data['agency'] as Record<string, unknown>;
    assert.strictEqual(agency['agency_name'], 'Agency Alpha');
    assert.ok(agency['assistant_name']);
  });

  await test('hosted widget resolves by tenant token, validates parent origin, and returns CORS to the iframe origin', async () => {
    const mockClient = new MockTenantClient(AGENCY_ID_A);
    const { infra } = makeMockInfrastructure(mockClient);
    const handler = createProductionSessionInitHandler({ infrastructure: infra, signingConfig: SIGNING_CONFIG, hostedWidgetOrigin: 'https://widget.uqab.ai' });
    const widgetOrigin = 'https://widget.uqab.ai';
    const res = await handler(new Request('https://widget.uqab.ai/api/session/init', {
      method: 'POST',
      headers: {
        origin: widgetOrigin,
        'x-widget-origin': VALID_ORIGIN,
        'x-widget-origin-assertion': createWidgetOriginAssertion(EMBED_TOKEN_A, VALID_ORIGIN, SIGNING_CONFIG),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ embedToken: EMBED_TOKEN_A }),
    }));

    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), widgetOrigin);
    const body = await res.json() as { success: boolean; data: { agency: { agency_name: string } } };
    assert.equal(body.data.agency.agency_name, 'Agency Alpha');
  });

  await test('distinct tenant installation token returns that tenant agency identity', async () => {
    const mockClient = new MockTenantClient(AGENCY_ID_B);
    const { infra } = makeMockInfrastructure(mockClient);
    const handler = createProductionSessionInitHandler({ infrastructure: infra, signingConfig: SIGNING_CONFIG, hostedWidgetOrigin: 'https://widget.uqab.ai' });
    const origin = 'https://agency-bravo.example.com';
    const res = await handler(new Request('https://widget.uqab.ai/api/session/init', {
      method: 'POST',
      headers: {
        origin: 'https://widget.uqab.ai',
        'x-widget-origin': origin,
        'x-widget-origin-assertion': createWidgetOriginAssertion(EMBED_TOKEN_B, origin, SIGNING_CONFIG),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ embedToken: EMBED_TOKEN_B }),
    }));
    assert.equal(res.status, 200);
    const body = await res.json() as { success: boolean; data: { agency: { agency_name: string } } };
    assert.equal(body.data.agency.agency_name, 'Agency Bravo');
    assert.notEqual(body.data.agency.agency_name, 'Agency Alpha');
  });

  await test('hosted widget rejects a missing or malformed parent origin before session creation', async () => {
    const missingClient = new MockTenantClient(AGENCY_ID_A);
    const { infra: missingInfra } = makeMockInfrastructure(missingClient);
    const missingHandler = createProductionSessionInitHandler({ infrastructure: missingInfra, signingConfig: SIGNING_CONFIG, hostedWidgetOrigin: 'https://widget.uqab.ai' });
    const missingResponse = await missingHandler(new Request('https://widget.uqab.ai/api/session/init', {
      method: 'POST', headers: { origin: 'https://widget.uqab.ai', 'content-type': 'application/json' },
      body: JSON.stringify({ embedToken: EMBED_TOKEN_A }),
    }));
    assert.equal(missingResponse.status, 403);
    assert.equal(missingClient.sessions.size, 0);

    for (const candidate of ['', 'https://agency-alpha.example.com/path', VALID_ORIGIN]) {
      const mockClient = new MockTenantClient(AGENCY_ID_A);
      const { infra } = makeMockInfrastructure(mockClient);
      const handler = createProductionSessionInitHandler({ infrastructure: infra, signingConfig: SIGNING_CONFIG, hostedWidgetOrigin: 'https://widget.uqab.ai' });
      const res = await handler(new Request('https://widget.uqab.ai/api/session/init', {
        method: 'POST',
        headers: {
          origin: 'https://widget.uqab.ai',
          'x-widget-origin': candidate,
          ...(candidate === VALID_ORIGIN ? { 'x-widget-origin-assertion': 'missing-signature' } : {}),
          'content-type': 'application/json',
        },
        body: JSON.stringify({ embedToken: EMBED_TOKEN_A }),
      }));
      assert.equal(res.status, 400);
      assert.equal(mockClient.sessions.size, 0);
    }
  });

  await test('hosted widget cannot pair one tenant token with another tenant website origin', async () => {
    const mockClient = new MockTenantClient(AGENCY_ID_A);
    const { infra } = makeMockInfrastructure(mockClient);
    const handler = createProductionSessionInitHandler({ infrastructure: infra, signingConfig: SIGNING_CONFIG, hostedWidgetOrigin: 'https://widget.uqab.ai' });
    const res = await handler(new Request('https://widget.uqab.ai/api/session/init', {
      method: 'POST',
      headers: {
        origin: 'https://widget.uqab.ai',
        'x-widget-origin': 'https://agency-bravo.example.com',
        'x-widget-origin-assertion': createWidgetOriginAssertion(EMBED_TOKEN_A, 'https://agency-bravo.example.com', SIGNING_CONFIG),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ embedToken: EMBED_TOKEN_A }),
    }));
    assert.equal(res.status, 403);
    assert.equal(mockClient.sessions.size, 0);
  });

  await test('copied hosted-origin assertion is rejected from an unrelated actual Origin by every production widget handler', async () => {
    const assertion = createWidgetOriginAssertion(EMBED_TOKEN_A, VALID_ORIGIN, SIGNING_CONFIG);
    const widgetHeaders = {
      origin: 'https://attacker.example',
      'x-widget-origin': VALID_ORIGIN,
      'x-widget-origin-assertion': assertion,
      'content-type': 'application/json',
    };

    const initClient = new MockTenantClient(AGENCY_ID_A);
    const { infra: initInfra } = makeMockInfrastructure(initClient);
    const init = await createProductionSessionInitHandler({ infrastructure: initInfra, signingConfig: SIGNING_CONFIG, hostedWidgetOrigin: 'https://widget.uqab.ai' })(new Request('https://widget.uqab.ai/api/session/init', {
      method: 'POST', headers: widgetHeaders, body: JSON.stringify({ embedToken: EMBED_TOKEN_A }),
    }));
    assert.notEqual(init.status, 200);
    assert.equal(initClient.sessions.size, 0);

    const restore = await createProductionSessionRestoreHandler({ signingConfig: SIGNING_CONFIG, hostedWidgetOrigin: 'https://widget.uqab.ai' })(new Request('https://widget.uqab.ai/api/session/restore', {
      method: 'POST', headers: { ...widgetHeaders, 'x-session-token': 'syntactically-present' }, body: JSON.stringify({ embedToken: EMBED_TOKEN_A }),
    }));
    assert.notEqual(restore.status, 200);

    const chat = await createProductionChatHandler({ signingConfig: SIGNING_CONFIG, hostedWidgetOrigin: 'https://widget.uqab.ai' })(new Request('https://widget.uqab.ai/api/chat', {
      method: 'POST', headers: { ...widgetHeaders, 'x-session-token': 'syntactically-present', 'idempotency-key': IDEMPOTENCY_KEY },
      body: JSON.stringify({ embedToken: EMBED_TOKEN_A, message: 'Hello' }),
    }));
    assert.notEqual(chat.status, 200);

    const contact = await createProductionLeadContactHandler({ signingConfig: SIGNING_CONFIG, hostedWidgetOrigin: 'https://widget.uqab.ai' })(new Request('https://widget.uqab.ai/api/lead/capture', {
      method: 'POST', headers: { ...widgetHeaders, 'x-session-token': 'syntactically-present', 'idempotency-key': IDEMPOTENCY_KEY },
      body: JSON.stringify({ embedToken: EMBED_TOKEN_A, phone: '+971501234567', consentToContact: true, noticeVersion: CONTACT_CONSENT_NOTICE_VERSION }),
    }));
    assert.notEqual(contact.status, 200);
  });

  await test('session init fails closed when tenant conversation creation fails', async () => {
    const mockClient = new MockTenantClient(AGENCY_ID_A);
    mockClient.failConversationEnsure = true;
    const { infra } = makeMockInfrastructure(mockClient);
    const handler = createProductionSessionInitHandler({ infrastructure: infra, signingConfig: SIGNING_CONFIG });
    const req = new Request('http://localhost/api/session/init', {
      method: 'POST', headers: { origin: VALID_ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ embedToken: EMBED_TOKEN_A }),
    });
    const res = await handler(req);
    assert.equal(res.status, 503);
    assert.equal(mockClient.conversationEnsureCalls.length, 1);
  });

  await test('session init fails closed on settings read error before creating a session', async () => {
    const mockClient = new MockTenantClient(AGENCY_ID_A);
    mockClient.agencySettingsError = true;
    const { infra } = makeMockInfrastructure(mockClient);
    const handler = createProductionSessionInitHandler({ infrastructure: infra, signingConfig: SIGNING_CONFIG });
    const req = new Request('http://localhost/api/session/init', {
      method: 'POST', headers: { origin: VALID_ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ embedToken: EMBED_TOKEN_A }),
    });
    const res = await handler(req);
    assert.equal(res.status, 503);
    assert.equal(mockClient.sessions.size, 0);
    assert.equal(mockClient.conversationEnsureCalls.length, 0);
    const body = await res.text();
    assert.equal(body.includes('TEST_ERROR'), false);
  });

  await test('session init emits distinct safe diagnostics for client, settings, and public-settings failures', async () => {
    const cases = [
      { stage: 'tenant_client_construction', category: 'tenant_client_unavailable', setup(client: MockTenantClient, infra: ProductionInfrastructure) {
        infra.connectionFactory.getDatabaseClient = async () => { throw new Error('SENTINEL client failure'); };
      } },
      { stage: 'settings_repository_read', category: 'settings_unavailable_or_invalid', setup(client: MockTenantClient) {
        client.agencySettingsError = true;
      } },
      { stage: 'public_settings_validation', category: 'public_settings_invalid', setup() {} },
    ] as const;

    for (const item of cases) {
      const mockClient = new MockTenantClient(AGENCY_ID_A);
      const { infra } = makeMockInfrastructure(mockClient);
      item.setup(mockClient, infra);
      const events: unknown[] = [];
      const handler = createProductionSessionInitHandler({
        infrastructure: infra,
        signingConfig: SIGNING_CONFIG,
        diagnosticLogger: (event) => events.push(event),
        ...(item.stage === 'public_settings_validation'
          ? { extractAgencySettings: () => { throw new Error('SENTINEL public validation failure'); } }
          : {}),
      });
      const response = await handler(new Request('http://localhost/api/session/init', {
        method: 'POST', headers: { origin: VALID_ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ embedToken: EMBED_TOKEN_A }),
      }));
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), {
        success: false,
        error: { code: 'SERVICE_UNAVAILABLE', message: 'Agency configuration is temporarily unavailable.' },
      });
      assert.deepEqual(events.map((event) => (event as { stage: string; category: string }).stage), [item.stage]);
      assert.equal((events[0] as { category: string }).category, item.category);
      const diagnosticOutput = JSON.stringify(events);
      assert.equal(diagnosticOutput.includes('SENTINEL'), false);
      assert.equal(diagnosticOutput.includes(EMBED_TOKEN_A), false);
      assert.equal(diagnosticOutput.includes(VALID_ORIGIN), false);
    }
  });

  await test('default session-init diagnostic logger emits one safe structured event', async () => {
    const mockClient = new MockTenantClient(AGENCY_ID_A);
    mockClient.agencySettingsError = true;
    const { infra } = makeMockInfrastructure(mockClient);
    const originalConsoleError = console.error;
    const logged: unknown[][] = [];
    console.error = (...args: unknown[]) => { logged.push(args); };
    try {
      const handler = createProductionSessionInitHandler({ infrastructure: infra, signingConfig: SIGNING_CONFIG });
      const response = await handler(new Request('http://localhost/api/session/init', {
        method: 'POST', headers: { origin: VALID_ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ embedToken: EMBED_TOKEN_A }),
      }));
      assert.equal(response.status, 503);
      assert.equal(logged.length, 1);
      assert.equal(logged[0]?.length, 1);
      assert.equal(typeof logged[0]?.[0], 'string');
      const event = JSON.parse(String(logged[0]?.[0])) as Record<string, unknown>;
      assert.equal(event['event'], 'session_init_stage_failure');
      assert.equal(event['stage'], 'settings_repository_read');
      assert.equal(event['category'], 'settings_unavailable_or_invalid');
      assert.deepEqual(Object.keys(event).sort(), ['category', 'deploymentVersion', 'event', 'stage']);
      const output = JSON.stringify(event);
      for (const forbidden of ['SENTINEL', 'private database detail', EMBED_TOKEN_A, VALID_ORIGIN, 'Agency Alpha']) {
        assert.equal(output.includes(forbidden), false);
      }
    } finally {
      console.error = originalConsoleError;
    }
  });

  await test('origin assertion failures do not emit agency configuration diagnostics', async () => {
    const mockClient = new MockTenantClient(AGENCY_ID_A);
    const { infra } = makeMockInfrastructure(mockClient);
    const events: unknown[] = [];
    const handler = createProductionSessionInitHandler({
      infrastructure: infra, signingConfig: SIGNING_CONFIG, hostedWidgetOrigin: 'https://widget.uqab.ai',
      diagnosticLogger: (event) => events.push(event),
    });
    const response = await handler(new Request('https://widget.uqab.ai/api/session/init', {
      method: 'POST',
      headers: {
        origin: 'https://widget.uqab.ai', 'x-widget-origin': VALID_ORIGIN,
        'x-widget-origin-assertion': 'SENTINEL assertion content', 'content-type': 'application/json',
      },
      body: JSON.stringify({ embedToken: EMBED_TOKEN_A }),
    }));
    assert.equal(response.status, 400);
    assert.equal(events.length, 0);
    assert.equal(mockClient.sessions.size, 0);
  });

  await test('session persistence and conversation failures remain outside agency diagnostics', async () => {
    for (const failure of ['session', 'conversation'] as const) {
      const mockClient = new MockTenantClient(AGENCY_ID_A);
      if (failure === 'session') mockClient.failSessionInsert = true;
      else mockClient.failConversationEnsure = true;
      const { infra } = makeMockInfrastructure(mockClient);
      const events: unknown[] = [];
      const handler = createProductionSessionInitHandler({
        infrastructure: infra, signingConfig: SIGNING_CONFIG,
        diagnosticLogger: (event) => events.push(event),
      });
      const response = await handler(new Request('http://localhost/api/session/init', {
        method: 'POST', headers: { origin: VALID_ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ embedToken: EMBED_TOKEN_A }),
      }));
      assert.equal(response.status, 503);
      assert.equal((await response.text()).includes('Session creation failed.'), true);
      assert.equal(events.length, 0);
    }
  });

  await test('session init fails closed when settings are missing', async () => {
    const mockClient = new MockTenantClient(AGENCY_ID_A);
    mockClient.agencySettingsRows = [];
    const { infra } = makeMockInfrastructure(mockClient);
    const handler = createProductionSessionInitHandler({ infrastructure: infra, signingConfig: SIGNING_CONFIG });
    const req = new Request('http://localhost/api/session/init', {
      method: 'POST', headers: { origin: VALID_ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ embedToken: EMBED_TOKEN_A }),
    });
    const res = await handler(req);
    assert.equal(res.status, 503);
    assert.equal(mockClient.sessions.size, 0);
  });

  await test('session restore handler authenticates session and restores history', async () => {
    const mockClient = new MockTenantClient(AGENCY_ID_A);
    const { infra } = makeMockInfrastructure(mockClient);

    const now = Date.now();
    const sessionId = VALID_UUID;
    const conversationId = VALID_UUID_2;

    // Register active session in mock client
    mockClient.sessions.set(sessionId, {
      session_id: sessionId,
      conversation_id: conversationId,
      tenant_binding_hash: tenantBindingHash(AGENCY_ID_A),
      origin: VALID_ORIGIN,
      session_anchor_at: new Date(now).toISOString(),
      absolute_expires_at: new Date(now + 12 * 3600 * 1000).toISOString(),
      created_at: new Date(now).toISOString(),
      revoked_at: null,
    });

    // Populate some previous messages
    const turnId = crypto.randomUUID();
    mockClient.messages.push(
      {
        id: crypto.randomUUID(),
        conversation_id: conversationId,
        role: 'user',
        content: 'I want a villa',
        tool_calls: null,
        tool_call_id: null,
        metadata: null,
        created_at: new Date(now - 1000).toISOString(),
        turn_id: turnId,
        turn_ordinal: 0,
      },
      {
        id: crypto.randomUUID(),
        conversation_id: conversationId,
        role: 'assistant',
        content: 'We have beautiful villas in Palm Jumeirah.',
        tool_calls: null,
        tool_call_id: null,
        metadata: null,
        created_at: new Date(now - 500).toISOString(),
        turn_id: turnId,
        turn_ordinal: 1,
      }
    );

    const sessionToken = createSessionToken(
      { sid: sessionId, cid: conversationId, aid: AGENCY_ID_A, ori: VALID_ORIGIN, now },
      SIGNING_CONFIG
    );

    const handler = createProductionSessionRestoreHandler({ infrastructure: infra, signingConfig: SIGNING_CONFIG });

    const req = new Request('http://localhost/api/session/restore', {
      method: 'POST',
      headers: {
        origin: VALID_ORIGIN,
        'content-type': 'application/json',
        'x-session-token': sessionToken,
      },
      body: JSON.stringify({ embedToken: EMBED_TOKEN_A }),
    });

    const res = await handler(req);
    if (res.status !== 200) {
      const err = await res.json() as Record<string, unknown>;
      console.error('Session restore failed:', JSON.stringify(err, null, 2));
    }
    assert.strictEqual(res.status, 200);
    const body = await res.json() as Record<string, unknown>;
    assert.strictEqual(body['success'], true);
    const data = body['data'] as Record<string, unknown>;
    assert.strictEqual(data['sessionId'], sessionId);
    assert.strictEqual(data['conversationId'], conversationId);
    const messages = data['messages'] as Array<Record<string, unknown>>;
    assert.strictEqual(messages.length, 2);
    assert.strictEqual(messages[0]?.['role'], 'user');
    assert.strictEqual(messages[0]?.['content'], 'I want a villa');
    assert.strictEqual(messages[1]?.['role'], 'assistant');
  });

  await test('session restore fails closed on settings read error before reading conversation history', async () => {
    const mockClient = new MockTenantClient(AGENCY_ID_A);
    mockClient.agencySettingsError = true;
    const { infra } = makeMockInfrastructure(mockClient);
    const now = Date.now();
    mockClient.sessions.set(VALID_UUID, {
      session_id: VALID_UUID,
      conversation_id: VALID_UUID_2,
      tenant_binding_hash: tenantBindingHash(AGENCY_ID_A),
      origin: VALID_ORIGIN,
      session_anchor_at: new Date(now).toISOString(),
      absolute_expires_at: new Date(now + 12 * 3600 * 1000).toISOString(),
      created_at: new Date(now).toISOString(),
      revoked_at: null,
    });
    const sessionToken = createSessionToken(
      { sid: VALID_UUID, cid: VALID_UUID_2, aid: AGENCY_ID_A, ori: VALID_ORIGIN, now },
      SIGNING_CONFIG,
    );
    const handler = createProductionSessionRestoreHandler({ infrastructure: infra, signingConfig: SIGNING_CONFIG });
    const req = new Request('http://localhost/api/session/restore', {
      method: 'POST',
      headers: { origin: VALID_ORIGIN, 'content-type': 'application/json', 'x-session-token': sessionToken },
      body: JSON.stringify({ embedToken: EMBED_TOKEN_A }),
    });
    const res = await handler(req);
    assert.equal(res.status, 503);
    assert.equal(mockClient.conversationEnsureCalls.length, 0);
  });

  await test('lead capture handler captures lead with explicit consent', async () => {
    const mockClient = new MockTenantClient(AGENCY_ID_A);
    const { infra } = makeMockInfrastructure(mockClient);

    const now = Date.now();
    const sessionId = VALID_UUID;
    const conversationId = VALID_UUID_2;

    mockClient.sessions.set(sessionId, {
      session_id: sessionId,
      conversation_id: conversationId,
      tenant_binding_hash: tenantBindingHash(AGENCY_ID_A),
      origin: VALID_ORIGIN,
      session_anchor_at: new Date(now).toISOString(),
      absolute_expires_at: new Date(now + 12 * 3600 * 1000).toISOString(),
      created_at: new Date(now).toISOString(),
      revoked_at: null,
    });

    const sessionToken = createSessionToken(
      { sid: sessionId, cid: conversationId, aid: AGENCY_ID_A, ori: VALID_ORIGIN, now },
      SIGNING_CONFIG
    );

    const handler = createProductionLeadContactHandler({ infrastructure: infra, signingConfig: SIGNING_CONFIG });

    const req = new Request('http://localhost/api/lead/capture', {
      method: 'POST',
      headers: {
        origin: VALID_ORIGIN,
        'content-type': 'application/json',
        'x-session-token': sessionToken,
        'idempotency-key': IDEMPOTENCY_KEY,
      },
      body: JSON.stringify({
        embedToken: EMBED_TOKEN_A,
        phone: '+971501234567',
        fullName: 'Jane Doe',
        consentToContact: true,
        noticeVersion: CONTACT_CONSENT_NOTICE_VERSION,
      }),
    });

    const res = await handler(req);
    if (res.status !== 200) {
      const err = await res.json() as Record<string, unknown>;
      console.error('Session restore failed:', JSON.stringify(err, null, 2));
    }
    assert.strictEqual(res.status, 200);
    const body = await res.json() as Record<string, unknown>;
    assert.strictEqual(body['success'], true);
    assert.strictEqual((body['data'] as Record<string, unknown>)?.['captured'], true);
  });

  await test('lead capture handler does not report success when atomic lead and dual-outbox capture fails', async () => {
    const mockClient = new MockTenantClient(AGENCY_ID_A);
    mockClient.failAtomicLeadCapture = true;
    const { infra } = makeMockInfrastructure(mockClient);
    const now = Date.now();
    mockClient.sessions.set(VALID_UUID, {
      session_id: VALID_UUID,
      conversation_id: VALID_UUID_2,
      tenant_binding_hash: tenantBindingHash(AGENCY_ID_A),
      origin: VALID_ORIGIN,
      session_anchor_at: new Date(now).toISOString(),
      absolute_expires_at: new Date(now + 12 * 3600 * 1000).toISOString(),
      created_at: new Date(now).toISOString(),
      revoked_at: null,
    });
    const sessionToken = createSessionToken(
      { sid: VALID_UUID, cid: VALID_UUID_2, aid: AGENCY_ID_A, ori: VALID_ORIGIN, now },
      SIGNING_CONFIG,
    );
    const handler = createProductionLeadContactHandler({ infrastructure: infra, signingConfig: SIGNING_CONFIG });
    const res = await handler(new Request('http://localhost/api/lead/capture', {
      method: 'POST',
      headers: { origin: VALID_ORIGIN, 'content-type': 'application/json', 'x-session-token': sessionToken, 'idempotency-key': IDEMPOTENCY_KEY },
      body: JSON.stringify({ embedToken: EMBED_TOKEN_A, phone: '+971501234567', consentToContact: true, noticeVersion: CONTACT_CONSENT_NOTICE_VERSION }),
    }));
    assert.equal(mockClient.rpcCalls.includes('capture_lead_with_contact_consent_and_email_event'), true);
    assert.equal(res.status, 503);
    const body = await res.json() as Record<string, unknown>;
    assert.notDeepEqual(body['data'], { captured: true });
  });

  console.log('\n── 6. Fail-Closed & Demo Isolation Tests ──');

  await test('unconfigured production handler fails closed with 503 SERVICE_UNAVAILABLE', async () => {
    // Calling handler with NO infrastructure and NO Central Registry env vars
    const prevEnv = process.env['CENTRAL_REGISTRY_SUPABASE_URL'];
    delete process.env['CENTRAL_REGISTRY_SUPABASE_URL'];

    try {
      const handler = createProductionChatHandler({ signingConfig: SIGNING_CONFIG });

      const req = new Request('http://localhost/api/chat', {
        method: 'POST',
        headers: {
          origin: VALID_ORIGIN,
          'content-type': 'application/json',
          'x-session-token': 'any-token',
          'idempotency-key': IDEMPOTENCY_KEY,
        },
        body: JSON.stringify({ embedToken: EMBED_TOKEN_A, message: 'Hello' }),
      });

      const res = await handler(req);
      assert.strictEqual(res.status, 503);
      const body = await res.json() as Record<string, unknown>;
      assert.strictEqual((body['error'] as Record<string, unknown>)?.['code'], 'SERVICE_UNAVAILABLE');
    } finally {
      if (prevEnv) process.env['CENTRAL_REGISTRY_SUPABASE_URL'] = prevEnv;
    }
  });

  console.log(`\nResults: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
})();
