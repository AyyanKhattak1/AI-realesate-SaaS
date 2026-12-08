/**
 * UqabAI Real Estate AI Assistant - Chat Module
 *
 * Exports the AI engine, system instruction builder, conversation context manager,
 * tool registry, and tool executor. All are decoupled from Next.js HTTP handlers.
 */

export type { IChatService } from '../../types/services';

// System instructions
export {
  buildSystemInstructions,
  agencyInstructionConfigFromSettings,
  MAX_CUSTOM_INSTRUCTIONS_LENGTH,
} from './system-instructions.ts';
export type { AgencyInstructionConfig } from './system-instructions.ts';

// Conversation context
export {
  ConversationContext,
  isSensitiveField,
  normalizeSensitiveKey,
  stripSensitiveFields,
} from './conversation-context.ts';
export type { ConversationContextConfig } from './conversation-context.ts';

// Tool registry
export {
  toolRegistry,
  ToolRegistry,
  TOOL_NAMES,
  MUTATION_TOOLS,
} from './tool-registry.ts';
export type {
  ToolName,
  ToolResult,
  ToolSuccessResult,
  ToolErrorResult,
  ToolUnavailableResult,
  SearchPropertiesInput,
  GetPropertyDetailsInput,
  ComparePropertiesInput,
  QualifyLeadInput,
  UpdateConversationPreferencesInput,
  FindViewingSlotsInput,
  BookViewingInput,
  RescheduleViewingInput,
  CancelViewingInput,
} from './tool-registry.ts';

// Conversation preferences
export {
  updateConversationPreferencesInputSchema,
  conversationPreferencesSnapshotSchema,
  conversationBudgetPreferenceSchema,
  conversationPreferenceFieldKeySchema,
  createEmptyConversationPreferencesSnapshot,
  cloneConversationPreferencesSnapshot,
  verifyPreferenceEvidenceQuote,
  applyConversationPreferenceUpdate,
  validateConversationPreferencesSnapshot,
  reconstructLatestConversationPreferences,
  mergePreferencesWithSearchFilters,
} from './conversation-preferences.ts';
export type {
  ConversationBudgetPreference,
  ConversationPreferenceConflict,
  ConversationPreferenceFieldKey,
  ConversationPreferenceFieldState,
  ConversationPreferenceProvenance,
  ConversationPreferencesFields,
  ConversationPreferencesSnapshot,
} from '../../types/preferences.ts';

// Tool executor
export { ToolExecutor, sanitizeServiceError } from './tool-executor.ts';
export type { ToolExecutorServices } from './tool-executor.ts';

// AI engine
export { AIEngine, createAIEngine, MAX_TOOL_CALL_ROUNDS } from './ai-engine.ts';
export type { EngineRequest, EngineResponse, ToolCallActivity } from './ai-engine.ts';

// Conversation store
export {
  InMemoryConversationStore,
  validateTurnMessages,
} from './conversation-store.ts';

// Turn mutex
export {
  TurnMutex,
  DEFAULT_TURN_TIMEOUT_MS,
} from './turn-mutex.ts';

// Idempotency manager
export {
  InMemoryIdempotencyManager,
  isValidIdempotencyKey,
  computeRequestFingerprint,
  COMPLETED_CACHE_TTL_MS,
  IN_FLIGHT_TIMEOUT_MS,
} from './idempotency.ts';

// Chat service
export {
  ChatService,
  createDefaultAgencySettings,
} from './chat-service.ts';
export type { ChatServiceDependencies } from './chat-service.ts';
