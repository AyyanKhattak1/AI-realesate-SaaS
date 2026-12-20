import 'server-only';

import { z } from 'zod';
import type { DemoAgencyDatabaseConfig, VaultEncryptionConfig, ZohoOAuthConfig } from '../../lib/env.ts';
import { CONTACT_CONSENT_NOTICE_VERSION, CONTACT_CONSENT_PURPOSE } from '../../lib/consent.ts';
import { createSupabaseRestHeaders } from '../../lib/supabase-rest-headers.ts';
import { enqueueLeadEvent, syncLeadToZohoCRM } from '../../lib/integrations/zoho/zoho-sync.ts';
import type { Lead } from '../../types/database.ts';
import type { LeadQualificationRequest } from '../../types/leads.ts';
import type { LeadCaptureRequest, LeadCaptureResponse } from '../../types/api.ts';
import type { ILeadService } from '../../types/services.ts';
import type { TenantContext } from '../../types/tenant.ts';
import { DEMO_AGENCY_EMBED_TOKEN, DEMO_AGENCY_ID } from './demo-agency-identity.ts';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATABASE_ERROR = 'The agency could not confirm this follow-up request.';
const leadColumns = [
  'id', 'full_name', 'email', 'phone', 'preferred_contact_channel', 'intent', 'budget_min', 'budget_max',
  'currency', 'target_locations', 'target_property_types', 'bedrooms_preference', 'timeline', 'financing_status',
  'qualification_status', 'qualification_score', 'qualification_notes', 'external_crm_lead_id',
  'last_synced_to_crm_at', 'created_at', 'updated_at',
].join(',');

const nullableNumber = z.number().finite().nullable();
const leadRowSchema = z.object({
  id: z.string().uuid(),
  full_name: z.string().nullable(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  preferred_contact_channel: z.enum(['whatsapp', 'phone', 'email', 'any']).nullable(),
  intent: z.enum(['buy', 'rent', 'sell', 'valuation', 'general']).nullable(),
  budget_min: nullableNumber,
  budget_max: nullableNumber,
  currency: z.string().length(3).nullable(),
  target_locations: z.array(z.string()).nullable().transform((value) => value ?? []),
  target_property_types: z.array(z.string()).nullable().transform((value) => value ?? []),
  bedrooms_preference: z.number().int().nullable(),
  timeline: z.string().nullable(),
  financing_status: z.string().nullable(),
  qualification_status: z.enum(['prospect', 'in_progress', 'qualified', 'unqualified', 'contacted', 'closed']),
  qualification_score: z.number().int().nullable(),
  qualification_notes: z.string().nullable(),
  external_crm_lead_id: z.string().nullable(),
  last_synced_to_crm_at: z.string().datetime({ offset: true }).nullable(),
  created_at: z.string().datetime({ offset: true }),
  updated_at: z.string().datetime({ offset: true }),
}).strict();

const captureResultSchema = z.object({
  lead_id: z.string().uuid(),
  is_new_lead: z.boolean(),
  replayed: z.boolean(),
}).strict();

const handoffResultSchema = z.object({
  id: z.string().uuid(),
  session_id: z.string().uuid(),
  status: z.literal('handed_over'),
}).strict();

function fixedAgency(context: TenantContext): void {
  if (context.agency.id !== DEMO_AGENCY_ID) {
    throw new Error('The Fixed Demo Agency service rejected an unexpected agency context.');
  }
}

export interface SupabaseLeadServiceOptions {
  vaultConfig?: VaultEncryptionConfig;
  zohoConfig?: ZohoOAuthConfig;
  syncLead?: typeof syncLeadToZohoCRM;
  enqueueEvent?: typeof enqueueLeadEvent;
}

export class SupabaseLeadService implements ILeadService {
  private readonly config: DemoAgencyDatabaseConfig;
  private readonly fetcher: typeof fetch;
  private readonly options?: SupabaseLeadServiceOptions;

  constructor(
    config: DemoAgencyDatabaseConfig,
    fetcher: typeof fetch = fetch,
    options?: SupabaseLeadServiceOptions
  ) {
    this.config = config;
    this.fetcher = fetcher;
    this.options = options;
  }

  /** Qualification is stored as a successful server-generated tool result in the persistent conversation. */
  async qualifyLead(context: TenantContext, request: LeadQualificationRequest): Promise<never> {
    void context;
    void request;
    throw new Error('Structured lead qualification is not enabled for the Fixed Demo Agency database.');
  }

  async captureLead(context: TenantContext, request: LeadCaptureRequest, options?: { signal?: AbortSignal }): Promise<LeadCaptureResponse> {
    fixedAgency(context);
    const sessionId = request.sessionId;
    const conversationId = request.conversationId;
    if (request.embedToken !== DEMO_AGENCY_EMBED_TOKEN || !sessionId || !UUID_V4.test(sessionId) ||
        !conversationId || !z.string().uuid().safeParse(conversationId).success || !UUID_V4.test(request.idempotencyKey) ||
        typeof request.phone !== 'string' || request.phone.trim().length < 5 || request.phone.trim().length > 32 ||
        request.contactConsent?.action !== 'granted' || request.contactConsent.purpose !== CONTACT_CONSENT_PURPOSE ||
        request.contactConsent.noticeVersion !== CONTACT_CONSENT_NOTICE_VERSION || request.contactConsent.capturedBy !== 'visitor') {
      throw new Error('The contact request is invalid or consent could not be verified.');
    }

    const rpcUrl = new URL('/rest/v1/rpc/capture_lead_with_contact_consent', this.config.supabaseUrl);
    let captureResponse: Response;
    try {
      captureResponse = await this.fetcher(rpcUrl, {
        method: 'POST', cache: 'no-store', signal: options?.signal,
        headers: createSupabaseRestHeaders(this.config.serviceRoleKey, {
          Accept: 'application/json', 'Content-Type': 'application/json',
        }),
        body: JSON.stringify({
          p_idempotency_key: request.idempotencyKey,
          p_session_id: request.sessionId,
          p_conversation_id: request.conversationId,
          p_notice_version: request.contactConsent.noticeVersion,
          p_phone: request.phone.trim(),
          p_contact_channel: request.preferredContactChannel ?? 'any',
          p_full_name: request.fullName?.trim() || null,
          p_email: request.email?.trim() || null,
        }),
      });
    } catch {
      throw new Error(DATABASE_ERROR);
    }
    if (!captureResponse.ok) throw new Error(DATABASE_ERROR);

    let capturePayload: unknown;
    try {
      capturePayload = await captureResponse.json() as unknown;
    } catch {
      throw new Error(DATABASE_ERROR);
    }
    if (!Array.isArray(capturePayload) || capturePayload.length !== 1) throw new Error(DATABASE_ERROR);
    const captureResult = captureResultSchema.safeParse(capturePayload[0]);
    if (!captureResult.success) throw new Error(DATABASE_ERROR);

    // Enqueue event to durable lead_events outbox (best-effort with observable logging, no PII/secrets)
    const enqueueFn = this.options?.enqueueEvent ?? enqueueLeadEvent;
    try {
      const enqueueResult = await enqueueFn({
        leadId: captureResult.data.lead_id,
        conversationId,
        idempotencyKey: request.idempotencyKey,
        payload: {
          lead_id: captureResult.data.lead_id,
          phone: request.phone.trim(),
          full_name: request.fullName?.trim() || null,
          email: request.email?.trim() || null,
          preferred_contact_channel: request.preferredContactChannel ?? 'any',
          notice_version: request.contactConsent.noticeVersion,
        },
        databaseConfig: this.config,
        fetcher: this.fetcher,
      });
      if (!enqueueResult.success) {
        console.warn(`[LeadService] Outbox enqueue failed for lead ${captureResult.data.lead_id}: ${enqueueResult.error ?? 'unknown'}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'unknown';
      console.warn(`[LeadService] Outbox enqueue threw exception for lead ${captureResult.data.lead_id}: ${msg}`);
    }

    // If Zoho CRM integration is configured, attempt synchronization (observable without PII/secrets)
    if (this.options?.vaultConfig && this.options?.zohoConfig) {
      const syncFn = this.options.syncLead ?? syncLeadToZohoCRM;
      try {
        const syncResult = await syncFn({
          leadId: captureResult.data.lead_id,
          agencyId: DEMO_AGENCY_ID,
          databaseConfig: this.config,
          vaultKey: this.options.vaultConfig.rawKey,
          zohoConfig: this.options.zohoConfig,
          fetcher: this.fetcher,
        });
        if (!syncResult.success) {
          console.warn(`[LeadService] Inline Zoho sync failed for lead ${captureResult.data.lead_id}: [${syncResult.code}] ${syncResult.error}`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'unknown';
        console.warn(`[LeadService] Inline Zoho sync threw exception for lead ${captureResult.data.lead_id}: ${msg}`);
      }
    }

    // Capture and consent are atomic in the RPC. The separately authorized status update
    // records the explicit handoff; if it cannot be confirmed, the handler returns failure
    // and the visitor can retry the same durable idempotency key.
    await this.markConversationHandedOver(context, sessionId, conversationId, options?.signal);
    const lead = await this.getLeadById(context, captureResult.data.lead_id, { signal: options?.signal });
    if (!lead) throw new Error(DATABASE_ERROR);
    return {
      lead,
      qualificationStatus: lead.qualification_status,
      isNewLead: captureResult.data.is_new_lead,
    };
  }

  async getLeadById(context: TenantContext, leadId: string, options?: { signal?: AbortSignal }): Promise<Lead | null> {
    fixedAgency(context);
    if (!z.string().uuid().safeParse(leadId).success) throw new Error('The lead identifier is invalid.');
    const endpoint = new URL('/rest/v1/leads', this.config.supabaseUrl);
    endpoint.searchParams.set('select', leadColumns);
    endpoint.searchParams.set('id', `eq.${leadId}`);
    endpoint.searchParams.set('limit', '2');
    let response: Response;
    try {
      response = await this.fetcher(endpoint, {
        method: 'GET', cache: 'no-store', signal: options?.signal,
        headers: createSupabaseRestHeaders(this.config.serviceRoleKey, { Accept: 'application/json' }),
      });
    } catch {
      throw new Error(DATABASE_ERROR);
    }
    if (!response.ok) throw new Error(DATABASE_ERROR);
    let payload: unknown;
    try {
      payload = await response.json() as unknown;
    } catch {
      throw new Error(DATABASE_ERROR);
    }
    if (!Array.isArray(payload) || payload.length > 1) throw new Error(DATABASE_ERROR);
    if (payload.length === 0) return null;
    const parsed = leadRowSchema.safeParse(payload[0]);
    return parsed.success ? parsed.data as Lead : null;
  }

  private async markConversationHandedOver(
    context: TenantContext,
    sessionId: string,
    conversationId: string,
    signal?: AbortSignal
  ): Promise<void> {
    fixedAgency(context);
    const endpoint = new URL('/rest/v1/conversations', this.config.supabaseUrl);
    endpoint.searchParams.set('id', `eq.${conversationId}`);
    endpoint.searchParams.set('session_id', `eq.${sessionId}`);
    endpoint.searchParams.set('select', 'id,session_id,status');
    let response: Response;
    try {
      response = await this.fetcher(endpoint, {
        method: 'PATCH', cache: 'no-store', signal,
        headers: createSupabaseRestHeaders(this.config.serviceRoleKey, {
          Accept: 'application/json', 'Content-Type': 'application/json', Prefer: 'return=representation',
        }),
        body: JSON.stringify({ status: 'handed_over' }),
      });
    } catch {
      throw new Error(DATABASE_ERROR);
    }
    if (!response.ok) throw new Error(DATABASE_ERROR);
    let payload: unknown;
    try {
      payload = await response.json() as unknown;
    } catch {
      throw new Error(DATABASE_ERROR);
    }
    if (!Array.isArray(payload) || payload.length !== 1) throw new Error(DATABASE_ERROR);
    const parsed = handoffResultSchema.safeParse(payload[0]);
    if (!parsed.success || parsed.data.id !== conversationId || parsed.data.session_id !== sessionId) {
      throw new Error(DATABASE_ERROR);
    }
  }
}
