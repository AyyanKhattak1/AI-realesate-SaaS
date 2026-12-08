/** Server-only persistence and validation for production agency widget sessions. */
import 'server-only';

import crypto from 'node:crypto';
import { z } from 'zod';
import type { SessionSigningConfig } from '../../lib/env.ts';
import type { DistributedRateLimitDecision, DistributedRateLimitPolicy, IDistributedRateLimiter } from '../../lib/security/distributed-rate-limiter.ts';
import { OriginValidator } from '../../lib/security/origin.ts';
import { parseCanonicalOrigin } from '../../lib/security/cors.ts';
import {
  createSessionToken, MAX_SESSION_LIFETIME_MS, verifySessionToken,
  type SessionTokenPayload,
} from '../../lib/security/session.ts';
import type { IOriginValidator } from '../../types/security.ts';
import type { ITenantConnectionFactory, ITenantDatabaseClient, TenantContext } from '../../types/tenant.ts';
import { SupabaseTenantConversationStore } from './supabase-tenant-conversation-store.ts';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const bindingHashSchema = z.string().regex(/^[0-9a-f]{64}$/);
const sessionRowSchema = z.object({
  session_id: z.string().uuid(),
  conversation_id: z.string().uuid(),
  tenant_binding_hash: bindingHashSchema,
  origin: z.string().min(8).max(500),
  session_anchor_at: z.string().datetime({ offset: true }),
  absolute_expires_at: z.string().datetime({ offset: true }),
  created_at: z.string().datetime({ offset: true }),
  revoked_at: z.null(),
}).strict();

export interface TenantSessionRecordInput {
  sessionId: string;
  conversationId: string;
  tenantBindingHash: string;
  origin: string;
  sessionAnchorAt: string;
  absoluteExpiresAt: string;
  expectedAgencyId: string;
}

export interface TenantSessionLookup {
  sessionId: string;
  tenantBindingHash: string;
  origin: string;
  now: string;
  expectedAgencyId: string;
}

export interface ITenantSessionRepository {
  create(client: ITenantDatabaseClient, record: TenantSessionRecordInput): Promise<void>;
  findActive(client: ITenantDatabaseClient, lookup: TenantSessionLookup): Promise<unknown | null>;
  revoke(client: ITenantDatabaseClient, lookup: TenantSessionLookup): Promise<boolean>;
}

export type TenantSessionFailure = 'invalid_request' | 'origin_unauthorized' | 'invalid_session' | 'rate_limited' | 'unavailable';
export type TenantSessionInitializationResult =
  | { outcome: 'created'; sessionToken: string; sessionId: string; conversationId: string }
  | { outcome: TenantSessionFailure };
export type TenantSessionValidationResult =
  | { outcome: 'valid'; payload: SessionTokenPayload }
  | { outcome: TenantSessionFailure };
export type TenantSessionRevocationResult = { outcome: 'revoked' } | { outcome: TenantSessionFailure };

export interface TenantSessionServiceDependencies {
  connectionFactory: ITenantConnectionFactory;
  repository: ITenantSessionRepository;
  rateLimiter: IDistributedRateLimiter;
  signingConfig: SessionSigningConfig;
  originValidator?: IOriginValidator;
  now?: () => number;
  createId?: () => string;
  tenantRatePolicy?: (context: TenantContext) => DistributedRateLimitPolicy;
  sessionRatePolicy?: DistributedRateLimitPolicy;
  leadContactRatePolicy?: DistributedRateLimitPolicy;
  conversationStoreFactory?: (client: ITenantDatabaseClient) => Pick<SupabaseTenantConversationStore, 'ensureConversation'>;
}

export class TenantSessionService {
  private readonly connectionFactory: ITenantConnectionFactory;
  private readonly repository: ITenantSessionRepository;
  private readonly rateLimiter: IDistributedRateLimiter;
  private readonly signingConfig: SessionSigningConfig;
  private readonly originValidator: IOriginValidator;
  private readonly now: () => number;
  private readonly createId: () => string;
  private readonly tenantRatePolicy: (context: TenantContext) => DistributedRateLimitPolicy;
  private readonly sessionRatePolicy: DistributedRateLimitPolicy;
  private readonly leadContactRatePolicy: DistributedRateLimitPolicy;
  private readonly conversationStoreFactory: (client: ITenantDatabaseClient) => Pick<SupabaseTenantConversationStore, 'ensureConversation'>;

  constructor(dependencies: TenantSessionServiceDependencies) {
    this.connectionFactory = dependencies.connectionFactory;
    this.repository = dependencies.repository;
    this.rateLimiter = dependencies.rateLimiter;
    this.signingConfig = dependencies.signingConfig;
    this.originValidator = dependencies.originValidator ?? new OriginValidator();
    this.now = dependencies.now ?? Date.now;
    this.createId = dependencies.createId ?? crypto.randomUUID;
    this.tenantRatePolicy = dependencies.tenantRatePolicy ?? ((context) => ({ limit: context.agency.rateLimitRpm, windowSeconds: 60 }));
    this.sessionRatePolicy = dependencies.sessionRatePolicy ?? { limit: 20, windowSeconds: 60 };
    this.leadContactRatePolicy = dependencies.leadContactRatePolicy ?? { limit: 10, windowSeconds: 60 };
    this.conversationStoreFactory = dependencies.conversationStoreFactory ?? ((client) => new SupabaseTenantConversationStore(client));
  }

  /** Pre-authentication IP check for the future production init composition root. */
  async checkInitializationIp(ip: string): Promise<DistributedRateLimitDecision> {
    try {
      const decision = await this.rateLimiter.checkIp(ip, 'session_init', { limit: 60, windowSeconds: 60 });
      switch (decision?.outcome) {
        case 'allowed': return decision;
        case 'limited': return decision;
        case 'invalid_request': return decision;
        case 'unavailable': return decision;
        default: return { outcome: 'unavailable' };
      }
    } catch { return { outcome: 'unavailable' }; }
  }

  async initialize(context: TenantContext, origin: string): Promise<TenantSessionInitializationResult> {
    if (!this.validTenant(context) || !this.validOrigin(context, origin)) {
      return { outcome: this.validTenant(context) ? 'origin_unauthorized' : 'invalid_request' };
    }
    let rate: DistributedRateLimitDecision;
    try { rate = await this.rateLimiter.checkTenant(context, 'session_init', this.tenantRatePolicy(context)); }
    catch { return { outcome: 'unavailable' }; }
    const rateFailure = this.rateFailure(rate);
    if (rateFailure) return { outcome: rateFailure };

    const now = this.now();
    if (!Number.isSafeInteger(now) || now <= 0) return { outcome: 'unavailable' };
    let sessionId: string;
    let conversationId: string;
    try { sessionId = this.createId(); conversationId = this.createId(); }
    catch { return { outcome: 'unavailable' }; }
    if (!UUID_V4.test(sessionId) || !UUID_V4.test(conversationId)) return { outcome: 'unavailable' };

    let sessionToken: string;
    try {
      sessionToken = createSessionToken({ sid: sessionId, cid: conversationId, aid: context.agency.id, ori: origin, now }, this.signingConfig);
    } catch { return { outcome: 'unavailable' }; }

    try {
      const client = await this.connectionFactory.getDatabaseClient(context);
      if (client.agencyId !== context.agency.id) return { outcome: 'unavailable' };
      await this.repository.create(client, {
        sessionId,
        conversationId,
        tenantBindingHash: tenantBindingHash(context.agency.id),
        origin,
        sessionAnchorAt: new Date(now).toISOString(),
        absoluteExpiresAt: new Date(now + MAX_SESSION_LIFETIME_MS).toISOString(),
        expectedAgencyId: context.agency.id,
      });
      await this.conversationStoreFactory(client).ensureConversation(context.agency.id, sessionId, conversationId);
      return { outcome: 'created', sessionToken, sessionId, conversationId };
    } catch {
      // Never return a generated token when persistence did not complete.
      return { outcome: 'unavailable' };
    }
  }

  async validate(
    context: TenantContext,
    origin: string,
    sessionToken: string,
    operation: 'session_restore' | 'lead_contact' = 'session_restore',
  ): Promise<TenantSessionValidationResult> {
    if (!this.validTenant(context)) return { outcome: 'invalid_request' };
    if (!this.validOrigin(context, origin)) return { outcome: 'origin_unauthorized' };
    const now = this.now();
    if (!Number.isSafeInteger(now) || now <= 0) return { outcome: 'unavailable' };
    let verification: ReturnType<typeof verifySessionToken>;
    try {
      verification = verifySessionToken(sessionToken, {
        expectedAid: context.agency.id, expectedOri: origin, now,
      }, this.signingConfig);
    } catch { return { outcome: 'unavailable' }; }
    if (!verification.valid) return { outcome: 'invalid_session' };

    let rate: DistributedRateLimitDecision;
    try {
      rate = await this.rateLimiter.checkSession(
        context,
        verification.payload.sid,
        operation,
        operation === 'lead_contact' ? this.leadContactRatePolicy : this.sessionRatePolicy,
      );
    }
    catch { return { outcome: 'unavailable' }; }
    const rateFailure = this.rateFailure(rate);
    if (rateFailure) return { outcome: rateFailure };

    try {
      const client = await this.connectionFactory.getDatabaseClient(context);
      if (client.agencyId !== context.agency.id) return { outcome: 'unavailable' };
      const row = await this.repository.findActive(client, {
        sessionId: verification.payload.sid,
        tenantBindingHash: tenantBindingHash(context.agency.id),
        origin,
        now: new Date(now).toISOString(),
        expectedAgencyId: context.agency.id,
      });
      const parsed = sessionRowSchema.safeParse(row);
      if (!parsed.success) return { outcome: 'invalid_session' };
      const record = parsed.data;
      if (record.session_id !== verification.payload.sid || record.conversation_id !== verification.payload.cid ||
          record.tenant_binding_hash !== tenantBindingHash(context.agency.id) || record.origin !== origin ||
          Date.parse(record.session_anchor_at) !== verification.payload.sat ||
          Date.parse(record.absolute_expires_at) !== verification.payload.sat + MAX_SESSION_LIFETIME_MS ||
          Date.parse(record.absolute_expires_at) <= now) return { outcome: 'invalid_session' };
      return { outcome: 'valid', payload: verification.payload };
    } catch { return { outcome: 'unavailable' }; }
  }

  /** Revoke only a valid session belonging to this agency and origin. */
  async revoke(context: TenantContext, origin: string, sessionToken: string): Promise<TenantSessionRevocationResult> {
    if (!this.validTenant(context)) return { outcome: 'invalid_request' };
    if (!this.validOrigin(context, origin)) return { outcome: 'origin_unauthorized' };
    const now = this.now();
    if (!Number.isSafeInteger(now) || now <= 0) return { outcome: 'unavailable' };
    let verification: ReturnType<typeof verifySessionToken>;
    try {
      verification = verifySessionToken(sessionToken, {
        expectedAid: context.agency.id, expectedOri: origin, now,
      }, this.signingConfig);
    } catch { return { outcome: 'unavailable' }; }
    if (!verification.valid) return { outcome: 'invalid_session' };
    try {
      const client = await this.connectionFactory.getDatabaseClient(context);
      if (client.agencyId !== context.agency.id) return { outcome: 'unavailable' };
      const row = await this.repository.findActive(client, {
        sessionId: verification.payload.sid,
        tenantBindingHash: tenantBindingHash(context.agency.id),
        origin,
        now: new Date(now).toISOString(),
        expectedAgencyId: context.agency.id,
      });
      const parsed = sessionRowSchema.safeParse(row);
      if (!parsed.success || parsed.data.session_id !== verification.payload.sid ||
          parsed.data.conversation_id !== verification.payload.cid ||
          parsed.data.tenant_binding_hash !== tenantBindingHash(context.agency.id) ||
          parsed.data.origin !== origin || Date.parse(parsed.data.session_anchor_at) !== verification.payload.sat ||
          Date.parse(parsed.data.absolute_expires_at) !== verification.payload.sat + MAX_SESSION_LIFETIME_MS ||
          Date.parse(parsed.data.absolute_expires_at) <= now) return { outcome: 'invalid_session' };
      const updated = await this.repository.revoke(client, {
        sessionId: verification.payload.sid,
        tenantBindingHash: tenantBindingHash(context.agency.id),
        origin,
        now: new Date(now).toISOString(),
        expectedAgencyId: context.agency.id,
      });
      return updated ? { outcome: 'revoked' } : { outcome: 'invalid_session' };
    } catch { return { outcome: 'unavailable' }; }
  }

  private validTenant(context: TenantContext): boolean {
    return Boolean(context?.agency?.status === 'active' && z.string().uuid().safeParse(context.agency.id).success &&
      Array.isArray(context.agency.verifiedDomains) && context.agency.verifiedDomains.length > 0);
  }

  private validOrigin(context: TenantContext, origin: string): boolean {
    if (typeof origin !== 'string') return false;
    const parsed = parseCanonicalOrigin(origin);
    return parsed.isValid && parsed.canonicalOrigin === origin &&
      this.originValidator.validateOrigin(origin, context.agency.verifiedDomains).isAllowed;
  }

  private rateFailure(decision: DistributedRateLimitDecision): TenantSessionFailure | null {
    switch (decision.outcome) {
      case 'allowed': return null;
      case 'limited': return 'rate_limited';
      case 'unavailable': return 'unavailable';
      case 'invalid_request': return 'invalid_request';
      default: return 'unavailable';
    }
  }
}

/** Stable, purpose-domain-separated binding to the resolved registry agency UUID. */
export function tenantBindingHash(agencyId: string): string {
  if (!z.string().uuid().safeParse(agencyId).success) throw new Error('Invalid tenant binding.');
  return crypto.createHash('sha256').update(`uqab:tenant-session:v1:${agencyId.toLowerCase()}`, 'utf8').digest('hex');
}

interface TenantSessionQueryResult { data: unknown; error: unknown | null }
interface TenantSessionQueryBuilder extends PromiseLike<TenantSessionQueryResult> {
  insert(values: Record<string, unknown>): TenantSessionQueryBuilder;
  update(values: Record<string, unknown>): TenantSessionQueryBuilder;
  select(columns: string): TenantSessionQueryBuilder;
  eq(column: string, value: string): TenantSessionQueryBuilder;
  is(column: string, value: null): TenantSessionQueryBuilder;
  gt(column: string, value: string): TenantSessionQueryBuilder;
  maybeSingle(): PromiseLike<TenantSessionQueryResult>;
  single(): PromiseLike<TenantSessionQueryResult>;
}

/** Concrete PostgREST repository. All operations use the tenant-scoped client, never the Central Registry. */
export class SupabaseTenantSessionRepository implements ITenantSessionRepository {
  async create(client: ITenantDatabaseClient, record: TenantSessionRecordInput): Promise<void> {
    this.assertClient(client, record.expectedAgencyId);
    if (!UUID_V4.test(record.sessionId) || !UUID_V4.test(record.conversationId) || !bindingHashSchema.safeParse(record.tenantBindingHash).success) {
      throw new Error('Invalid tenant session record.');
    }
    const query = this.from(client).insert({
      session_id: record.sessionId,
      conversation_id: record.conversationId,
      tenant_binding_hash: record.tenantBindingHash,
      origin: record.origin,
      session_anchor_at: record.sessionAnchorAt,
      absolute_expires_at: record.absoluteExpiresAt,
    }).select('session_id').single();
    const result = await query;
    if (result.error || !result.data || typeof result.data !== 'object' || (result.data as Record<string, unknown>).session_id !== record.sessionId) {
      throw new Error('Tenant session storage is unavailable.');
    }
  }

  async findActive(client: ITenantDatabaseClient, lookup: TenantSessionLookup): Promise<unknown | null> {
    this.assertClient(client, lookup.expectedAgencyId);
    const result = await this.from(client).select('session_id,conversation_id,tenant_binding_hash,origin,session_anchor_at,absolute_expires_at,created_at,revoked_at')
      .eq('session_id', lookup.sessionId)
      .eq('tenant_binding_hash', lookup.tenantBindingHash)
      .eq('origin', lookup.origin)
      .is('revoked_at', null)
      .gt('absolute_expires_at', lookup.now)
      .maybeSingle();
    if (result.error) throw new Error('Tenant session storage is unavailable.');
    return result.data;
  }

  async revoke(client: ITenantDatabaseClient, lookup: TenantSessionLookup): Promise<boolean> {
    this.assertClient(client, lookup.expectedAgencyId);
    const result = await this.from(client).update({ revoked_at: lookup.now })
      .eq('session_id', lookup.sessionId)
      .eq('tenant_binding_hash', lookup.tenantBindingHash)
      .eq('origin', lookup.origin)
      .is('revoked_at', null)
      .gt('absolute_expires_at', lookup.now)
      .select('session_id')
      .maybeSingle();
    if (result.error) throw new Error('Tenant session storage is unavailable.');
    return Boolean(result.data && typeof result.data === 'object' && (result.data as Record<string, unknown>).session_id === lookup.sessionId);
  }

  private assertClient(client: ITenantDatabaseClient, expectedAgencyId: string): void {
    if (!client || client.agencyId !== expectedAgencyId) throw new Error('Tenant database client scope mismatch.');
  }

  private from(client: ITenantDatabaseClient): TenantSessionQueryBuilder {
    return client.from('visitor_sessions' as never) as unknown as TenantSessionQueryBuilder;
  }
}
