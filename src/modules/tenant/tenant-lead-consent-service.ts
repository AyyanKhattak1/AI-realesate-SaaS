/** Server-only tenant lead capture with verified session and explicit consent. */
import 'server-only';

import { z } from 'zod';
import { CONTACT_CONSENT_NOTICE_VERSION, CONTACT_CONSENT_PURPOSE } from '../../lib/consent.ts';
import { getServerEnv } from '../../lib/env.ts';
import { notificationEmailSchema } from '../../lib/validation/notification-email.ts';
import type { TenantSessionValidationResult, TenantSessionService } from './tenant-session-service.ts';
import type { ITenantConnectionFactory, ITenantDatabaseClient, TenantContext } from '../../types/tenant.ts';
import type { VerifiedPropertyEvidence } from '../../types/property-evidence.ts';
import { TenantViewingPropertyContextResolver, type ViewingPropertyContextResult } from './tenant-viewing-property-context-resolver.ts';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CONTACT_CHANNELS = ['phone', 'email', 'whatsapp', 'any'] as const;

const captureInputSchema = z.object({
  origin: z.string().min(8).max(500),
  sessionToken: z.string().min(10).max(1024),
  idempotencyKey: z.string().regex(UUID_V4),
  purpose: z.enum(['general_enquiry', 'viewing_request']).default('general_enquiry'),
  propertySelector: z.string().uuid().optional(),
  contact: z.object({
    phone: z.string().trim().min(5).max(32),
    fullName: z.string().trim().min(1).max(200).optional(),
    email: z.string().trim().email().max(255).optional(),
    preferredContactChannel: z.enum(CONTACT_CHANNELS).optional(),
  }).strict(),
  consent: z.object({
    affirmative: z.boolean(),
    purpose: z.string().min(1).max(64),
    noticeVersion: z.string().trim().min(1).max(64),
  }).strict(),
}).strict().refine((input) => input.purpose === 'viewing_request' || input.propertySelector === undefined);

export type TenantLeadContactInput = z.input<typeof captureInputSchema>;
export type TenantLeadCaptureOutcome =
  | { outcome: 'captured'; leadId: string; isNewLead: boolean; replayed: boolean }
  | { outcome: 'invalid_request' | 'invalid_consent' | 'invalid_session' | 'origin_unauthorized' | 'rate_limited' | 'property_missing' | 'property_ambiguous' | 'property_untrusted' | 'unavailable' };

export interface TenantLeadCaptureCommand {
  idempotencyKey: string;
  sessionId: string;
  conversationId: string;
  purpose?: 'general_enquiry' | 'viewing_request';
  propertyId?: string | null;
  noticeVersion: string;
  phone: string;
  fullName: string | null;
  email: string | null;
  contactChannel: typeof CONTACT_CHANNELS[number];
  notificationSender: string;
  notificationSubject: string;
  notificationText: string;
}

export interface TenantLeadCaptureRecord {
  leadId: string;
  isNewLead: boolean;
  replayed: boolean;
}

export interface ITenantLeadConsentRepository {
  capture(client: ITenantDatabaseClient, command: TenantLeadCaptureCommand): Promise<TenantLeadCaptureRecord>;
}

export interface TenantLeadConsentServiceDependencies {
  connectionFactory: ITenantConnectionFactory;
  sessions: Pick<TenantSessionService, 'validate'>;
  repository: ITenantLeadConsentRepository;
  getNotificationSender?: () => string | undefined;
  viewingPropertyResolver?: Pick<TenantViewingPropertyContextResolver, 'resolve'>;
}

const rpcCaptureResultSchema = z.object({
  lead_id: z.string().uuid(),
  is_new_lead: z.boolean(),
  replayed: z.boolean(),
}).strict();

interface QueryResult { data: unknown; error: unknown | null }
type RpcCall = (name: string, args: Record<string, unknown>) => PromiseLike<QueryResult>;

/**
 * Application-independent service. The session verifier owns token, tenant,
 * origin, revocation, expiry, and session-rate checks. No agency identity is
 * accepted in the visitor command.
 */
export class TenantLeadConsentService {
  private readonly connectionFactory: ITenantConnectionFactory;
  private readonly sessions: Pick<TenantSessionService, 'validate'>;
  private readonly repository: ITenantLeadConsentRepository;
  private readonly getNotificationSender: () => string | undefined;
  private readonly viewingPropertyResolver: Pick<TenantViewingPropertyContextResolver, 'resolve'>;

  constructor(dependencies: TenantLeadConsentServiceDependencies) {
    this.connectionFactory = dependencies.connectionFactory;
    this.sessions = dependencies.sessions;
    this.repository = dependencies.repository;
    this.getNotificationSender = dependencies.getNotificationSender ?? (() => getServerEnv().RESEND_FROM_EMAIL);
    this.viewingPropertyResolver = dependencies.viewingPropertyResolver ?? new TenantViewingPropertyContextResolver({
      sessions: dependencies.sessions,
      connectionFactory: dependencies.connectionFactory,
    });
  }

  async capture(context: TenantContext, rawInput: unknown): Promise<TenantLeadCaptureOutcome> {
    const parsed = captureInputSchema.safeParse(rawInput);
    if (!parsed.success) return { outcome: 'invalid_request' };
    const input = parsed.data;
    if (!input.consent.affirmative || input.consent.purpose !== CONTACT_CONSENT_PURPOSE ||
        input.consent.noticeVersion !== CONTACT_CONSENT_NOTICE_VERSION) return { outcome: 'invalid_consent' };
    if (!context?.agency || context.agency.status !== 'active' || !z.string().uuid().safeParse(context.agency.id).success) {
      return { outcome: 'invalid_request' };
    }

    let sessionId: string;
    let conversationId: string;
    let propertyId: string | null = null;
    let resolvedProperty: VerifiedPropertyEvidence | null = null;
    if (input.purpose === 'viewing_request') {
      let viewing: ViewingPropertyContextResult;
      try { viewing = await this.viewingPropertyResolver.resolve(context, input.origin, input.sessionToken, input.propertySelector); }
      catch { return { outcome: 'unavailable' }; }
      if (viewing.outcome !== 'resolved') {
        if (viewing.outcome === 'invalid_session') return { outcome: 'invalid_session' };
        if (viewing.outcome === 'property_missing' || viewing.outcome === 'property_ambiguous' || viewing.outcome === 'property_untrusted') return viewing;
        return { outcome: 'unavailable' };
      }
      if (viewing.agencyId !== context.agency.id || !UUID_V4.test(viewing.sessionId) || !UUID_V4.test(viewing.conversationId)) return { outcome: 'invalid_session' };
      sessionId = viewing.sessionId;
      conversationId = viewing.conversationId;
      propertyId = viewing.property.id;
      resolvedProperty = viewing.property;
    } else {
      let session: TenantSessionValidationResult;
      try { session = await this.sessions.validate(context, input.origin, input.sessionToken, 'lead_contact'); }
      catch { return { outcome: 'unavailable' }; }
      if (session.outcome !== 'valid') {
        if (session.outcome === 'origin_unauthorized') return { outcome: 'origin_unauthorized' };
        if (session.outcome === 'rate_limited') return { outcome: 'rate_limited' };
        if (session.outcome === 'invalid_request') return { outcome: 'invalid_request' };
        if (session.outcome === 'invalid_session') return { outcome: 'invalid_session' };
        return { outcome: 'unavailable' };
      }
      const payload = session.payload;
      if (payload.aid !== context.agency.id || payload.ori !== input.origin || !UUID_V4.test(payload.sid) ||
          !UUID_V4.test(payload.cid) || payload.pur !== 'session' || payload.aud !== 'uqab:widget:chat') return { outcome: 'invalid_session' };
      sessionId = payload.sid;
      conversationId = payload.cid;
    }

    let notificationSender: string;
    try { notificationSender = this.getNotificationSender()?.trim() ?? ''; }
    catch { return { outcome: 'unavailable' }; }
    if (!notificationEmailSchema.safeParse(notificationSender).success) return { outcome: 'unavailable' };
    const command: TenantLeadCaptureCommand = {
      idempotencyKey: input.idempotencyKey,
      sessionId,
      conversationId,
      purpose: input.purpose,
      propertyId,
      noticeVersion: input.consent.noticeVersion,
      phone: input.contact.phone,
      fullName: input.contact.fullName ?? null,
      email: input.contact.email ?? null,
      contactChannel: input.contact.preferredContactChannel ?? 'any',
      notificationSender,
      notificationSubject: input.purpose === 'viewing_request' ? 'A new viewing request' : 'A new property enquiry',
      notificationText: [
        input.purpose === 'viewing_request' ? 'A visitor requested a viewing through your UqabAI assistant.' : 'A visitor requested contact from your UqabAI assistant.',
        ...(resolvedProperty ? [`Property: ${resolvedProperty.title}`] : []),
        '',
        `Name: ${input.contact.fullName?.trim() || 'Not provided'}`,
        `Phone: ${input.contact.phone.trim()}`,
        `Email: ${input.contact.email?.trim() || 'Not provided'}`,
        `Preferred contact: ${input.contact.preferredContactChannel ?? 'any'}`,
      ].join('\n'),
    };

    try {
      const client = await this.connectionFactory.getDatabaseClient(context);
      if (!client || client.agencyId !== context.agency.id) return { outcome: 'unavailable' };
      const captured = await this.repository.capture(client, command);
      if (!z.string().uuid().safeParse(captured.leadId).success || typeof captured.isNewLead !== 'boolean' || typeof captured.replayed !== 'boolean') {
        return { outcome: 'unavailable' };
      }

      // The capture RPC persists lead, consent, and both outbox events as one
      // transaction. Any failure returns unavailable; no partial success escapes.
      return { outcome: 'captured', ...captured };
    } catch {
      return { outcome: 'unavailable' };
    }
  }
}

/** Supabase/PostgREST implementation relying on the authored atomic consent RPC. */
export class SupabaseTenantLeadConsentRepository implements ITenantLeadConsentRepository {
  async capture(client: ITenantDatabaseClient, command: TenantLeadCaptureCommand): Promise<TenantLeadCaptureRecord> {
    const rpc = client.rpc as unknown as RpcCall;
    const result = await rpc('capture_lead_with_contact_consent_and_email_event', {
      p_idempotency_key: command.idempotencyKey,
      p_session_id: command.sessionId,
      p_conversation_id: command.conversationId,
      p_notice_version: command.noticeVersion,
      p_phone: command.phone,
      p_contact_channel: command.contactChannel,
      p_full_name: command.fullName,
      p_email: command.email,
      p_sender: command.notificationSender,
      p_subject: command.notificationSubject,
      p_text: command.notificationText,
      p_capture_purpose: command.purpose ?? 'general_enquiry',
      p_property_id: command.propertyId ?? null,
    });
    if (result.error || !Array.isArray(result.data) || result.data.length !== 1) throw new Error('Lead consent storage is unavailable.');
    const row = rpcCaptureResultSchema.safeParse(result.data[0]);
    if (!row.success) throw new Error('Lead consent storage is unavailable.');
    return { leadId: row.data.lead_id, isNewLead: row.data.is_new_lead, replayed: row.data.replayed };
  }

}
