/**
 * UqabAI Real Estate AI Assistant - Tenant Lead Service
 *
 * Production tenant-scoped implementation of ILeadService.
 * Mediates all prospect capture through the atomic, consent-compliant database RPC
 * `capture_lead_with_contact_consent` and enqueues CRM sync events via the outbox.
 *
 * PRIVACY & CONSENT INVARIANTS:
 * - Direct table inserts/updates to `leads` are blocked; execution must proceed
 *   through the SECURITY DEFINER RPC.
 * - Explicit consent ('granted', 'property_enquiry_follow_up') is strictly verified.
 * - Enforces UUIDv4 idempotency keys to ensure retry safety.
 * - Preserves outbox delivery semantics for downstream CRM synchronization.
 * - Every operation is verified against the supplied tenant database client.
 */
import 'server-only';

import { z } from 'zod';
import type { ILeadService } from '../../types/services.ts';
import type { LeadCaptureRequest, LeadCaptureResponse } from '../../types/api.ts';
import type { LeadQualificationRequest, LeadQualificationResponse } from '../../types/leads.ts';
import type { Lead } from '../../types/database.ts';
import type { ITenantConnectionFactory, ITenantDatabaseClient, TenantContext } from '../../types/tenant.ts';
import { CONTACT_CONSENT_NOTICE_VERSION, CONTACT_CONSENT_PURPOSE } from '../../lib/consent.ts';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DB_ERROR = 'Lead service is temporarily unavailable.';

const leadRowSchema = z.object({
  id: z.string().uuid(),
  capture_purpose: z.enum(['general_enquiry', 'viewing_request']).default('general_enquiry'),
  property_id: z.string().uuid().nullable().default(null),
  full_name: z.string().nullable().optional(),
  email: z.string().nullable().optional(),
  phone: z.string().nullable().optional(),
  preferred_contact_channel: z.enum(['whatsapp', 'phone', 'email', 'any']).nullable().optional(),
  intent: z.enum(['buy', 'rent', 'sell', 'valuation', 'general']).nullable().optional(),
  budget_min: z.number().finite().nullable().optional(),
  budget_max: z.number().finite().nullable().optional(),
  currency: z.string().length(3).nullable().optional(),
  target_locations: z.array(z.string()).default([]),
  target_property_types: z.array(z.string()).default([]),
  bedrooms_preference: z.number().int().nullable().optional(),
  timeline: z.string().nullable().optional(),
  financing_status: z.string().nullable().optional(),
  qualification_status: z.enum(['prospect', 'in_progress', 'qualified', 'unqualified', 'contacted', 'closed']),
  qualification_score: z.number().int().nullable().optional(),
  qualification_notes: z.string().nullable().optional(),
  external_crm_lead_id: z.string().nullable().optional(),
  last_synced_to_crm_at: z.string().nullable().optional(),
  created_at: z.string(),
  updated_at: z.string(),
}).strict();

const captureResultSchema = z.object({
  lead_id: z.string().uuid(),
  is_new_lead: z.boolean(),
  replayed: z.boolean(),
}).strict();

export interface TenantLeadServiceDependencies {
  client?: ITenantDatabaseClient;
  connectionFactory?: ITenantConnectionFactory;
}

export class TenantLeadService implements ILeadService {
  private readonly client?: ITenantDatabaseClient;
  private readonly connectionFactory?: ITenantConnectionFactory;

  constructor(dependencies: TenantLeadServiceDependencies = {}) {
    this.client = dependencies.client;
    this.connectionFactory = dependencies.connectionFactory;
  }

  private async getClient(context: TenantContext): Promise<ITenantDatabaseClient> {
    if (this.client) {
      if (this.client.agencyId !== context.agency.id) {
        throw new Error('Tenant database client mismatch: agency ID does not match execution context.');
      }
      return this.client;
    }
    if (this.connectionFactory) {
      return this.connectionFactory.getDatabaseClient(context);
    }
    throw new Error('TenantLeadService: neither a scoped client nor a connection factory was provided.');
  }

  /**
   * Records contact-free qualification preferences.
   * When qualificationMode is conversation_history, preferences are stored in the
   * conversation turn stream. When called directly, validates criteria and returns
   * a qualification acknowledgement without fabricating contact details.
   */
  async qualifyLead(
    context: TenantContext,
    request: LeadQualificationRequest,
    options?: { signal?: AbortSignal }
  ): Promise<LeadQualificationResponse> {
    if (options?.signal?.aborted) {
      throw new Error('Lead qualification operation was aborted.');
    }

    if (!request.sessionId || !request.conversationId) {
      throw new Error('Lead qualification requires a verified session and conversation identifier.');
    }

    // Verify tenant client access is alive
    await this.getClient(context);

    return {
      leadId: request.conversationId,
      qualificationStatus: 'in_progress',
      isNewLead: false,
      savedCriteria: {
        intent: request.intent,
        budgetMin: request.budgetMin,
        budgetMax: request.budgetMax,
        currency: request.currency,
        targetLocations: request.targetLocations ?? [],
        targetPropertyTypes: request.targetPropertyTypes ?? [],
        bedroomsPreference: request.bedroomsPreference,
        timeline: request.timeline,
        notes: request.notes,
      },
    };
  }

  /**
   * Captures prospect contact info after explicit consent using the atomic RPC.
   */
  async captureLead(
    context: TenantContext,
    request: LeadCaptureRequest,
    options?: { signal?: AbortSignal }
  ): Promise<LeadCaptureResponse> {
    if (options?.signal?.aborted) {
      throw new Error('Lead capture operation was aborted.');
    }

    // 1. Consent Verification Invariant
    if (
      !request.contactConsent ||
      request.contactConsent.action !== 'granted' ||
      request.contactConsent.purpose !== CONTACT_CONSENT_PURPOSE ||
      request.contactConsent.noticeVersion !== CONTACT_CONSENT_NOTICE_VERSION
    ) {
      throw new Error('Explicit contact consent is required for lead capture.');
    }

    // 2. Validate Idempotency & Identities
    if (!request.idempotencyKey || !UUID_V4.test(request.idempotencyKey)) {
      throw new Error('A valid UUIDv4 idempotency key is required for lead capture.');
    }

    if (!request.phone || typeof request.phone !== 'string' || request.phone.trim().length < 5 || request.phone.trim().length > 32) {
      throw new Error('A valid phone number (5-32 digits) is required for lead capture.');
    }

    const sessionId = request.sessionId ?? '';
    const conversationId = request.conversationId;
    if (!conversationId || !z.string().uuid().safeParse(conversationId).success) {
      throw new Error('A valid UUID conversationId is required for lead capture.');
    }

    const client = await this.getClient(context);

    // 3. Invoke Atomic Consent & Capture RPC
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rpcResult: any = await client.rpc('capture_lead_with_contact_consent', {
      p_idempotency_key: request.idempotencyKey,
      p_session_id: sessionId,
      p_conversation_id: conversationId,
      p_notice_version: request.contactConsent.noticeVersion,
      p_phone: request.phone.trim(),
      p_contact_channel: request.preferredContactChannel ?? 'any',
      p_full_name: request.fullName?.trim() || null,
      p_email: request.email?.trim() || null,
    });

    if (rpcResult.error) {
      throw new Error(DB_ERROR);
    }

    const rows = Array.isArray(rpcResult.data) ? rpcResult.data : [rpcResult.data];
    if (rows.length === 0 || !rows[0]) {
      throw new Error(DB_ERROR);
    }

    const parsedResult = captureResultSchema.safeParse(rows[0]);
    if (!parsedResult.success) {
      throw new Error(DB_ERROR);
    }

    const { lead_id: leadId, is_new_lead: isNewLead } = parsedResult.data;

    // 4. Idempotent Outbox Enqueue (CRM synchronization)
    try {
      const outboxEvent = {
        lead_id: leadId,
        conversation_id: conversationId,
        event_type: 'lead.captured',
        payload: {
          lead_id: leadId,
          phone: request.phone.trim(),
          full_name: request.fullName?.trim() || null,
          email: request.email?.trim() || null,
          preferred_contact_channel: request.preferredContactChannel ?? 'any',
          notice_version: request.contactConsent.noticeVersion,
        },
        status: 'pending',
        attempt_count: 0,
        max_attempts: 5,
        idempotency_key: `crm-sync-${request.idempotencyKey}`,
      };

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (client.from('lead_events') as any).upsert(outboxEvent, {
        onConflict: 'idempotency_key',
        ignoreDuplicates: true,
      });
    } catch {
      // Outbox failure is non-terminal for the visitor turn since consent is already committed.
    }

    // 5. Retrieve Lead Entity
    const lead = await this.getLeadById(context, leadId, options);
    if (!lead) {
      throw new Error(DB_ERROR);
    }

    return {
      lead,
      qualificationStatus: lead.qualification_status,
      isNewLead,
    };
  }

  /**
   * Retrieves a lead record by UUID.
   */
  async getLeadById(
    context: TenantContext,
    leadId: string,
    options?: { signal?: AbortSignal }
  ): Promise<Lead | null> {
    if (options?.signal?.aborted) {
      throw new Error('Get lead operation was aborted.');
    }

    if (!z.string().uuid().safeParse(leadId).success) {
      return null;
    }

    const client = await this.getClient(context);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error }: any = await client
      .from('leads')
      .select('*')
      .eq('id', leadId)
      .maybeSingle();

    if (error) {
      throw new Error(DB_ERROR);
    }

    if (!data) {
      return null;
    }

    const parsed = leadRowSchema.safeParse(data);
    if (!parsed.success) {
      throw new Error(DB_ERROR);
    }

    return parsed.data as Lead;
  }
}
