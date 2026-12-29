/**
 * UqabAI Real Estate AI Assistant - AI Engine (Orchestration)
 *
 * The core orchestration loop. Receives a validated chat request, builds the
 * system prompt, runs multi-step tool-calling with the AI provider, and returns
 * a typed response.
 *
 * ORCHESTRATION FLOW:
 * 1. Build agency-specific system instructions.
 * 2. Send messages + tools to the AI provider.
 * 3. If the model requests tools:
 *    a. Validate each tool name and its arguments.
 *    b. Execute validated tools via the ToolExecutor.
 *    c. Add tool results back to context.
 *    d. Repeat up to MAX_TOOL_CALL_ROUNDS.
 * 4. Return typed response when the model produces a final text response.
 *
 * INVARIANTS:
 * - Maximum tool-call rounds are strictly enforced.
 * - Unknown or invalid tool calls are rejected without execution.
 * - Tool failures are returned to the model as informative error messages —
 *   never as false successes.
 * - No raw exceptions, DB credentials, or stack traces reach the caller.
 * - Unconfirmed bookings are never described as confirmed.
 */

import type { IAIProvider, AICompletionResult } from '../../types/providers';
import type { TenantContext } from '../../types/tenant';
import type { AgencySettings } from '../../types/database';
import type { PropertySummary, ViewingSlotSummary } from '../../types/api.ts';
import type { PropertyComparison } from '../../types/property-evidence.ts';
import type { StructuredChatResponse } from '../../types/chat-response.ts';
import { ConversationContext } from './conversation-context.ts';
import { buildSystemInstructions, agencyInstructionConfigFromSettings, type AgencyInstructionConfig } from './system-instructions.ts';
import { normalizeFinalizeResponseInput, toolRegistry, TOOL_NAMES, MUTATION_TOOLS, updateConversationPreferencesInputSchema, type ToolResult } from './tool-registry.ts';
import { ToolExecutor, type ToolExecutorServices } from './tool-executor.ts';
import { resolveFactualResponsePlan, safeFactualResponse, safeResponsePreservingBooking, type ResolvedFactualResponse } from './factual-response.ts';
import { responsePlanSchema } from '../../lib/validation/chat-response.ts';

// ============================================================================
// ENGINE CONFIGURATION
// ============================================================================

/**
 * Maximum number of tool-call rounds before the engine forces a final response.
 * Prevents runaway tool loops in case of model or service misbehavior.
 */
export const MAX_TOOL_CALL_ROUNDS = 5;
const REGISTERED_TOOL_NAMES = new Set<string>(Object.values(TOOL_NAMES));
const SAFE_PROVIDER_ERROR_CODES = new Set(['MISSING_API_KEY', 'AUTHENTICATION', 'RATE_LIMITED', 'UNAVAILABLE', 'TIMEOUT', 'ABORTED', 'REQUEST_FAILED', 'INVALID_RESPONSE']);
const SAFE_TOOL_RESULT_CODES = new Set(['INVALID_ARGUMENTS', 'NOT_FOUND', 'SERVICE_UNAVAILABLE', 'BOOKING_FAILED', 'LEAD_CAPTURE_FAILED', 'VALIDATION_ERROR', 'PREFERENCE_CONFLICT', 'DUPLICATE_CALL']);
const safeToolName = (name: string) => REGISTERED_TOOL_NAMES.has(name) ? name : 'unknown_tool';
const RESPONSE_PLAN_FIELDS = [
  'version', 'speechAct', 'clarification', 'acknowledgement', 'unavailableSubject', 'nextStep',
  'propertyIds', 'comparisonPropertyIds', 'inventoryFacets', 'viewingSlotIds', 'bookingStatus', 'agencyInformation',
] as const;
const RESPONSE_PLAN_FIELD_SET = new Set<string>(RESPONSE_PLAN_FIELDS);
const SAFE_ZOD_ISSUE_CODES = new Set([
  'invalid_type', 'unrecognized_keys', 'invalid_value', 'too_small', 'too_big', 'custom',
  'invalid_union', 'invalid_format', 'not_multiple_of', 'other',
]);
type SafeDiagnosticValue = string | number | boolean | null | undefined | SafeDiagnosticValue[] | { [key: string]: SafeDiagnosticValue };

function safeValueType(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'object') return 'object';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return typeof value;
  return 'other';
}

function safeFinalizeValidationDetails(input: unknown) {
  try {
    const receivedEntries = input !== null && typeof input === 'object' && !Array.isArray(input)
      ? Object.entries(input as Record<string, unknown>)
      : [];
    const receivedTopLevelFields = [...new Set(receivedEntries.map(([key]) => RESPONSE_PLAN_FIELD_SET.has(key) ? key : 'unknown_field'))].sort();
    const receivedFieldTypes = [...new Set(receivedEntries.map(([key, value]) => `${RESPONSE_PLAN_FIELD_SET.has(key) ? key : 'unknown_field'}:${safeValueType(value)}`))].sort().slice(0, 16);
    const parsed = responsePlanSchema.safeParse(input);
    const issues = parsed.success ? [] : parsed.error.issues.slice(0, 16).map((issue) => ({
      code: SAFE_ZOD_ISSUE_CODES.has(issue.code) ? issue.code : 'other',
      path: issue.path.map((segment) => typeof segment === 'number'
        ? 'index'
        : RESPONSE_PLAN_FIELD_SET.has(String(segment)) ? String(segment) : 'unknown_field').slice(0, 8),
    }));
    return {
      available: true,
      argumentType: safeValueType(input),
      expectedTopLevelFields: [...RESPONSE_PLAN_FIELDS],
      receivedTopLevelFields,
      receivedFieldTypes,
      validationSucceeded: parsed.success,
      issueCodes: [...new Set(issues.map((issue) => issue.code))],
      issuePaths: issues.map((issue) => `${issue.code}:${issue.path.join('.') || 'root'}`),
    };
  } catch {
    return { available: false, reason: 'diagnostic_inspection_failed' as const };
  }
}

const PREFERENCE_DIAGNOSTIC_FIELDS = ['set', 'clear', 'evidenceQuote', 'listingType', 'propertyTypes', 'city', 'community', 'budget', 'minBedrooms', 'maxBedrooms', 'minBathrooms', 'amenities', 'minPrice', 'maxPrice', 'currency'] as const;
const PREFERENCE_DIAGNOSTIC_FIELD_SET = new Set<string>(PREFERENCE_DIAGNOSTIC_FIELDS);
function safePreferenceValidationDetails(input: unknown) {
  try {
    const object = input !== null && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {};
    const receivedFieldTypes: string[] = [];
    for (const field of ['set', 'clear', 'evidenceQuote'] as const) {
      const value = object[field];
      if (Object.hasOwn(object, field)) receivedFieldTypes.push(`${field}:${safeValueType(value)}`);
    }
    const set = object.set;
    if (set !== null && typeof set === 'object' && !Array.isArray(set)) {
      for (const [field, value] of Object.entries(set as Record<string, unknown>)) {
        if (PREFERENCE_DIAGNOSTIC_FIELD_SET.has(field) && field !== 'set' && field !== 'clear' && field !== 'evidenceQuote') receivedFieldTypes.push(`set.${field}:${safeValueType(value)}`);
      }
    }
    const parsed = updateConversationPreferencesInputSchema.safeParse(input);
    const issues = parsed.success ? [] : parsed.error.issues.slice(0, 16).map((issue) => ({
      code: SAFE_ZOD_ISSUE_CODES.has(issue.code) ? issue.code : 'other',
      path: issue.path.map((part) => typeof part === 'number' ? 'index' : PREFERENCE_DIAGNOSTIC_FIELD_SET.has(String(part)) ? String(part) : 'unknown_field').slice(0, 6),
    }));
    return { receivedFieldTypes: receivedFieldTypes.sort(), issueCodes: [...new Set(issues.map((issue) => issue.code))], issuePaths: issues.map((issue) => `${issue.code}:${issue.path.join('.') || 'root'}`) };
  } catch {
    return { available: false as const, reason: 'diagnostic_inspection_failed' as const };
  }
}

// Preference updates mutate only the in-memory conversation state until the
// atomic turn append, but still need duplicate-call protection within a batch.
const CONVERSATION_STATE_TOOLS = new Set<string>([
  TOOL_NAMES.UPDATE_CONVERSATION_PREFERENCES,
]);

export { MUTATION_TOOLS };

/**
 * Creates a deterministic fingerprint for a tool call to detect duplicate
 * mutation invocations with identical arguments within a single response batch.
 */
function getToolCallFingerprint(toolName: string, args: unknown): string {
  function sortKeys(val: unknown): unknown {
    if (val === null || typeof val !== 'object') return val;
    if (Array.isArray(val)) return val.map(sortKeys);
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(val as Record<string, unknown>).sort()) {
      sorted[key] = sortKeys((val as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return `${toolName}:${JSON.stringify(sortKeys(args))}`;
}

// ============================================================================
// ENGINE REQUEST / RESPONSE TYPES
// ============================================================================

export interface EngineRequest {
  /** Existing server request correlation identifier. */
  requestId?: string;
  /**
   * Expected conversation ID authoritatively resolved on the trusted server side.
   * Validated against the conversationContext before executing any turn logic.
   */
  conversationId: string;
  /** The new user message to process */
  userMessage: string;
  /** Agency settings loaded from the agency database (used to build system prompt) */
  agencySettings: AgencySettings;
  /** Pre-populated conversation context (history + ownership) */
  conversationContext: ConversationContext;
  /** Server-authoritative session identifier used for lead linkage. */
  sessionId?: string;
  /** Server-validated UUIDv4 key for retry-safe mutations in this chat turn. */
  idempotencyKey?: string;
  /** Untrusted client choice, verified against server-persisted availability before booking. */
  selectedViewingSlotId?: string;
  /** Called immediately before an external mutation begins execution. */
  onMutationStarted?: (toolName: string) => void;
  /** Called immediately after an external mutation reports success. */
  onMutationSucceeded?: () => void;
  /** Override max tool-call rounds (defaults to MAX_TOOL_CALL_ROUNDS) */
  maxToolCallRounds?: number;
  /** Optional cancellation signal for cooperative execution abortion */
  signal?: AbortSignal;
}

export interface ToolCallActivity {
  toolName: string;
  toolCallId: string;
  /** True if the tool result indicates success */
  succeeded: boolean;
  /** Brief description of the outcome (no internal details) */
  summary: string;
}

export interface EngineResponse {
  /** The final assistant message text */
  message: string;
  /** Validated, deterministic, versioned visitor-facing response blocks. */
  structuredResponse: StructuredChatResponse;
  /** Allowlisted property summaries from successful agency catalog searches only. */
  suggestedProperties?: PropertySummary[];
  suggestedViewingSlots?: ViewingSlotSummary[];
  appointmentConfirmed?: boolean;
  appointmentConfirmationSource?: 'appointment_service';
  propertyComparison?: PropertyComparison;
  /** Number of tool-call rounds executed */
  toolCallRounds: number;
  /** Summary of each tool call made during this request */
  toolActivity: ToolCallActivity[];
  /** Whether the maximum tool-call limit was reached */
  maxRoundsReached: boolean;
  /** Token usage if reported by the provider */
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
}

function optionalCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

function summariesFromStructuredResponse(response: StructuredChatResponse): PropertySummary[] | undefined {
  const block = response.blocks.find((candidate) => candidate.type === 'property_cards');
  if (!block || block.type !== 'property_cards') return undefined;
  return block.properties.flatMap((property) => {
    if (property.status !== 'available' || property.price === null || property.currency === null || property.city === null || property.listingUrl === null) return [];
    return [{
      id: property.id, isDemoSample: property.isDemoSample, title: property.title,
      price: property.price, currency: property.currency, bedrooms: optionalCount(property.bedrooms),
      bathrooms: optionalCount(property.bathrooms), city: property.city, community: property.community,
      propertyType: property.propertyType, listingType: property.listingType,
      ...(property.listingType === 'rent' ? { rentalFrequency: property.rentalFrequency } : {}),
      primaryImageUrl: null, listingUrl: property.listingUrl,
    }];
  });
}

// ============================================================================
// ENGINE CLASS
// ============================================================================

export class AIEngine {
  private readonly provider: IAIProvider;
  private readonly executor: ToolExecutor;

  constructor(provider: IAIProvider, services: ToolExecutorServices) {
    this.provider = provider;
    this.executor = new ToolExecutor(services);
  }

  /**
   * Processes a single user turn through the full orchestration loop.
   */
  async processRequest(
    request: EngineRequest,
    context: TenantContext
  ): Promise<EngineResponse> {
    const {
      conversationId,
      userMessage,
      agencySettings,
      conversationContext,
      sessionId,
      selectedViewingSlotId,
      maxToolCallRounds = MAX_TOOL_CALL_ROUNDS,
      signal,
    } = request;
    const diagnosticRequestId = request.requestId ?? 'unavailable';
    let fallbackReason: string | undefined;
    const diagnose = (event: string, fields: Record<string, SafeDiagnosticValue> = {}) => {
      console.warn(JSON.stringify({ event: 'ai_engine_diagnostic', requestId: diagnosticRequestId, detail: event, ...fields }));
    };
    const selectFallback = (reason: string) => {
      fallbackReason = reason;
      diagnose('fallback_selected', { reason });
      return safeResponsePreservingBooking(conversationContext);
    };

    // Early cancellation check
    if (signal?.aborted) {
      throw new Error('Chat turn execution aborted prior to starting AI request.');
    }

    // Validate context ownership against trusted server-side identifiers
    conversationContext.assertOwnership(context.agency.id, conversationId);

    // Build system instructions from agency configuration
    const instructionConfig: AgencyInstructionConfig = agencyInstructionConfigFromSettings(
      agencySettings
    );
    const systemPrompt = buildSystemInstructions(instructionConfig) +
      (request.selectedViewingSlotId
        ? `\n\nThe visitor explicitly selected verified viewing slot ID ${request.selectedViewingSlotId}. Book only this selected slot if the booking tool is called.`
        : '');

    // Add the new user message to context (initiates active turn)
    conversationContext.addUserMessage(userMessage);

    // A request to arrange a viewing is a lead handoff, not an availability
    // lookup. Keep the slot tool out of this turn's tool list so a failed
    // appointment service cannot derail the viewing-request conversation.
    const priorMessages = conversationContext.getMessages();
    const latestAssistant = [...priorMessages].reverse().find((message) => message.role === 'assistant');
    const latestAssistantText = latestAssistant?.content.toLowerCase() ?? '';
    const hasPriorViewingIntent = priorMessages.some((message) => message.role === 'user' && /\b(?:arrange|request|schedule|organize|book)\b.{0,40}\b(?:viewing|visit)\b|\b(?:viewing|visit)\b.{0,40}\b(?:arrange|request|schedule|organize|book)\b/i.test(message.content));
    const continuingViewingChoice = /which (?:of the )?(?:listed )?propert(?:y|ies)/i.test(latestAssistantText) &&
      hasPriorViewingIntent;
    const viewingRequestIntent = /\b(?:arrange|request|schedule|organize|book)\b.{0,40}\b(?:viewing|visit)\b|\b(?:viewing|visit)\b.{0,40}\b(?:arrange|request|schedule|organize|book)\b/i.test(userMessage);
    const viewingRequestTurn = viewingRequestIntent || continuingViewingChoice;
    const availableTools = toolRegistry.getToolDefinitions().filter((tool) =>
      !viewingRequestTurn || tool.name !== TOOL_NAMES.FIND_VIEWING_SLOTS,
    );
    diagnose('provider_tool_policy', {
      priorViewingIntentPresent: hasPriorViewingIntent,
      propertyClarificationPresent: /which (?:of the )?(?:listed )?propert(?:y|ies)/i.test(latestAssistantText),
      viewingRequestTurn,
      viewingSlotsExcluded: !availableTools.some((tool) => tool.name === TOOL_NAMES.FIND_VIEWING_SLOTS),
    });

    const toolActivity: ToolCallActivity[] = [];
    let resolvedResponse: ResolvedFactualResponse | null = null;
    let toolCallRounds = 0;
    let maxRoundsReached = false;
    let lastUsage: EngineResponse['usage'] | undefined;
    const precedingServiceToolNamesByRound: string[][] = [];
    let failedServiceToolCallsBeforeFinalize = 0;

    // -----------------------------------------------------------------------
    // ORCHESTRATION LOOP
    // -----------------------------------------------------------------------
    while (true) {
      // Check cancellation between rounds
      if (signal?.aborted) {
        throw new Error('Chat turn execution aborted between tool-call rounds.');
      }

      if (toolCallRounds >= maxToolCallRounds && toolCallRounds > 0) {
        maxRoundsReached = true;
        diagnose('maximum_tool_call_rounds_reached', { toolCallRounds, maxToolCallRounds });
        resolvedResponse = selectFallback('maximum_tool_call_rounds_reached');
        break;
      }

      const messages = [...conversationContext.getMessages()];

      // Call the AI provider
      let result: AICompletionResult;
      try {
        result = await this.provider.generateCompletion(messages, {
          systemPrompt,
          tools: availableTools,
          signal,
        });
      } catch (providerErr) {
        if (signal?.aborted) {
          throw providerErr;
        }
        const rawCode = providerErr && typeof providerErr === 'object' && 'code' in providerErr ? (providerErr as { code?: unknown }).code : undefined;
        const safeCode = typeof rawCode === 'string' && SAFE_PROVIDER_ERROR_CODES.has(rawCode) ? rawCode : 'PROVIDER_EXCEPTION';
        const rawStatus = providerErr && typeof providerErr === 'object' && 'status' in providerErr ? (providerErr as { status?: unknown }).status : undefined;
        const status = typeof rawStatus === 'number' && Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599 ? rawStatus : null;
        const rawModel = providerErr && typeof providerErr === 'object' && 'model' in providerErr ? (providerErr as { model?: unknown }).model : undefined;
        const model = typeof rawModel === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(rawModel) ? rawModel : 'unknown';
        const providerDiagnostics = providerErr && typeof providerErr === 'object' && 'diagnostics' in providerErr ? (providerErr as { diagnostics?: Record<string, unknown> }).diagnostics : undefined;
        const safeGoogleCode = typeof providerDiagnostics?.googleCode === 'number' && Number.isInteger(providerDiagnostics.googleCode) ? providerDiagnostics.googleCode : null;
        const allowedGoogleStatuses = ['INVALID_ARGUMENT', 'FAILED_PRECONDITION', 'PERMISSION_DENIED', 'RESOURCE_EXHAUSTED', 'UNAUTHENTICATED', 'INTERNAL', 'UNAVAILABLE', 'UNKNOWN'];
        const googleStatus = typeof providerDiagnostics?.googleStatus === 'string' && allowedGoogleStatuses.includes(providerDiagnostics.googleStatus) ? providerDiagnostics.googleStatus : 'UNKNOWN';
        const errorCategories = ['invalid_argument', 'permission_denied', 'resource_exhausted', 'serialization', 'service_unavailable', 'rate_limited', 'authentication', 'unknown'];
        const errorCategory = typeof providerDiagnostics?.errorCategory === 'string' && errorCategories.includes(providerDiagnostics.errorCategory) ? providerDiagnostics.errorCategory : 'unknown';
        const structuredErrorPresent = typeof providerDiagnostics?.structuredErrorPresent === 'boolean' ? providerDiagnostics.structuredErrorPresent : false;
        const validationMessage = typeof providerDiagnostics?.validationMessage === 'string' && providerDiagnostics.validationMessage.length > 0 && providerDiagnostics.validationMessage.length <= 240
          ? providerDiagnostics.validationMessage.replace(/[\r\n\t\u0000-\u001f\u007f]/g, ' ').replace(/\s{2,}/g, ' ').trim()
          : undefined;
        const safeCount = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 1000 ? value : null;
        diagnose('provider_exception', {
          safeCode, status, model, googleCode: safeGoogleCode, googleStatus, errorCategory, structuredErrorPresent,
          conversationMessageCount: safeCount(providerDiagnostics?.conversationMessageCount),
          functionCallCount: safeCount(providerDiagnostics?.functionCallCount),
          functionResultCount: safeCount(providerDiagnostics?.functionResultCount),
          ...(validationMessage ? { validationMessage } : {}),
        });
        resolvedResponse = selectFallback('provider_exception');
        break;
      }

      if (signal?.aborted) {
        throw new Error('Chat turn execution aborted after AI provider completion.');
      }

      // Accumulate usage (sum across rounds)
      if (result.usage) {
        if (!lastUsage) {
          lastUsage = { ...result.usage };
        } else {
          lastUsage.promptTokens += result.usage.promptTokens;
          lastUsage.completionTokens += result.usage.completionTokens;
          lastUsage.totalTokens += result.usage.totalTokens;
        }
      }

      // Final text response — no tool calls requested
      if (result.finishReason === 'stop' || result.finishReason === 'length') {
        // Ordinary provider text is never a visitor-facing response.
        diagnose('provider_text_response_discarded', { finishReason: result.finishReason, textPresent: Boolean(result.message.content?.trim()) });
        resolvedResponse = selectFallback(result.finishReason === 'stop' ? 'stop_response' : 'length_response');
        break;
      }

      // Tool calls requested
      if (result.finishReason === 'tool_calls') {
        let toolCalls = result.message.toolCalls ?? [];

        if (toolCalls.length === 0) {
          diagnose('empty_tool_call_batch');
          resolvedResponse = selectFallback('empty_tool_call_batch');
          break;
        }

        const currentServiceToolNames = toolCalls.filter((call) => call.name !== TOOL_NAMES.FINALIZE_RESPONSE).map((call) => safeToolName(call.name));
        if (currentServiceToolNames.length > 0) precedingServiceToolNamesByRound.push(currentServiceToolNames);

        // The final response tool is a server boundary, not an executor action.
        const finalizeCalls = toolCalls.filter((call) => call.name === TOOL_NAMES.FINALIZE_RESPONSE);
        if (finalizeCalls.length > 0) {
          diagnose('finalize_response_requested', {
            toolCount: toolCalls.length,
            finalizeCount: finalizeCalls.length,
            toolNames: toolCalls.map((call) => safeToolName(call.name)),
          });
          const terminalFinalize = finalizeCalls.length === 1 && toolCalls[toolCalls.length - 1] === finalizeCalls[0];
          if (finalizeCalls.length !== 1 || !terminalFinalize || (result.message.content ?? '').trim() !== '') {
            conversationContext.addAssistantMessage('', toolCalls);
            toolCallRounds++;
            for (const call of toolCalls) conversationContext.addToolResult(call.id, call.name, {
              success: false, error: 'A response plan must be the only structured call and cannot include text.', code: 'INVALID_ARGUMENTS',
            });
            resolvedResponse = selectFallback('invalid_finalize_response_batch');
          } else if (toolCalls.length === 1) {
            conversationContext.addAssistantMessage('', toolCalls);
            toolCallRounds++;
            const call = finalizeCalls[0];
            let normalizedArguments: Record<string, unknown> | undefined;
            let validation: ReturnType<typeof toolRegistry.validateToolInput> | undefined;
            let normalizationFailed = false;
            try {
              normalizedArguments = normalizeFinalizeResponseInput(call.arguments);
              validation = toolRegistry.validateToolInput(call.name, normalizedArguments);
            } catch {
              normalizationFailed = true;
            }
            diagnose('finalize_response_validation', { inputValid: validation?.success === true });
            if (validation?.success !== true) {
              diagnose('finalize_response_input_rejected', {
                rawInput: safeFinalizeValidationDetails(call.arguments),
                normalizedInput: normalizationFailed || normalizedArguments === undefined
                  ? { available: false, reason: 'normalization_failed' }
                  : safeFinalizeValidationDetails(normalizedArguments),
                precedingServiceToolNamesByRound,
                failedServiceToolCallsBeforeFinalize,
              });
            }
            const resolved = validation?.success === true
              ? resolveFactualResponsePlan({
                  rawPlan: validation.data,
                  context: conversationContext,
                  agencyId: context.agency.id,
                  agencySettings,
                  availabilityEnabled: this.executor.isAvailabilityEnabled,
                  onReject: (diagnostic) => diagnose('response_plan_rejected', diagnostic),
                })
              : null;
            if (resolved) {
              diagnose('response_plan_validation', { succeeded: true, speechAct: typeof normalizedArguments?.speechAct === 'string' ? normalizedArguments.speechAct : null });
              resolvedResponse = resolved;
              conversationContext.addToolResult(call.id, call.name, {
                success: true, source: 'structured_response', data: resolved.structuredResponse,
              });
            } else {
              diagnose('response_plan_validation', { succeeded: false });
              conversationContext.addToolResult(call.id, call.name, {
                success: false, error: 'The structured response plan was invalid or referenced unavailable evidence.', code: 'VALIDATION_ERROR',
              });
              resolvedResponse = selectFallback(validation?.success === true ? 'response_plan_rejected' : 'invalid_finalize_response_input');
            }
          } else {
            const serviceCalls = toolCalls.slice(0, -1);
            const allServiceCallsValid = serviceCalls.every((call) => toolRegistry.validateToolInput(call.name, call.arguments).success);
            if (!allServiceCallsValid) {
              conversationContext.addAssistantMessage('', toolCalls);
              toolCallRounds++;
              for (const call of toolCalls) conversationContext.addToolResult(call.id, call.name, {
                success: false, error: 'The service-tool batch was invalid and was not executed.', code: 'INVALID_ARGUMENTS',
              });
              resolvedResponse = selectFallback('invalid_finalize_response_batch');
            } else {
              // Execute only the validated service calls in this turn. Gemini
              // receives their results and can issue finalize_response alone.
              toolCalls = serviceCalls;
            }
          }
          if (resolvedResponse) break;
        }

        // Never persist provider prose accompanying ordinary tool calls.
        conversationContext.addAssistantMessage('', toolCalls);
        toolCallRounds++;

        // Batch-level mutation tracking to guard against identical duplicate writes
        // within a single model response round. Read-only queries execute normally.
        const executedBatchMutations = new Map<string, ToolResult>();

        // Process each tool call in the batch
        for (const toolCall of toolCalls) {
          if (signal?.aborted) {
            throw new Error('Chat turn execution aborted prior to tool execution.');
          }

          const { id: toolCallId, name: toolName, arguments: rawArgs } = toolCall;

          // 1. Validate tool name and arguments
          const validation = toolRegistry.validateToolInput(toolName, rawArgs);

          let toolResult: ToolResult;
          if (!validation.success) {
            diagnose('tool_input_validation', {
              toolName: safeToolName(toolName), inputValid: false,
              ...(toolName === TOOL_NAMES.UPDATE_CONVERSATION_PREFERENCES ? { validationSummary: safePreferenceValidationDetails(rawArgs) } : {}),
            });
            toolResult = {
              success: false,
              error: validation.error,
              code: 'INVALID_ARGUMENTS',
            };
          } else if (MUTATION_TOOLS.has(toolName) || CONVERSATION_STATE_TOOLS.has(toolName)) {
            diagnose('tool_input_validation', { toolName: safeToolName(toolName), inputValid: true });
            // Deduplicate external mutations and conversation-state updates.
            const fingerprint = getToolCallFingerprint(toolName, validation.data);
            const priorResult = executedBatchMutations.get(fingerprint);

            if (priorResult) {
              toolResult = {
                success: false,
                error:
                  `Duplicate ${toolName} call detected within the same batch with identical arguments. ` +
                  'The operation was already executed once and was not repeated.',
                code: 'DUPLICATE_CALL',
              };
            } else {
              toolResult = await this.executor.execute(toolName, validation.data, context, signal, {
                sessionId: sessionId ?? conversationId,
                conversationId,
                conversationContext,
                currentUserMessage: userMessage,
                selectedViewingSlotId,
                idempotencyKey: request.idempotencyKey,
                ...(MUTATION_TOOLS.has(toolName) ? { onMutationStarted: request.onMutationStarted } : {}),
              });
              executedBatchMutations.set(fingerprint, toolResult);
              if (toolResult.success && MUTATION_TOOLS.has(toolName)) request.onMutationSucceeded?.();
            }
          } else {
            diagnose('tool_input_validation', { toolName: safeToolName(toolName), inputValid: true });
            // Read-only tools (search and property reads) execute normally
            toolResult = await this.executor.execute(toolName, validation.data, context, signal, {
              sessionId: sessionId ?? conversationId,
              conversationId,
              conversationContext,
              currentUserMessage: userMessage,
              selectedViewingSlotId,
              idempotencyKey: request.idempotencyKey,
            });
          }

          const safeToolCode = toolResult.success ? null : SAFE_TOOL_RESULT_CODES.has(toolResult.code) ? toolResult.code : 'TOOL_FAILED';
          diagnose('tool_execution_result', { toolName: safeToolName(toolName), succeeded: toolResult.success, safeCode: safeToolCode });
          if (!toolResult.success) failedServiceToolCallsBeforeFinalize++;

          // 3. Record activity
          toolActivity.push({
            toolName,
            toolCallId,
            succeeded: toolResult.success,
            summary: toolResult.success
              ? `Tool '${toolName}' completed successfully.`
              : `Tool '${toolName}' failed: ${toolResult.error}`,
          });

          // 4. Add the tool result to context
          conversationContext.addToolResult(
            toolCallId,
            toolName,
            toolResult
          );
        }

        // Continue the loop to get the model's next response
        continue;
      }

      // Provider error or unexpected finish reason
      if (result.finishReason === 'error') {
        diagnose('provider_finish_reason', { finishReason: 'error' });
        resolvedResponse = selectFallback('provider_error_finish_reason');
        break;
      }

      // Unexpected finish reason — break safely with non-empty content
      const rawFinishReason: unknown = (result as { finishReason: unknown }).finishReason;
      const safeFinishReason = typeof rawFinishReason === 'string' && /^[a-z_]{1,24}$/.test(rawFinishReason)
        ? rawFinishReason
        : 'unknown';
      diagnose('provider_unexpected_finish_reason', { finishReason: safeFinishReason });
      resolvedResponse = selectFallback('unexpected_finish_reason');
      break;
    }

    const finalResponse = resolvedResponse ?? safeFactualResponse();
    if (!fallbackReason && !resolvedResponse) diagnose('fallback_selected', { reason: 'safe_factual_response_default' });
    conversationContext.addAssistantMessage(finalResponse.message, undefined, {
      structuredResponse: finalResponse.structuredResponse,
    });

    // Defer history trimming until the complete turn has safely finished
    conversationContext.trimHistory();
    const propertyBlock = finalResponse.structuredResponse.blocks.find((block) => block.type === 'property_cards');
    const comparisonBlock = finalResponse.structuredResponse.blocks.find((block) => block.type === 'property_comparison');
    const slotsBlock = finalResponse.structuredResponse.blocks.find((block) => block.type === 'viewing_slots');
    const bookingBlock = finalResponse.structuredResponse.blocks.find((block) => block.type === 'booking_status');
    return {
      message: finalResponse.message,
      structuredResponse: finalResponse.structuredResponse,
      ...(propertyBlock?.type === 'property_cards' ? { suggestedProperties: summariesFromStructuredResponse(finalResponse.structuredResponse) } : {}),
      ...(comparisonBlock?.type === 'property_comparison' ? { propertyComparison: comparisonBlock.comparison } : {}),
      ...(slotsBlock?.type === 'viewing_slots' ? { suggestedViewingSlots: slotsBlock.slots } : {}),
      ...(bookingBlock?.type === 'booking_status' && bookingBlock.status === 'confirmed' ? { appointmentConfirmed: true, appointmentConfirmationSource: 'appointment_service' as const } : {}),
      toolCallRounds,
      toolActivity,
      maxRoundsReached,
      usage: lastUsage,
    };
  }
}

// ============================================================================
// FACTORY HELPER
// ============================================================================

/**
 * Creates a new AIEngine with injected dependencies.
 * This is the standard entry point for production and test code.
 */
export function createAIEngine(
  provider: IAIProvider,
  services: ToolExecutorServices
): AIEngine {
  return new AIEngine(provider, services);
}
