import 'server-only';

import { z } from 'zod';
import { notificationEmailSchema } from '../../lib/validation/notification-email.ts';
import type { INotificationIntegration } from '../../types/providers.ts';
import type { ITenantDatabaseClient, TenantContext } from '../../types/tenant.ts';

const emailEventSchema = z.object({
  id: z.string().uuid(),
  event_type: z.literal('lead.email_notification_requested'),
  payload: z.object({
    recipient: notificationEmailSchema,
    sender: notificationEmailSchema,
    subject: z.string().min(1).max(998),
    text: z.string().min(1).max(10000),
    render_version: z.literal(1),
  }).strict(),
  status: z.literal('processing'),
  attempt_count: z.number().int().positive(),
  max_attempts: z.number().int().positive(),
  locked_by: z.string().min(1).max(128),
}).passthrough();

const claimedEventLeaseSchema = z.object({
  id: z.string().uuid(),
  event_type: z.literal('lead.email_notification_requested'),
  status: z.literal('processing'),
  locked_by: z.string().min(1).max(128),
}).passthrough();
const recipientSchema = notificationEmailSchema;

interface RpcResult { data: unknown; error: unknown | null }
type Rpc = (name: string, args: Record<string, unknown>) => PromiseLike<RpcResult>;

export interface TenantLeadEmailDispatcherOptions {
  client: ITenantDatabaseClient;
  notifications: INotificationIntegration;
  batchSize?: number;
  leaseSeconds?: number;
}

export interface TenantLeadEmailDispatchSummary {
  claimed: number;
  accepted: number;
  retried: number;
  deadLettered: number;
  stale: number;
}

/** Processes email events only inside an already-resolved tenant database. */
export class TenantLeadEmailDispatcher {
  private readonly client: ITenantDatabaseClient;
  private readonly notifications: INotificationIntegration;
  private readonly batchSize: number;
  private readonly leaseSeconds: number;

  constructor(options: TenantLeadEmailDispatcherOptions) {
    if (options.notifications.channel !== 'email') throw new Error('Email notification integration required.');
    this.client = options.client;
    this.notifications = options.notifications;
    this.batchSize = options.batchSize ?? 10;
    this.leaseSeconds = options.leaseSeconds ?? 60;
  }

  async dispatch(context: TenantContext): Promise<TenantLeadEmailDispatchSummary> {
    if (!context?.agency?.id || context.agency.status !== 'active' || this.client.agencyId !== context.agency.id) {
      throw new Error('Tenant email dispatcher database does not match resolved tenant.');
    }
    const rpc = this.client.rpc as unknown as Rpc;
    const claim = await rpc('claim_lead_email_events', {
      p_batch_size: this.batchSize,
      p_lease_seconds: this.leaseSeconds,
    });
    if (claim.error || !Array.isArray(claim.data)) throw new Error('Tenant email events are unavailable.');

    const summary: TenantLeadEmailDispatchSummary = {
      claimed: 0, accepted: 0, retried: 0, deadLettered: 0, stale: 0,
    };
    for (const rawEvent of claim.data) {
      const lease = claimedEventLeaseSchema.safeParse(rawEvent);
      if (!lease.success) throw new Error('Claimed tenant email event has invalid lease metadata.');
      const parsed = emailEventSchema.safeParse(rawEvent);
      if (!parsed.success) {
        summary.claimed += 1;
        const rawPayload = typeof rawEvent === 'object' && rawEvent !== null
          ? (rawEvent as Record<string, unknown>)['payload']
          : undefined;
        const rawRecipient = typeof rawPayload === 'object' && rawPayload !== null
          ? (rawPayload as Record<string, unknown>)['recipient']
          : undefined;
        const errorCode = recipientSchema.safeParse(rawRecipient).success
          ? 'INVALID_EMAIL_EVENT'
          : 'RECIPIENT_INVALID';
        const finalized = await rpc('finish_lead_email_event', {
          p_event_id: lease.data.id,
          p_lease_owner: lease.data.locked_by,
          p_outcome: 'permanent_failure',
          p_error_code: errorCode,
        });
        if (finalized.error || finalized.data !== true) summary.stale += 1;
        else summary.deadLettered += 1;
        continue;
      }
      const event = parsed.data;
      summary.claimed += 1;
      const result = await this.notifications.sendNotification({
        channel: 'email',
        sender: event.payload.sender,
        recipient: event.payload.recipient,
        subject: event.payload.subject,
        content: event.payload.text,
        idempotencyKey: `lead-email/${event.id}`,
      });

      let outcome: string;
      let errorCode: string | null = null;
      if (result.status !== 'failed') {
        outcome = 'success';
      } else {
        outcome = result.error.retryable ? 'retryable_failure' : 'permanent_failure';
        errorCode = result.error.code;
      }
      const finalized = await rpc('finish_lead_email_event', {
        p_event_id: event.id,
        p_lease_owner: event.locked_by,
        p_outcome: outcome,
        p_error_code: errorCode,
      });
      if (finalized.error || finalized.data !== true) {
        summary.stale += 1;
        continue;
      }
      if (outcome === 'success') summary.accepted += 1;
      else if (outcome === 'retryable_failure') summary.retried += 1;
      else summary.deadLettered += 1;
    }
    return summary;
  }
}
