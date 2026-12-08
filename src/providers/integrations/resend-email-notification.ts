import 'server-only';

import { Resend } from 'resend';
import type {
  CreateEmailOptions,
  CreateEmailRequestOptions,
  CreateEmailResponse,
} from 'resend';
import { z } from 'zod';
import { getServerEnv, type ServerEnv } from '../../lib/env.ts';
import { notificationEmailSchema } from '../../lib/validation/notification-email.ts';
import type {
  INotificationIntegration,
  NotificationDeliveryError,
  NotificationDeliveryResult,
  NotificationMessagePayload,
} from '../../types/providers.ts';

const emailSchema = notificationEmailSchema;
const apiKeySchema = z.string().trim().min(1).max(512).regex(/^[^\s\u0000-\u001f\u007f]+$/);

export interface ResendEmailClient {
  emails: {
    send(
      payload: CreateEmailOptions,
      options?: CreateEmailRequestOptions,
    ): Promise<CreateEmailResponse>;
  };
}

export interface ResendEmailNotificationOptions {
  /** Optional server-only overrides for isolated tests. */
  apiKey?: string;
  fromEmail?: string;
  client?: ResendEmailClient;
  getConfig?: () => Partial<Pick<ServerEnv, 'RESEND_API_KEY' | 'RESEND_FROM_EMAIL'>>;
  timeoutMs?: number;
}

type ResendProviderError = {
  name?: string;
  statusCode?: number | null;
};

function failure(
  code: NotificationDeliveryError['code'],
  message: string,
  retryable: boolean,
  statusCode?: number,
): NotificationDeliveryResult {
  return { status: 'failed', error: { code, message, retryable, ...(statusCode === undefined ? {} : { statusCode }) } };
}

function mapProviderError(error: ResendProviderError, timedOut: boolean): NotificationDeliveryResult {
  const status = error.statusCode;
  if (timedOut || status === 408 || status === 504) {
    return failure('PROVIDER_TIMEOUT', 'Resend request timed out.', true, status ?? undefined);
  }
  if (status === null || status === undefined) {
    return failure('PROVIDER_NETWORK_ERROR', 'Resend could not be reached.', true);
  }
  if (status === 429 || error.name === 'rate_limit_exceeded') {
    return failure('PROVIDER_RATE_LIMITED', 'Resend rate limit was reached.', true, status);
  }
  if (error.name === 'concurrent_idempotent_requests') {
    return failure('PROVIDER_REJECTED', 'The matching Resend request is still in progress.', true, status);
  }
  if (status >= 500 || error.name === 'internal_server_error' || error.name === 'application_error') {
    return failure('PROVIDER_UNAVAILABLE', 'Resend is temporarily unavailable.', true, status);
  }
  return failure('PROVIDER_REJECTED', 'Resend rejected the notification request.', false, status);
}

/** Server-only Resend adapter. Content and subject are supplied by its caller. */
export class ResendEmailNotification implements INotificationIntegration {
  readonly channel = 'email' as const;

  private readonly options: ResendEmailNotificationOptions;
  private cachedClient?: ResendEmailClient;

  constructor(options: ResendEmailNotificationOptions = {}) {
    if (typeof window !== 'undefined') {
      throw new Error('Resend email integration is server-only.');
    }
    this.options = options;
    this.cachedClient = options.client;
  }

  async sendNotification(payload: NotificationMessagePayload): Promise<NotificationDeliveryResult> {
    const config = this.readConfig();
    if (!config) {
      return failure('CONFIGURATION_INVALID', 'Resend configuration is invalid.', false);
    }
    const { apiKey, fromEmail } = config;
    if (!apiKey) return failure('CONFIGURATION_MISSING', 'RESEND_API_KEY is not configured.', false);
    const sender = payload.sender?.trim() || fromEmail;
    if (!sender) return failure('CONFIGURATION_MISSING', 'RESEND_FROM_EMAIL is not configured.', false);
    if (!emailSchema.safeParse(sender).success) return failure('CONFIGURATION_INVALID', 'Resend sender configuration is invalid.', false);

    if (payload.channel !== 'email' || !emailSchema.safeParse(payload.recipient).success ||
        typeof payload.subject !== 'string' || !payload.subject.trim() || payload.subject.length > 998 || !payload.content.trim() ||
        (payload.idempotencyKey !== undefined &&
          (payload.idempotencyKey.length < 1 || payload.idempotencyKey.length > 256))) {
      return failure('INVALID_NOTIFICATION', 'The email notification is invalid.', false);
    }

    const controller = new AbortController();
    const timeoutMs = this.options.timeoutMs ?? 10_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const client = this.getClient(apiKey);
      const requestOptions: CreateEmailRequestOptions = {
        signal: controller.signal,
        ...(payload.idempotencyKey ? { idempotencyKey: payload.idempotencyKey } : {}),
      };
      const result = await client.emails.send({
        from: sender,
        to: payload.recipient,
        subject: payload.subject,
        text: payload.content,
      }, requestOptions);

      if (result.error) return mapProviderError(result.error, controller.signal.aborted);
      if (!result.data || typeof result.data.id !== 'string' || !result.data.id.trim()) {
        return failure('PROVIDER_RESPONSE_INVALID', 'Resend returned an invalid response.', true);
      }
      return { status: 'sent', messageId: result.data.id };
    } catch {
      if (controller.signal.aborted) {
        return failure('PROVIDER_TIMEOUT', 'Resend request timed out.', true);
      }
      return failure('PROVIDER_NETWORK_ERROR', 'Resend could not be reached.', true);
    } finally {
      clearTimeout(timer);
    }
  }

  private readConfig(): { apiKey: string; fromEmail: string } | null {
    try {
      const config = this.options.getConfig?.() ??
        (this.options.apiKey !== undefined && this.options.fromEmail !== undefined ? {} : getServerEnv());
      const apiKey = (this.options.apiKey ?? config.RESEND_API_KEY)?.trim() ?? '';
      const fromEmail = (this.options.fromEmail ?? config.RESEND_FROM_EMAIL)?.trim() ?? '';
      if (apiKey && !apiKeySchema.safeParse(apiKey).success) return null;
      if (fromEmail && !emailSchema.safeParse(fromEmail).success) return null;
      return { apiKey, fromEmail };
    } catch {
      // Runtime environment parsing may include unrelated invalid settings. Never
      // propagate parser details because they can reveal deployment configuration.
      return null;
    }
  }

  private getClient(apiKey: string): ResendEmailClient {
    if (!this.cachedClient) this.cachedClient = new Resend(apiKey);
    return this.cachedClient;
  }
}
