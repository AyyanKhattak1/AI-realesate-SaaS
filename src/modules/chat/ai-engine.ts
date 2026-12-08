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
import { toolRegistry, TOOL_NAMES, MUTATION_TOOLS, type ToolResult } from './tool-registry.ts';
import { ToolExecutor, type ToolExecutorServices } from './tool-executor.ts';
import { resolveFactualResponsePlan, safeFactualResponse, safeResponsePreservingBooking, type ResolvedFactualResponse } from './factual-response.ts';

// ============================================================================
// ENGINE CONFIGURATION
// ============================================================================

/**
 * Maximum number of tool-call rounds before the engine forces a final response.
 * Prevents runaway tool loops in case of model or service misbehavior.
 */
export const MAX_TOOL_CALL_ROUNDS = 5;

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

    const toolActivity: ToolCallActivity[] = [];
    let resolvedResponse: ResolvedFactualResponse | null = null;
    let toolCallRounds = 0;
    let maxRoundsReached = false;
    let lastUsage: EngineResponse['usage'] | undefined;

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
        resolvedResponse = safeResponsePreservingBooking(conversationContext);
        break;
      }

      const messages = [...conversationContext.getMessages()];

      // Call the AI provider
      let result: AICompletionResult;
      try {
        result = await this.provider.generateCompletion(messages, {
          systemPrompt,
          tools: toolRegistry.getToolDefinitions(),
          signal,
        });
      } catch (providerErr) {
        if (signal?.aborted) {
          throw providerErr;
        }
        resolvedResponse = safeResponsePreservingBooking(conversationContext);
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
        resolvedResponse = safeResponsePreservingBooking(conversationContext);
        break;
      }

      // Tool calls requested
      if (result.finishReason === 'tool_calls') {
        const toolCalls = result.message.toolCalls ?? [];

        if (toolCalls.length === 0) {
          resolvedResponse = safeResponsePreservingBooking(conversationContext);
          break;
        }

        // The final response tool is a server boundary, not an executor action.
        const finalizeCalls = toolCalls.filter((call) => call.name === TOOL_NAMES.FINALIZE_RESPONSE);
        if (finalizeCalls.length > 0) {
          conversationContext.addAssistantMessage('', toolCalls);
          toolCallRounds++;
          if (finalizeCalls.length !== 1 || toolCalls.length !== 1 || (result.message.content ?? '').trim() !== '') {
            for (const call of toolCalls) conversationContext.addToolResult(call.id, call.name, {
              success: false, error: 'A response plan must be the only structured call and cannot include text.', code: 'INVALID_ARGUMENTS',
            });
            resolvedResponse = safeResponsePreservingBooking(conversationContext);
          } else {
            const call = finalizeCalls[0];
            const validation = toolRegistry.validateToolInput(call.name, call.arguments);
            const resolved = validation.success
              ? resolveFactualResponsePlan({
                  rawPlan: validation.data,
                  context: conversationContext,
                  agencyId: context.agency.id,
                  agencySettings,
                  availabilityEnabled: this.executor.isAvailabilityEnabled,
                })
              : null;
            if (resolved) {
              resolvedResponse = resolved;
              conversationContext.addToolResult(call.id, call.name, {
                success: true, source: 'structured_response', data: resolved.structuredResponse,
              });
            } else {
              conversationContext.addToolResult(call.id, call.name, {
                success: false, error: 'The structured response plan was invalid or referenced unavailable evidence.', code: 'VALIDATION_ERROR',
              });
              resolvedResponse = safeResponsePreservingBooking(conversationContext);
            }
          }
          break;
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
            toolResult = {
              success: false,
              error: validation.error,
              code: 'INVALID_ARGUMENTS',
            };
          } else if (MUTATION_TOOLS.has(toolName) || CONVERSATION_STATE_TOOLS.has(toolName)) {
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
        resolvedResponse = safeResponsePreservingBooking(conversationContext);
        break;
      }

      // Unexpected finish reason — break safely with non-empty content
      resolvedResponse = safeResponsePreservingBooking(conversationContext);
      break;
    }

    const finalResponse = resolvedResponse ?? safeFactualResponse();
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
