/**
 * UqabAI Real Estate AI Assistant - Chat Service Orchestrator
 *
 * Implements IChatService, coordinating:
 * 1. Trusted server-side context & identity enforcement
 * 2. Pre-mutex idempotency cache lookup
 * 3. Per-conversation turn mutex acquisition
 * 4. Post-mutex idempotency recheck & atomic reservation
 * 5. Server-authoritative conversation history loading
 * 6. AI Assistant Engine execution
 * 7. Atomic conversation turn persistence
 * 8. Completed response caching with 5-minute TTL
 * 9. Safe rollback / reservation release on failure
 *
 * INVARIANTS:
 * - NEVER trust client-supplied conversation history (`request.history`).
 * - MUST require a valid UUIDv4 idempotency key for all chat requests.
 * - MUST hold the turn mutex during AI engine execution and persistence.
 * - MUST release idempotency reservations on failure so clients can retry.
 */

import { AppError } from '../../lib/security/errors.ts';
import { GeminiProviderError } from '../../providers/ai/gemini-provider.ts';
import { TenantConversationStoreError } from '../tenant/supabase-tenant-conversation-store.ts';
import { AgencySettingsConfigurationError } from '../tenant/agency-settings-repository.ts';
import { randomUUID } from 'node:crypto';
import type { ChatRequest, ChatResponse } from '../../types/api';
import type { TenantContext } from '../../types/tenant';
import type { AgencySettings } from '../../types/database';
import type {
  ChatExecutionOptions,
  IConversationStore,
  IIdempotencyManager,
  ITurnMutex,
} from '../../types/chat';
import type { IChatService } from '../../types/services';
import { ConversationContext } from './conversation-context.ts';
import { AIEngine, type EngineRequest, type EngineResponse } from './ai-engine.ts';
import {
  computeRequestFingerprint,
  isValidIdempotencyKey,
} from './idempotency.ts';

export interface ChatServiceDependencies {
  aiEngine: AIEngine;
  conversationStore: IConversationStore;
  turnMutex: ITurnMutex;
  idempotencyManager: IIdempotencyManager<ChatResponse>;
  defaultAgencySettings?: AgencySettings;
  /** Optional server-side agency settings reader used by persistent runtimes. */
  getAgencySettings?: (context: TenantContext) => Promise<AgencySettings>;
  /** Synthetic/test-only mode. Settings are required unless explicitly disabled. */
  requireAgencySettings?: boolean;
}

/** Test/evaluation fixture helper. Production and demo compositions require validated settings. */
export function createDefaultAgencySettings(context: TenantContext): AgencySettings {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    is_singleton: true,
    agency_name: context.agency.name,
    brand_color: null,
    logo_url: null,
    primary_contact_email: null,
    primary_contact_phone: null,
    timezone: context.agency.timezone || 'Asia/Dubai',
    default_currency: 'AED',
    assistant_name: `${context.agency.name} Assistant`,
    assistant_instructions: null,
    assistant_personality: 'professional, warm, helpful',
    operating_hours: {
      monday: { start: '09:00', end: '18:00' },
      tuesday: { start: '09:00', end: '18:00' },
      wednesday: { start: '09:00', end: '18:00' },
      thursday: { start: '09:00', end: '18:00' },
      friday: { start: '09:00', end: '18:00' },
      saturday: { start: '10:00', end: '16:00' },
      sunday: null,
    },
    qualification_criteria: {
      collect_budget: true,
      collect_timeline: true,
      collect_property_type: true,
    },
    fallback_contact_info: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
}

export class ChatService implements IChatService {
  private readonly aiEngine: AIEngine;
  private readonly conversationStore: IConversationStore;
  private readonly turnMutex: ITurnMutex;
  private readonly idempotencyManager: IIdempotencyManager<ChatResponse>;
  private readonly defaultAgencySettings?: AgencySettings;
  private readonly getAgencySettings?: (context: TenantContext) => Promise<AgencySettings>;
  private readonly requireAgencySettings: boolean;

  constructor(dependencies: ChatServiceDependencies) {
    this.aiEngine = dependencies.aiEngine;
    this.conversationStore = dependencies.conversationStore;
    this.turnMutex = dependencies.turnMutex;
    this.idempotencyManager = dependencies.idempotencyManager;
    this.defaultAgencySettings = dependencies.defaultAgencySettings;
    this.getAgencySettings = dependencies.getAgencySettings;
    this.requireAgencySettings = dependencies.requireAgencySettings ?? true;
  }

  /**
   * Processes a single conversational turn with full concurrency protection and idempotency.
   */
  async processChat(
    context: TenantContext,
    request: ChatRequest,
    options?: ChatExecutionOptions
  ): Promise<ChatResponse> {
    const requestId = randomUUID();
    const processStartedAt = performance.now();
    const timing = (stage: string, startedAt: number, outcome = 'success') => {
      try {
        console.info('[chat-service] timing', {
          requestId,
          stage,
          elapsedMs: Math.max(0, performance.now() - startedAt),
          outcome,
        });
      } catch { /* Diagnostics must never affect chat processing. */ }
    };
    const runTimed = async <T>(stage: string, operation: () => Promise<T>): Promise<T> => {
      const startedAt = performance.now();
      try {
        const result = await operation();
        timing(stage, startedAt);
        return result;
      } catch (error) {
        timing(stage, startedAt, error instanceof AppError ? error.code : 'operation_failed');
        throw error;
      }
    };
    const agencyId = context.agency.id;

    // 1. Resolve conversationId authoritatively
    const rawConversationId = options?.conversationId ?? request.sessionId;
    if (!rawConversationId || typeof rawConversationId !== 'string' || rawConversationId.trim() === '') {
      throw AppError.badRequest('Valid conversationId or sessionId is required.');
    }
    const conversationId = rawConversationId.trim();

    // 2. Validate idempotencyKey (mandatory for all chat turns)
    const idempotencyKey = options?.idempotencyKey;
    if (!idempotencyKey || !isValidIdempotencyKey(idempotencyKey)) {
      throw AppError.badRequest(
        'A valid UUIDv4 idempotencyKey is required for chat requests.'
      );
    }

    // 3. Normalize user message & compute payload fingerprint
    if (!request.message || typeof request.message !== 'string' || request.message.trim() === '') {
      throw AppError.badRequest('Chat message content cannot be empty.');
    }
    const normalizedMessage = request.message.trim();
    const fingerprint = computeRequestFingerprint(request.selectedViewingSlotId
      ? `${normalizedMessage}\nselectedViewingSlotId:${request.selectedViewingSlotId}`
      : normalizedMessage);

    const readDurableTurn = async (): Promise<ChatResponse | null> => {
      const persistedTurn = await this.conversationStore.findTurnByIdempotencyKey(
        agencyId,
        conversationId,
        idempotencyKey
      );
      if (!persistedTurn) return null;
      if (persistedTurn.requestFingerprint !== fingerprint) {
        throw AppError.conflict(
          'Idempotency key reuse with a different request payload is prohibited.'
        );
      }
      if (persistedTurn.status === 'completed') {
        const response = persistedTurn.response ?? persistedTurn.metadata?.response;
        if (!response) {
          throw AppError.conflict('The completed turn has no recoverable response.');
        }
        return response;
      }
      if (persistedTurn.status === 'recovery_required') {
        throw AppError.conflict(
          `An external mutation may have succeeded, but turn persistence failed. Manual recovery is required: ${persistedTurn.recoveryReason ?? 'no additional detail is available.'}`
        );
      }
      throw AppError.conflict('A request with this idempotency key is currently in flight.');
    };

    // The durable turn record is authoritative; process-local cache contents
    // cannot produce a successful replay or override its fingerprint/state.
    const recoveredResponse = await runTimed('idempotency_initial_lookup', readDurableTurn);
    if (recoveredResponse) return recoveredResponse;

    // 5. Acquire turn mutex for exclusive per-conversation execution
    const mutexStartedAt = performance.now();
    try { return await this.turnMutex.runExclusive(
      agencyId,
      conversationId,
      async (mutexSignal) => {
        timing('mutex_wait', mutexStartedAt);
        const postMutexResponse = await runTimed('idempotency_post_mutex_lookup', readDurableTurn);
        if (postMutexResponse) return postMutexResponse;

        const turnReservation = await runTimed('turn_reservation', () => this.conversationStore.reserveTurn(
          agencyId, conversationId, idempotencyKey, fingerprint
        ));
        if (turnReservation.state === 'completed') {
          if (turnReservation.turn.requestFingerprint !== fingerprint) {
            throw AppError.conflict('Idempotency key reuse with a different request payload is prohibited.');
          }
          const response = turnReservation.turn.response ?? turnReservation.turn.metadata?.response;
          if (!response) throw AppError.conflict('The completed turn has no recoverable response.');
          return response;
        }
        if (turnReservation.state === 'mismatch') {
          throw AppError.conflict('Idempotency key reuse with a different request payload is prohibited.');
        }
        if (turnReservation.state === 'recovery_required') {
          throw AppError.conflict(
            `An external mutation may have succeeded, but turn persistence failed. Manual recovery is required: ${turnReservation.reason}`
          );
        }
        if (turnReservation.state === 'in_flight') {
          throw AppError.conflict('A request with this idempotency key is currently in flight.');
        }

        let reservationSettled = false;
        let hasAttemptedMutation = false;
        let hasSucceededMutation = false;

        try {
          // Check for early cancellation before invoking AI Engine
          if (mutexSignal.aborted || options?.signal?.aborted) {
            throw new Error('Chat request was aborted before AI engine execution.');
          }

          // 8. Server-authoritative history loading (client-provided request.history is IGNORED)
          const historicalMessages = await runTimed('conversation_history', () => this.conversationStore.getHistory(agencyId, conversationId));

          // 9. Reconstruct conversation context from stored history
          const conversationContext = new ConversationContext(agencyId, conversationId);
          conversationContext.loadHistory(historicalMessages);

          // 10. Prepare agency settings
          let agencySettings: AgencySettings;
          if (this.requireAgencySettings) {
            if (!this.getAgencySettings) throw new AgencySettingsConfigurationError();
            agencySettings = await runTimed('agency_settings', () => this.getAgencySettings!(context));
          } else {
            agencySettings = options?.agencySettings ?? (this.getAgencySettings
              ? await runTimed('agency_settings', () => this.getAgencySettings!(context))
              : undefined) ?? this.defaultAgencySettings ?? createDefaultAgencySettings(context);
          }

          const engineRequest: EngineRequest = {
            requestId,
            conversationId,
            idempotencyKey,
          sessionId: request.sessionId,
            userMessage: normalizedMessage,
            agencySettings,
            conversationContext,
          selectedViewingSlotId: request.selectedViewingSlotId,
            signal: mutexSignal,
          onMutationStarted: () => {
            hasAttemptedMutation = true;
          },
          onMutationSucceeded: () => {
            hasAttemptedMutation = true;
            hasSucceededMutation = true;
          },
          };

          // 11. Execute AI assistant engine with cancellation signal
          const engineResponse: EngineResponse = await runTimed('ai_engine', () => this.aiEngine.processRequest(engineRequest, context));

          // 12. Extract the newly produced turn messages via authoritative active-turn tracker
          // Fix F-01: Never rely on index slicing against historical length, which breaks on history trimming
          const turnMessages = conversationContext.getActiveTurnMessages();

          // 13. Build standardized ChatResponse
          const chatResponse: ChatResponse = {
            sessionId: request.sessionId,
            message: engineResponse.message,
            structuredResponse: engineResponse.structuredResponse,
            suggestedProperties: engineResponse.suggestedProperties,
            propertyComparison: engineResponse.propertyComparison,
            suggestedViewingSlots: engineResponse.suggestedViewingSlots,
            appointmentPrompt: (engineResponse.suggestedViewingSlots?.length ?? 0) > 0,
            appointmentConfirmed: engineResponse.appointmentConfirmed,
            appointmentConfirmationSource: engineResponse.appointmentConfirmationSource,
            leadCaptured: false,
          };

          // 14. Atomically persist turn to conversation store with recovery metadata
          await runTimed('conversation_persistence', () => this.conversationStore.appendTurn(
            agencyId,
            conversationId,
            turnMessages,
            {
              idempotencyKey,
              requestFingerprint: fingerprint,
              response: chatResponse,
            }
          ));

          // 15. Complete idempotency reservation and cache response
          reservationSettled = true;
          try {
            await runTimed('idempotency_completion', () => this.idempotencyManager.complete(
              agencyId,
              conversationId,
              idempotencyKey,
              fingerprint,
              chatResponse
            ));
          } catch {
            // Fix F-03: If persistence succeeded but idempotency cache completion fails,
            // the conversational turn is already safely recorded. Return the response
            // rather than failing and re-running.
          }
          return chatResponse;
        } catch (err) {
          if (err instanceof GeminiProviderError) {
            try {
              console.error('[chat-service] provider_error', {
                provider: 'gemini',
                model: err.model,
                code: err.code,
                ...(Number.isInteger(err.status) ? { status: err.status } : {}),
                errorType: err.name,
                requestId,
                ...(err.diagnostics?.googleCode !== undefined ? { googleCode: err.diagnostics.googleCode } : {}),
                ...(err.diagnostics?.validationMessage ? { validationMessage: err.diagnostics.validationMessage } : {}),
              });
            } catch { /* Diagnostics must never affect chat processing. */ }
          }
          if (
            err instanceof TenantConversationStoreError &&
            err.diagnostics?.stage === 'post_completion_verification'
          ) {
            try {
              console.error('[chat-service] conversation_persistence_verification_failure', {
                operation: 'complete_post_write_verification',
                validationBranch: err.diagnostics.branch,
                ...(err.diagnostics.httpStatus !== undefined ? { httpStatus: err.diagnostics.httpStatus } : {}),
                ...(err.diagnostics.databaseCode ? { databaseCode: err.diagnostics.databaseCode } : {}),
                requestId,
              });
            } catch { /* Diagnostics must never affect chat processing. */ }
          }
          // 16. On error:
          // Problem 1: If an external mutation succeeded, do NOT release the reservation!
          // Mark as 'recovery_required' to permanently block retries from duplicating mutations.
          if (!reservationSettled) {
            if (hasAttemptedMutation || hasSucceededMutation) {
              const recoveryReason = hasSucceededMutation
                ? 'An external mutation succeeded, but conversation persistence failed.'
                : 'An external mutation was attempted, but its outcome could not be confirmed safely.';
              try {
                await this.conversationStore.markTurnRecoveryRequired(
                  agencyId,
                  conversationId,
                  idempotencyKey,
                  fingerprint,
                  recoveryReason
                );
                await this.idempotencyManager.markRecoveryRequired(
                  agencyId,
                  conversationId,
                  idempotencyKey,
                  fingerprint,
                  recoveryReason
                );
              } catch {
                throw AppError.internal(
                  'The turn outcome could not be durably marked for recovery; automatic retries remain blocked by its reservation.'
                );
              }
            } else {
              try {
                await this.conversationStore.releaseTurn(
                  agencyId,
                  conversationId,
                  idempotencyKey,
                  fingerprint
                );
                await this.idempotencyManager.release(agencyId, conversationId, idempotencyKey);
              } catch {
                throw AppError.internal(
                  'The failed turn reservation could not be released safely.'
                );
              }
            }
          }

          if (err instanceof AppError) {
            throw err;
          }

          if (err instanceof AgencySettingsConfigurationError) {
            throw new AppError('SERVICE_UNAVAILABLE', 'Agency configuration is temporarily unavailable.', 503);
          }

          const message = err instanceof Error ? err.message : String(err);
          throw AppError.internal(`Failed to process chat request: ${message}`);
        }
      },
      {
        signal: options?.signal,
      }
    ); } finally { timing('chat_service_total', processStartedAt); }
  }
}
