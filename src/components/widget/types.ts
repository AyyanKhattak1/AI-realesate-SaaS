/**
 * UqabAI Real Estate AI Assistant - Widget & Session Types
 *
 * Defines view models, state contracts, and options for the
 * embeddable client chat widget and its headless session hook.
 */

import type { PropertySummary, ViewingSlotSummary } from '../../types/api.ts';
import type { PropertyComparison } from '../../types/property-evidence.ts';
import type { StructuredChatResponse } from '../../types/chat-response.ts';
import type { LeadContactCaptureInput } from '../../types/leads.ts';
import type { PublicAgencySettings } from '../../lib/validation/session.ts';

// ============================================================================
// 1. SESSION STATUS & STATE CONTRACTS
// ============================================================================

export type WidgetSessionStatus =
  | 'uninitialized' // No session initiated yet
  | 'initializing'  // Session handshake (/api/session/init) in progress
  | 'ready'          // Active verified session; ready to accept user messages
  | 'in_flight'      // Chat turn (/api/chat) in progress
  | 'error'          // Recoverable error encountered
  | 'expired';       // Session token has expired; requires re-initialization

export type MessageDeliveryStatus = 'sending' | 'sent' | 'error';

export interface WidgetMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  structuredResponse?: StructuredChatResponse;
  legacyResponse?: boolean;
  createdAt: number;
  status: MessageDeliveryStatus;
  errorMessage?: string;
  suggestedProperties?: PropertySummary[];
  propertyComparison?: PropertyComparison;
  suggestedViewingSlots?: ViewingSlotSummary[];
  appointmentPrompt?: boolean;
  appointmentConfirmed?: boolean;
  appointmentConfirmationSource?: 'appointment_service' | 'local_demo';
  leadCaptured?: boolean;
}

export interface ChatSessionState {
  status: WidgetSessionStatus;
  messages: WidgetMessage[];
  agency: PublicAgencySettings | null;
  sessionId: string | null;
  conversationId: string | null;
  error: {
    code: string;
    message: string;
    statusCode?: number;
  } | null;
  canRetry: boolean;
  isCapturingContact: boolean;
  contactCaptureError: string | null;
  contactCaptureSucceeded: boolean;
  canRetryContactCapture: boolean;
  viewingRequestProperty: { id: string; title: string } | null;
}

// ============================================================================
// 2. HOOK & CLIENT OPTIONS
// ============================================================================

export interface UseChatSessionOptions {
  /** The public embed token for the agency (identifier, not secret) */
  embedToken: string;
  /** Optional API base URL override (defaults to '' for same-origin) */
  apiBaseUrl?: string;
  /** API path prefix; the fixed live demo uses /api/demo while production defaults to /api. */
  apiRoutePrefix?: string;
  /** Parent site origin accepted after browser postMessage validation and server registry verification. */
  tenantOrigin?: string;
  /** Server HMAC binding the registry-verified parent origin to this public embed token. */
  tenantOriginAssertion?: string;
  /** Whether to automatically initialize the session on mount (default: true) */
  autoInit?: boolean;
  /** Custom fetch function for testing or SSR environments */
  customFetch?: typeof fetch;
  /** Custom clock provider for testing */
  now?: () => number;
  /** Custom UUIDv4 generator for testing */
  uuidGenerator?: () => string;
  /** Test seam for generating a one-attempt initialization recovery secret. */
  initializationSecretGenerator?: () => string;
  /** Optional tab-scoped storage adapter. Defaults to browser sessionStorage. */
  sessionStorage?: SessionTokenStorage | null;
}

/** Only the signed bearer token is persisted; transcript and init secrets are not. */
export interface SessionTokenStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface UseChatSessionReturn extends ChatSessionState {
  /** Configures the browser-verified parent origin before hosted sessions start. */
  configureTenantOrigin: (origin: string, assertion: string) => void;
  /** Explicitly triggers session initialization with the agency embed token */
  initSession: () => Promise<void>;
  /** Sends a new user message turn */
  sendMessage: (content: string, selectedViewingSlotId?: string) => Promise<boolean>;
  /** Triggers the proactive AI greeting turn without presenting a user message bubble */
  sendGreeting: () => Promise<boolean>;
  /** Retries the last failed message turn using the preserved idempotency key */
  retryLastMessage: () => Promise<boolean>;
  /** Submits the optional, explicit-consent contact form without sending PII to the model. */
  captureContact: (input: LeadContactCaptureInput) => Promise<boolean>;
  retryContactCapture: () => Promise<boolean>;
  dismissViewingRequest: () => void;
  /** Resets the local session state back to uninitialized */
  resetSession: () => void;
  /** Convenience boolean: whether session is initializing */
  isInitializing: boolean;
  /** Convenience boolean: whether a message turn is currently in flight */
  isSending: boolean;
}

