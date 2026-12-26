/**
 * UqabAI Real Estate AI Assistant - Provider Abstractions
 * 
 * Defines provider interfaces for:
 * 1. AI Providers (LLM engines with tool calling)
 * 2. Property Data Sources (Website extraction, CRM/MLS feeds)
 * 3. External Integrations (Calendars, CRMs, Messaging, Outbox dispatcher)
 * 
 * INVARIANT: These are contracts and interfaces only. External SDKs and services
 * are intentionally deferred to future milestones.
 */

// ============================================================================
// 1. AI PROVIDER ABSTRACTIONS
// ============================================================================

export type AIRole = 'system' | 'user' | 'assistant' | 'tool';

export interface AIToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /** Provider-owned opaque continuation data; never rendered to visitors. */
  providerMetadata?: { geminiThoughtSignature?: string };
}

export interface AIMessage {
  role: AIRole;
  content: string;
  /** Server-owned persistence metadata; providers must not treat it as conversation text. */
  metadata?: Record<string, unknown>;
  /** Tool calls requested by the model (present on 'assistant' messages only) */
  toolCalls?: AIToolCall[];
  /**
   * Identifies which tool call this result responds to (present on 'tool' messages).
   * Must match a toolCall.id from the preceding assistant message.
   */
  toolCallId?: string;
  /**
   * Tool name (present on 'tool' messages). Lets the model correlate results
   * to the tool that was called, since some providers require it.
   */
  name?: string;
}

export interface AIToolParameterSchema {
  type: string;
  properties: Record<string, unknown>;
  required?: string[];
  dependentRequired?: Record<string, string[]>;
  description?: string;
}

export interface AIToolDefinition {
  name: string;
  description: string;
  parameters: AIToolParameterSchema;
}

export interface AICompletionOptions {
  model?: string;
  temperature?: number;
  maxTokens?: number;
  systemPrompt?: string;
  tools?: AIToolDefinition[];
  /** Optional cancellation signal for cooperative execution abortion */
  signal?: AbortSignal;
}

export interface AICompletionResult {
  message: AIMessage;
  finishReason: 'stop' | 'tool_calls' | 'length' | 'error';
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
}

export interface AIStreamChunk {
  delta: string;
  toolCallDelta?: Partial<AIToolCall>;
  isComplete: boolean;
}

export interface IAIProvider {
  /** Unique identifier for the provider (e.g. 'google-gemini', 'anthropic-claude', 'openai') */
  readonly providerId: string;

  /**
   * Generates a non-streaming completion with optional tool/function calling.
   */
  generateCompletion(
    messages: AIMessage[],
    options?: AICompletionOptions
  ): Promise<AICompletionResult>;

  /**
   * Generates a streaming completion for real-time widget token delivery.
   */
  streamCompletion?(
    messages: AIMessage[],
    options?: AICompletionOptions
  ): AsyncIterable<AIStreamChunk>;
}

// ============================================================================
// 2. PROPERTY DATA SOURCE ABSTRACTIONS
// ============================================================================

export interface ExtractedPropertyListing {
  externalId: string;
  title: string;
  description?: string | null;
  listingType: 'sale' | 'rent';
  propertyType: string;
  price: number;
  currency: string;
  rentalFrequency?: 'yearly' | 'monthly' | 'weekly' | 'daily' | null;
  bedrooms?: number | null;
  bathrooms?: number | null;
  areaValue?: number | null;
  areaUnit?: 'sqft' | 'sqm';
  city: string;
  community?: string | null;
  subCommunity?: string | null;
  address?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  amenities?: string[];
  features?: Record<string, unknown>;
  imageUrls: string[];
  listingUrl: string;
  rawSourceData?: Record<string, unknown>;
}

export interface ExtractionJobConfig {
  sourceId: string;
  sourceUrl?: string | null;
  credentials?: Record<string, unknown>;
  options?: Record<string, unknown>;
}

export interface ExtractionResult {
  sourceId: string;
  properties: ExtractedPropertyListing[];
  totalExtracted: number;
  errors?: string[];
  syncedAt: Date;
}

export interface IPropertyDataSource {
  readonly sourceType: 'website_scrape' | 'crm_feed' | 'manual' | 'api';

  /**
   * Ingests listings from the configured source according to its sync interval.
   */
  extractListings(config: ExtractionJobConfig): Promise<ExtractionResult>;
}

// ============================================================================
// 3. EXTERNAL INTEGRATIONS ABSTRACTIONS
// ============================================================================

export interface CalendarEventPayload {
  appointmentId: string;
  summary: string;
  description: string;
  startTime: string; // ISO 8601 with offset
  endTime: string; // ISO 8601 with offset
  attendeeEmail?: string | null;
  location?: string | null;
}

export interface CalendarEventResult {
  externalEventId: string;
  htmlLink?: string;
}

export interface ICalendarIntegration {
  readonly providerName: string;
  createEvent(payload: CalendarEventPayload): Promise<CalendarEventResult>;
  cancelEvent(externalEventId: string): Promise<boolean>;
  updateEvent(externalEventId: string, payload: Partial<CalendarEventPayload>): Promise<CalendarEventResult>;
}

export interface CRMLeadPayload {
  leadId: string;
  fullName?: string | null;
  email?: string | null;
  phone?: string | null;
  intent?: string | null;
  budgetMin?: number | null;
  budgetMax?: number | null;
  currency?: string | null;
  timeline?: string | null;
  notes?: string | null;
}

export interface ICRMIntegration {
  readonly crmName: string;
  syncLead(payload: CRMLeadPayload): Promise<{ externalCrmId: string }>;
}

export interface NotificationMessagePayload {
  recipient: string; // Phone number or email
  channel: 'whatsapp' | 'email' | 'sms';
  /** Required by email providers. The caller owns subject and message construction. */
  subject?: string;
  /** Optional immutable sender snapshot; otherwise provider configuration supplies it. */
  sender?: string;
  content: string;
  templateName?: string;
  /** Stable per-delivery key, forwarded to providers that support idempotency. */
  idempotencyKey?: string;
  variables?: Record<string, string>;
}

export type NotificationDeliveryErrorCode =
  | 'CONFIGURATION_MISSING'
  | 'CONFIGURATION_INVALID'
  | 'INVALID_NOTIFICATION'
  | 'PROVIDER_REJECTED'
  | 'PROVIDER_RATE_LIMITED'
  | 'PROVIDER_UNAVAILABLE'
  | 'PROVIDER_TIMEOUT'
  | 'PROVIDER_NETWORK_ERROR'
  | 'PROVIDER_RESPONSE_INVALID';

export interface NotificationDeliveryError {
  code: NotificationDeliveryErrorCode;
  message: string;
  retryable: boolean;
  statusCode?: number;
}

export type NotificationDeliveryResult =
  | { status: 'sent' | 'queued'; messageId: string }
  | { status: 'failed'; error: NotificationDeliveryError };

export interface INotificationIntegration {
  readonly channel: 'whatsapp' | 'email' | 'sms';
  sendNotification(payload: NotificationMessagePayload): Promise<NotificationDeliveryResult>;
}

export interface IOutboxDispatcher {
  /**
   * Claims and dispatches pending events from the lead_events outbox table.
   * Utilizes SELECT FOR UPDATE SKIP LOCKED with lease timeouts to prevent double delivery.
   */
  dispatchPendingEvents(batchSize?: number): Promise<{ processed: number; failed: number }>;
}

