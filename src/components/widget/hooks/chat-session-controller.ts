/**
 * UqabAI Real Estate AI Assistant - Headless Chat Session Controller
 *
 * Implements a pure TypeScript state machine that manages the widget's
 * conversation lifecycle, tab-scoped signed-token persistence, idempotency preservation,
 * rolling token renewal, and network error recovery without any UI dependencies.
 *
 * SECURITY INVARIANTS:
 * - The signed session token is kept privately in memory and persisted only in
 *   tab-scoped sessionStorage to support authenticated refresh restoration.
 * - Initialization secrets and conversation transcripts are never persisted by the client.
 * - Generates a fresh UUIDv4 Idempotency-Key per turn; strictly preserves the key on retries.
 * - Client-supplied conversation history and session identifiers are NEVER trusted or sent.
 * - Rolling token renewal from response headers is captured seamlessly.
 */

import type {
  ApiResponse,
  ChatResponse,
  SessionInitResponse,
  SessionRestoreResponse,
} from '../../../types/api.ts';
import type { LeadContactCaptureInput, LeadContactCaptureResponse } from '../../../types/leads.ts';
import type {
  ChatSessionState,
  UseChatSessionOptions,
  WidgetMessage,
} from '../types.ts';
import { publicAgencySettingsSchema } from '../../../lib/validation/session.ts';
import { apiChatResponseSchema, restoredChatMessageSchema } from '../../../lib/validation/chat-response.ts';
import {
  PROACTIVE_GREETING_PROMPT,
  PROACTIVE_GREETING_STORAGE_PREFIX,
} from '../../../lib/constants/greeting.ts';

interface PreservedTurn {
  idempotencyKey: string;
  userMessageId: string;
  content: string;
  selectedViewingSlotId?: string;
}

interface PreservedContactTurn {
  idempotencyKey: string;
  payload: LeadContactCaptureInput;
}

export class ChatSessionController {
  // In-memory token storage (strictly private field, never exposed via state)
  #sessionToken: string | null = null;
  #lastTurn: PreservedTurn | null = null;
  #lastContactTurn: PreservedContactTurn | null = null;
  #subscribers = new Set<() => void>();

  #state: ChatSessionState;
  readonly #options: UseChatSessionOptions;
  readonly #fetchFn: typeof fetch;
  readonly #now: () => number;
  readonly #uuid: () => string;
  #initializationSecret: string | null = null;
  #tenantOrigin: string | undefined;
  #tenantOriginAssertion: string | undefined;
  readonly #initializationSecretGenerator: () => string;
  #initializationPromise: Promise<void> | null = null;

  private static readonly uuidV4Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

  constructor(options: UseChatSessionOptions) {
    this.#options = options;
    this.#tenantOrigin = options.tenantOrigin;
    this.#tenantOriginAssertion = options.tenantOriginAssertion;
    this.#fetchFn = options.customFetch ?? ((...args) => globalThis.fetch(...args));
    this.#now = options.now ?? (() => Date.now());
    this.#uuid =
      options.uuidGenerator ??
      (() => {
        if (typeof globalThis.crypto !== 'undefined' && globalThis.crypto.randomUUID) {
          return globalThis.crypto.randomUUID();
        }
        const bytes = new Uint8Array(16);
        if (!globalThis.crypto?.getRandomValues) {
          throw new Error('Secure UUID generation is unavailable in this environment');
        }
        globalThis.crypto.getRandomValues(bytes);
        bytes[6] = (bytes[6] & 0x0f) | 0x40;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
      });
    this.#initializationSecretGenerator = options.initializationSecretGenerator ?? (() => {
      const bytes = new Uint8Array(32);
      if (!globalThis.crypto?.getRandomValues) throw new Error('Secure initialization secret generation is unavailable.');
      globalThis.crypto.getRandomValues(bytes);
      let binary = '';
      for (const byte of bytes) binary += String.fromCharCode(byte);
      return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
    });

    this.#state = {
      status: 'uninitialized',
      messages: [],
      agency: null,
      sessionId: null,
      conversationId: null,
      error: null,
      canRetry: false,
      isCapturingContact: false,
      contactCaptureError: null,
      contactCaptureSucceeded: false,
      canRetryContactCapture: false,
    };
  }

  // ==========================================================================
  // STATE ACCESS & SUBSCRIPTIONS
  // ==========================================================================

  public getState(): ChatSessionState {
    return this.#state;
  }

  public subscribe(listener: () => void): () => void {
    this.#subscribers.add(listener);
    return () => {
      this.#subscribers.delete(listener);
    };
  }

  /** Set only after the hosted iframe validates a parent postMessage event. */
  public configureTenantOrigin(origin: string, assertion: string): void {
    if (!origin || origin === 'null' || !assertion || assertion.length > 2048 || this.#initializationPromise) {
      throw new Error('The widget parent origin is not verified.');
    }
    this.#tenantOrigin = origin;
    this.#tenantOriginAssertion = assertion;
  }

  private notify(): void {
    for (const listener of this.#subscribers) {
      listener();
    }
  }

  private updateState(partial: Partial<ChatSessionState>): void {
    this.#state = { ...this.#state, ...partial };
    this.notify();
  }

  // ==========================================================================
  // SESSION INITIALIZATION
  // ==========================================================================

  /**
   * Initializes the chat session by calling POST /api/session/init.
   * Sends { embedToken } in the request body.
   * Stores the returned signed token privately and persists it in tab-scoped storage.
   */
  public async initSession(): Promise<void> {
    if (this.#initializationPromise) return this.#initializationPromise;
    if (this.#state.status === 'in_flight') return;
    this.#initializationPromise = this.#initializeOrRestoreSession().finally(() => {
      this.#initializationPromise = null;
    });
    return this.#initializationPromise;
  }

  async #initializeOrRestoreSession(): Promise<void> {
    if (this.#sessionToken && this.#state.status === 'ready') return;
    this.updateState({ status: 'initializing', error: null });

    const savedToken = this.#sessionToken ?? this.#readStoredSessionToken();
    if (savedToken) {
      this.#sessionToken = savedToken;
      try {
        const restored = await this.#restoreSession(savedToken);
        if (restored) return;
        // Only an explicit authentication rejection invalidates the saved token.
        this.#sessionToken = null;
        this.#removeStoredSessionToken();
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : 'The conversation could not be restored.';
        this.updateState({ status: 'error', error: { code: 'RESTORE_FAILED', message: `Conversation restoration failed: ${message}` }, canRetry: true });
        return;
      }
    }

    // Never move an in-memory pending transcript/idempotency key to a new conversation.
    if (this.#state.messages.length > 0) {
      this.updateState({ status: 'expired', error: { code: 'SESSION_EXPIRED', message: 'This conversation session has expired. Reset the chat to start a new conversation.' }, canRetry: false });
      return;
    }
    await this.#createNewSession();
  }

  async #restoreSession(token: string): Promise<boolean> {
    const url = this.#apiUrl('session/restore');
    const response = await this.#fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': token, ...this.#tenantOriginHeader() },
      body: JSON.stringify({ embedToken: this.#options.embedToken }),
    });
    if (response.status === 401) return false;
    let json: ApiResponse<SessionRestoreResponse>;
    try {
      json = await response.json() as ApiResponse<SessionRestoreResponse>;
    } catch {
      throw new Error(`Invalid restoration response (HTTP ${response.status}).`);
    }
    if (!response.ok || !json.success) {
      const error = !json.success ? json.error : null;
      throw new Error(error?.message ?? `Conversation restoration failed (HTTP ${response.status}).`);
    }
    const restored = json.data;
    const agency = publicAgencySettingsSchema.safeParse(restored?.agency);
    if (!restored || !ChatSessionController.uuidV4Pattern.test(restored.sessionId) ||
        !ChatSessionController.uuidV4Pattern.test(restored.conversationId) || !agency?.success ||
        !Array.isArray(restored.messages) || restored.messages.length > 1000 ||
        restored.messages.some((message) => !restoredChatMessageSchema.safeParse(message).success)) {
      throw new Error('The server returned an invalid conversation transcript.');
    }

    const renewedToken = response.headers.get('x-session-token');
    if (renewedToken && renewedToken.trim() !== '' && renewedToken.length <= 1024) {
      this.#sessionToken = renewedToken.trim();
    }
    this.#persistSessionToken(this.#sessionToken ?? token);
    const restoredAt = this.#now();
    const messages: WidgetMessage[] = restored.messages.map((message) => ({
      id: this.#uuid(),
      role: message.role,
      content: message.content,
      structuredResponse: message.structuredResponse,
      legacyResponse: message.legacyResponse,
      createdAt: restoredAt,
      status: 'sent',
    }));
    this.updateState({
      status: 'ready', messages, agency: agency.data,
      sessionId: restored.sessionId, conversationId: restored.conversationId,
      error: null, canRetry: false,
    });
    return true;
  }

  async #createNewSession(): Promise<void> {
    const url = this.#apiUrl('session/init');
    try {
      if (!this.#initializationSecret) this.#initializationSecret = this.#initializationSecretGenerator();
      if (!/^[A-Za-z0-9_-]{43}$/.test(this.#initializationSecret)) throw new Error('Invalid initialization secret.');
    } catch {
      this.updateState({ status: 'error', error: { code: 'SECURE_RANDOM_UNAVAILABLE', message: 'A secure session initialization could not be started.' }, canRetry: false });
      return;
    }

    try {
      const response = await this.#fetchFn(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...this.#tenantOriginHeader() },
        body: JSON.stringify({ embedToken: this.#options.embedToken, initializationSecret: this.#initializationSecret }),
      });
      let json: ApiResponse<SessionInitResponse>;
      try { json = await response.json() as ApiResponse<SessionInitResponse>; }
      catch { throw new Error(`Failed to parse response from ${url} (HTTP ${response.status})`); }
      if (!response.ok || !json.success) {
        const errorInfo = (!json.success && json.error) || { code: `HTTP_${response.status}`, message: response.statusText || 'Failed to initialize session' };
        this.updateState({ status: 'error', error: { code: errorInfo.code, message: errorInfo.message, statusCode: response.status }, canRetry: true });
        return;
      }
      const initData = json.data;
      const agency = initData?.agency ? publicAgencySettingsSchema.safeParse(initData.agency) : null;
      if (typeof initData?.sessionToken !== 'string' || initData.sessionToken.trim() === '' ||
          initData.sessionToken.length > 1024 || !ChatSessionController.uuidV4Pattern.test(initData.sessionId) ||
          !ChatSessionController.uuidV4Pattern.test(initData.conversationId) || !agency?.success) {
        this.updateState({ status: 'error', error: { code: 'INVALID_RESPONSE', message: 'Session initialization returned an invalid response.' }, canRetry: true });
        return;
      }
      this.#sessionToken = initData.sessionToken.trim();
      this.#persistSessionToken(this.#sessionToken);
      this.#initializationSecret = null;
      this.updateState({ status: 'ready', agency: agency.data, sessionId: initData.sessionId,
        conversationId: initData.conversationId, error: null, canRetry: false });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.updateState({ status: 'error', error: { code: 'NETWORK_ERROR', message: `Network error during session initialization: ${message}` }, canRetry: true });
    }
  }

  #sessionStorageKey(): string {
    const base = this.#options.apiBaseUrl ?? '';
    const prefix = (this.#options.apiRoutePrefix ?? '/api').replace(/\/$/, '');
    return `uqabai:session-token:v1:${encodeURIComponent(base + prefix)}:${encodeURIComponent(this.#options.embedToken)}`;
  }

  #tenantOriginHeader(): Record<string, string> {
    const origin = this.#tenantOrigin;
    if (origin === undefined) return {};
    return {
      'X-Widget-Origin': origin,
      'X-Widget-Origin-Assertion': this.#tenantOriginAssertion ?? '',
    };
  }

  #storage() {
    if (this.#options.sessionStorage !== undefined) return this.#options.sessionStorage;
    try { return typeof window === 'undefined' ? null : window.sessionStorage; }
    catch { return null; }
  }

  #readStoredSessionToken(): string | null {
    try {
      const token = this.#storage()?.getItem(this.#sessionStorageKey()) ?? null;
      return token && token.length <= 1024 ? token : null;
    } catch { return null; }
  }

  #persistSessionToken(token: string): void {
    try { this.#storage()?.setItem(this.#sessionStorageKey(), token); }
    catch { /* Storage may be unavailable; the active in-memory session still works. */ }
  }

  #removeStoredSessionToken(): void {
    try { this.#storage()?.removeItem(this.#sessionStorageKey()); }
    catch { /* Ignore unavailable tab storage. */ }
  }

  // ==========================================================================
  // SEND MESSAGE TURN
  // ==========================================================================

  /**
   * Sends a new message turn to POST /api/chat.
   * Generates a fresh UUIDv4 Idempotency-Key.
   * Rejects concurrent submissions when already in_flight.
   */
  public async sendMessage(rawContent: string, selectedViewingSlotId?: string): Promise<boolean> {
    const content = rawContent.trim();
    if (!content) {
      return false;
    }
    if (selectedViewingSlotId && !ChatSessionController.uuidV4Pattern.test(selectedViewingSlotId)) return false;

    // Guard: Prevent concurrent in_flight submissions
    if (this.#state.status === 'in_flight' || this.#state.status === 'initializing') {
      return false;
    }

    // Guard: Require initialized session token
    if (!this.#sessionToken || this.#state.status === 'uninitialized') {
      await this.initSession();
      if (!this.#sessionToken) {
        return false;
      }
    }

    // Generate a fresh UUIDv4 idempotency key for this new turn
    const idempotencyKey = this.#uuid();
    const userMessageId = this.#uuid();
    if (!ChatSessionController.uuidV4Pattern.test(idempotencyKey) || !ChatSessionController.uuidV4Pattern.test(userMessageId)) {
      this.updateState({
        status: 'error',
        error: { code: 'UUID_GENERATION_FAILED', message: 'A secure UUIDv4 could not be generated.' },
        canRetry: false,
      });
      return false;
    }

    const optimisticMessage: WidgetMessage = {
      id: userMessageId,
      role: 'user',
      content,
      createdAt: this.#now(),
      status: 'sending',
    };

    // Preserve turn context for deterministic retries
    this.#lastTurn = {
      idempotencyKey,
      userMessageId,
      content,
      selectedViewingSlotId,
    };

    this.updateState({
      status: 'in_flight',
      messages: [...this.#state.messages, optimisticMessage],
      error: null,
      canRetry: false,
    });

    return this.#executeChatTurn(idempotencyKey, userMessageId, content, selectedViewingSlotId);
  }

  /**
   * Triggers the proactive AI greeting turn without presenting a user message bubble.
   * Gemini generates the first message based on tenant branding and system instructions.
   * Safe to call repeatedly; uses session storage to guarantee exactly-once execution per session.
   */
  public async sendGreeting(): Promise<boolean> {
    if (this.#state.status === 'in_flight' || this.#state.status === 'initializing') {
      return false;
    }
    if (this.#state.messages.length > 0) {
      return false;
    }
    if (!this.#sessionToken || this.#state.status === 'uninitialized') {
      await this.initSession();
      if (!this.#sessionToken) {
        return false;
      }
    }
    const conversationId = this.#state.conversationId;
    if (!conversationId) return false;

    const storageKey = `${PROACTIVE_GREETING_STORAGE_PREFIX}:${encodeURIComponent(this.#options.embedToken)}:${encodeURIComponent(conversationId)}`;
    try {
      if (this.#storage()?.getItem(storageKey)) return false;
    } catch { /* ignore */ }

    try {
      this.#storage()?.setItem(storageKey, '1');
    } catch { /* ignore */ }

    const idempotencyKey = this.#uuid();
    const userMessageId = this.#uuid();
    if (!ChatSessionController.uuidV4Pattern.test(idempotencyKey) || !ChatSessionController.uuidV4Pattern.test(userMessageId)) {
      try { this.#storage()?.removeItem(storageKey); } catch { /* ignore */ }
      return false;
    }

    this.updateState({
      status: 'in_flight',
      error: null,
      canRetry: false,
    });

    try {
      const success = await this.#executeChatTurn(idempotencyKey, userMessageId, PROACTIVE_GREETING_PROMPT, undefined, { isGreeting: true });
      if (!success) {
        try { this.#storage()?.removeItem(storageKey); } catch { /* ignore */ }
      }
      return success;
    } catch (err) {
      try { this.#storage()?.removeItem(storageKey); } catch { /* ignore */ }
      throw err;
    }
  }

  // ==========================================================================
  // RETRY LAST MESSAGE
  // ==========================================================================

  /**
   * Retries the last failed message turn.
   * Strictly preserves the original Idempotency-Key and payload.
   */
  public async retryLastMessage(): Promise<boolean> {
    if (!this.#lastTurn || this.#state.status === 'in_flight') {
      return false;
    }

    const { idempotencyKey, userMessageId, content } = this.#lastTurn;

    // If session expired, re-initialize first
    if (!this.#sessionToken) {
      // A pending idempotent turn belongs to the old conversation. Never replay
      // it under a fresh session after the original credential has expired.
      if (this.#state.messages.length > 0) return false;
      await this.initSession();
      if (!this.#sessionToken) {
        return false;
      }
    }

    // Reset user message state to 'sending'
    const updatedMessages = this.#state.messages.map((m) =>
      m.id === userMessageId ? { ...m, status: 'sending' as const, errorMessage: undefined } : m
    );

    this.updateState({
      status: 'in_flight',
      messages: updatedMessages,
      error: null,
      canRetry: false,
    });

    return this.#executeChatTurn(idempotencyKey, userMessageId, content, this.#lastTurn.selectedViewingSlotId);
  }

  // ==========================================================================
  // PRIVATE CHAT TURN DISPATCH
  // ==========================================================================

  async #executeChatTurn(
    idempotencyKey: string,
    userMessageId: string,
    content: string,
    selectedViewingSlotId?: string,
    turnOptions?: { isGreeting?: boolean }
  ): Promise<boolean> {
    const url = this.#apiUrl('chat');

    try {
      const response = await this.#fetchFn(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Session-Token': this.#sessionToken!,
          'Idempotency-Key': idempotencyKey,
          ...this.#tenantOriginHeader(),
        },
        body: JSON.stringify({
          embedToken: this.#options.embedToken,
          message: content,
          ...(selectedViewingSlotId ? { selectedViewingSlotId } : {}),
        }),
      });

      // 1. Capture Rolling Renewal Token from response headers (if present)
      const renewedToken = response.headers.get('x-session-token');
      if (renewedToken && renewedToken.trim() !== '' && renewedToken.length <= 1024) {
        this.#sessionToken = renewedToken.trim();
        this.#persistSessionToken(this.#sessionToken);
      }

      // 2. Parse JSON response
      let json: ApiResponse<ChatResponse>;
      try {
        json = (await response.json()) as ApiResponse<ChatResponse>;
      } catch {
        throw new Error(`Failed to parse response from ${url} (HTTP ${response.status})`);
      }

      // 3. Handle Successful Response (HTTP 200)
      if (response.ok && json.success) {
        const chatValidation = apiChatResponseSchema.safeParse(json.data);
        if (!chatValidation.success) {
          throw new Error(`Invalid chat response from ${url}`);
        }
        const chatData = chatValidation.data;

        // Mark user message as sent (or keep state messages if greeting turn)
        const updatedMessages = turnOptions?.isGreeting
          ? this.#state.messages
          : this.#state.messages.map((m) =>
              m.id === userMessageId ? { ...m, status: 'sent' as const } : m
            );

        // Append assistant message
        const assistantMessage: WidgetMessage = {
          id: this.#uuid(),
          role: 'assistant',
          content: chatData.message,
          structuredResponse: chatData.structuredResponse,
          legacyResponse: chatData.legacyResponse,
          createdAt: this.#now(),
          status: 'sent',
          suggestedProperties: chatData.suggestedProperties,
          propertyComparison: chatData.propertyComparison,
          suggestedViewingSlots: chatData.suggestedViewingSlots,
          appointmentPrompt: chatData.appointmentPrompt,
          appointmentConfirmed: chatData.appointmentConfirmed,
          appointmentConfirmationSource: chatData.appointmentConfirmationSource,
          leadCaptured: chatData.leadCaptured,
        };

        // Clear last turn (completed successfully)
        this.#lastTurn = null;

        this.updateState({
          status: 'ready',
          messages: [...updatedMessages, assistantMessage],
          error: null,
          canRetry: false,
        });

        return true;
      }

      // 4. Handle HTTP Error Responses
      const errorInfo = (!json.success && json.error) || {
        code: `HTTP_${response.status}`,
        message: response.statusText || 'Chat request failed',
      };

      const normalizedError = `${errorInfo.code} ${errorInfo.message}`.toLowerCase();
      const isExpired = response.status === 401 &&
        (normalizedError.includes('expired') || normalizedError.includes('lifetime'));

      if (isExpired) {
        // Clear in-memory token on expiration
        this.#sessionToken = null;
        this.#removeStoredSessionToken();
      }

      if (turnOptions?.isGreeting) {
        this.updateState({
          status: isExpired ? 'expired' : 'error',
          error: {
            code: errorInfo.code,
            message: errorInfo.message,
            statusCode: response.status,
          },
          canRetry: false,
        });
        return false;
      }

      // Update message with error state without dropping it
      const updatedMessages = this.#state.messages.map((m) =>
        m.id === userMessageId
          ? {
              ...m,
              status: 'error' as const,
              errorMessage: errorInfo.message,
            }
          : m
      );

      this.updateState({
        status: isExpired ? 'expired' : 'error',
        messages: updatedMessages,
        error: {
          code: errorInfo.code,
          message: errorInfo.message,
          statusCode: response.status,
        },
        canRetry: true,
      });

      return false;
    } catch (err: unknown) {
      // 5. Handle Network Dropouts / Offline Failures
      const message = err instanceof Error ? err.message : String(err);

      if (turnOptions?.isGreeting) {
        this.updateState({
          status: 'error',
          error: {
            code: 'NETWORK_ERROR',
            message: `Network error: ${message}`,
          },
          canRetry: false,
        });
        return false;
      }

      const updatedMessages = this.#state.messages.map((m) =>
        m.id === userMessageId
          ? {
              ...m,
              status: 'error' as const,
              errorMessage: `Network error: ${message}`,
            }
          : m
      );

      this.updateState({
        status: 'error',
        messages: updatedMessages,
        error: {
          code: 'NETWORK_ERROR',
          message: `Network error: ${message}`,
        },
        canRetry: true,
      });

      return false;
    }
  }

  // ==========================================================================
  // RESET SESSION
  // ==========================================================================

  /**
   * Resets the entire session state and removes the persisted session token.
   */
  /** Sends visitor contact details only after explicit form consent. */
  public async captureContact(input: LeadContactCaptureInput): Promise<boolean> {
    if (input?.consentToContact !== true || this.#state.status === 'in_flight' || this.#state.status === 'initializing') return false;
    if (!this.#sessionToken) {
      if (this.#state.messages.length > 0) return false;
      await this.initSession();
      if (!this.#sessionToken) return false;
    }
    const idempotencyKey = this.#uuid();
    if (!ChatSessionController.uuidV4Pattern.test(idempotencyKey)) return false;
    const payload = { ...input };
    this.#lastContactTurn = { idempotencyKey, payload };
    return this.#executeContactCapture(idempotencyKey, payload);
  }

  public async retryContactCapture(): Promise<boolean> {
    if (!this.#lastContactTurn || this.#state.status === 'in_flight') return false;
    if (!this.#sessionToken) {
      if (this.#state.messages.length > 0) return false;
      await this.initSession();
      if (!this.#sessionToken) return false;
    }
    return this.#executeContactCapture(this.#lastContactTurn.idempotencyKey, this.#lastContactTurn.payload);
  }

  async #executeContactCapture(idempotencyKey: string, payload: LeadContactCaptureInput): Promise<boolean> {
    const url = this.#apiUrl('lead/capture');
    this.updateState({ status: 'in_flight', isCapturingContact: true, contactCaptureError: null, contactCaptureSucceeded: false, canRetryContactCapture: false });
    try {
      const response = await this.#fetchFn(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Session-Token': this.#sessionToken!, 'Idempotency-Key': idempotencyKey, ...this.#tenantOriginHeader() },
        body: JSON.stringify({ embedToken: this.#options.embedToken, ...payload }),
      });
      const renewedToken = response.headers.get('x-session-token');
      if (renewedToken && renewedToken.trim() !== '' && renewedToken.length <= 1024) {
        this.#sessionToken = renewedToken.trim();
        this.#persistSessionToken(this.#sessionToken);
      }
      const json = await response.json() as ApiResponse<LeadContactCaptureResponse>;
      if (response.ok && json.success && json.data?.captured === true) {
        this.#lastContactTurn = null;
        this.updateState({ status: 'ready', isCapturingContact: false, contactCaptureSucceeded: true, contactCaptureError: null, canRetryContactCapture: false });
        return true;
      }
      const expired = response.status === 401;
      if (expired) {
        this.#sessionToken = null;
        this.#removeStoredSessionToken();
      }
      const message = !json.success && json.error?.message
        ? json.error.message
        : 'Contact capture could not be confirmed. You can safely retry this request.';
      this.updateState({ status: expired ? 'expired' : 'ready', isCapturingContact: false, contactCaptureSucceeded: false, contactCaptureError: message, canRetryContactCapture: true });
      return false;
    } catch {
      this.updateState({ status: 'ready', isCapturingContact: false, contactCaptureSucceeded: false, contactCaptureError: 'Contact capture could not be confirmed. You can safely retry this request.', canRetryContactCapture: true });
      return false;
    }
  }

  public resetSession(): void {
    this.#sessionToken = null;
    this.#removeStoredSessionToken();
    this.#initializationSecret = null;
    this.#lastTurn = null;
    this.#lastContactTurn = null;
    this.updateState({
      status: 'uninitialized',
      messages: [],
      agency: null,
      sessionId: null,
      conversationId: null,
      error: null,
      canRetry: false,
      isCapturingContact: false,
      contactCaptureError: null,
      contactCaptureSucceeded: false,
      canRetryContactCapture: false,
    });
  }

  // ==========================================================================
  // INSPECTION HELPERS (Strictly for unit testing)
  // ==========================================================================

  /**
   * Returns whether an active session token is held in-memory.
   * Does NOT reveal the token string itself.
   */
  public hasSessionToken(): boolean {
    return this.#sessionToken !== null && this.#sessionToken.length > 0;
  }

  #apiUrl(path: string): string {
    const base = this.#options.apiBaseUrl ?? '';
    const prefix = (this.#options.apiRoutePrefix ?? '/api').replace(/\/$/, '');
    return `${base}${prefix}/${path}`;
  }

  /**
   * Returns the current preserved idempotency key (for testing).
   */
  public getPreservedIdempotencyKey(): string | null {
    return this.#lastTurn?.idempotencyKey ?? null;
  }
}

