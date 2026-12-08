/**
 * UqabAI Real Estate AI Assistant - In-Memory Conversation Store
 *
 * Implements IConversationStore for development and testing.
 * Provides server-authoritative history persistence, strict turn validation,
 * and tenant/conversation isolation.
 *
 * SECURITY INVARIANTS:
 * 1. UNCONDITIONAL PRODUCTION GUARD: Must NEVER be instantiated in production (NODE_ENV === 'production').
 * 2. SAFE COPIES: Returns deep-cloned message arrays so callers cannot mutate internal state.
 * 3. ATOMIC TURNS: Validates the entire turn structure before mutating history.
 *    Any validation failure leaves stored history completely untouched (no partial appends).
 * 4. STRICT TURN ORDERING:
 *    - User message
 *    - Assistant tool-call message(s), when applicable
 *    - Corresponding tool result messages in exact matching order
 *    - Final assistant response
 */

import type { AIMessage } from '../../types/providers';
import type {
  ConversationTurnReservation,
  IConversationStore,
  PersistedTurnRecord,
  TurnMetadata,
} from '../../types/chat';

/**
 * Deep-clones an array of AIMessages to ensure internal store immutability.
 */
function cloneMessages(messages: readonly AIMessage[]): AIMessage[] {
  return messages.map((m) => ({
    role: m.role,
    content: m.content,
    metadata: m.metadata ? JSON.parse(JSON.stringify(m.metadata)) as Record<string, unknown> : undefined,
    toolCallId: m.toolCallId,
    name: m.name,
    toolCalls: m.toolCalls
      ? m.toolCalls.map((tc) => ({
          id: tc.id,
          name: tc.name,
          arguments: tc.arguments ? JSON.parse(JSON.stringify(tc.arguments)) : {},
        }))
      : undefined,
  }));
}

/**
 * Validates that a sequence of messages forms a valid, complete conversational turn.
 *
 * A valid turn must satisfy:
 * 1. Exactly 1 starting User message (`role === 'user'`) with non-empty content.
 * 2. Zero or more Tool Execution Rounds:
 *    - An Assistant message with 1+ tool calls (`toolCalls` non-empty).
 *    - Followed immediately by tool result messages (`role === 'tool'`), one for each tool call,
 *      matching `toolCallId` in the exact corresponding order.
 * 3. Exactly 1 ending Assistant message (`role === 'assistant'`) with non-empty content
 *    and no unfulfilled tool calls.
 * 4. No extraneous, orphaned, or misordered messages.
 */
export function validateTurnMessages(messages: readonly AIMessage[]): void {
  if (!Array.isArray(messages) || messages.length < 2) {
    throw new Error(
      'Turn validation failed: a complete turn must contain at least 2 messages (user message and assistant response).'
    );
  }

  // 1. First message must be 'user'
  const first = messages[0];
  if (first.role !== 'user' || !first.content || typeof first.content !== 'string' || first.content.trim() === '') {
    throw new Error(
      "Turn validation failed: turn must begin with a user message having non-empty content."
    );
  }
  if (first.toolCalls && first.toolCalls.length > 0) {
    throw new Error("Turn validation failed: user message cannot contain toolCalls.");
  }
  if (first.toolCallId) {
    throw new Error("Turn validation failed: user message cannot contain toolCallId.");
  }

  // 2. Walk remaining messages
  let idx = 1;
  const len = messages.length;

  while (idx < len) {
    const current = messages[idx];

    // If it's a tool message without preceding assistant toolCalls, fail
    if (current.role === 'tool') {
      throw new Error(
        `Turn validation failed at message ${idx}: orphaned tool result '${current.name ?? ''}' without preceding assistant tool-call message.`
      );
    }

    if (current.role === 'user') {
      throw new Error(
        `Turn validation failed at message ${idx}: multiple user messages within a single conversational turn are forbidden.`
      );
    }

    if (current.role !== 'assistant') {
      throw new Error(
        `Turn validation failed at message ${idx}: unexpected message role '${current.role}'.`
      );
    }

    // Current is an assistant message
    const hasToolCalls = Array.isArray(current.toolCalls) && current.toolCalls.length > 0;

    if (hasToolCalls) {
      // Must be followed immediately by matching tool results
      const toolCalls = current.toolCalls!;
      const expectedToolCount = toolCalls.length;

      // Validate each tool call definition
      for (let tcIdx = 0; tcIdx < toolCalls.length; tcIdx++) {
        const tc = toolCalls[tcIdx];
        if (!tc.id || typeof tc.id !== 'string' || !tc.name || typeof tc.name !== 'string') {
          throw new Error(
            `Turn validation failed at message ${idx}: tool call ${tcIdx} is missing required id or name.`
          );
        }
      }

      // Check following messages for corresponding tool results
      for (let tcIdx = 0; tcIdx < expectedToolCount; tcIdx++) {
        const toolMsgIdx = idx + 1 + tcIdx;
        if (toolMsgIdx >= len) {
          throw new Error(
            `Turn validation failed: expected ${expectedToolCount} tool result(s) for assistant tool calls, but turn ended prematurely.`
          );
        }

        const toolMsg = messages[toolMsgIdx];
        if (toolMsg.role !== 'tool') {
          throw new Error(
            `Turn validation failed at message ${toolMsgIdx}: expected tool result for toolCallId '${toolCalls[tcIdx].id}', got role '${toolMsg.role}'.`
          );
        }

        if (toolMsg.toolCallId !== toolCalls[tcIdx].id) {
          throw new Error(
            `Turn validation failed at message ${toolMsgIdx}: tool result toolCallId mismatch. Expected '${toolCalls[tcIdx].id}', got '${toolMsg.toolCallId}'.`
          );
        }
      }

      // Advance index past the assistant message and its tool results
      idx += 1 + expectedToolCount;
    } else {
      // Final assistant response
      if (!current.content || typeof current.content !== 'string' || current.content.trim() === '') {
        throw new Error(
          `Turn validation failed at message ${idx}: final assistant response content cannot be empty.`
        );
      }

      // Final assistant response must be the last message in the turn
      if (idx !== len - 1) {
        throw new Error(
          `Turn validation failed at message ${idx}: final assistant response must conclude the turn. Extraneous messages found after completion.`
        );
      }

      idx++;
    }
  }

  // 3. Confirm the turn concluded with an assistant message without tool calls
  const last = messages[len - 1];
  if (last.role !== 'assistant' || (last.toolCalls && last.toolCalls.length > 0)) {
    throw new Error(
      "Turn validation failed: turn must end with a final assistant message containing text content."
    );
  }
}

/**
 * In-memory conversation store for development and testing environments.
 */
export class InMemoryConversationStore implements IConversationStore {
  private readonly store = new Map<string, AIMessage[]>();
  private readonly turnRecords = new Map<string, PersistedTurnRecord[]>();

  constructor() {
    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        'Security Violation: InMemoryConversationStore is strictly for development and testing. ' +
        'Production deployments require dedicated persistent storage.'
      );
    }
  }

  private getCompositeKey(agencyId: string, conversationId: string): string {
    if (!agencyId || typeof agencyId !== 'string' || agencyId.trim() === '') {
      throw new Error('InMemoryConversationStore: agencyId must be a non-empty string');
    }
    if (!conversationId || typeof conversationId !== 'string' || conversationId.trim() === '') {
      throw new Error('InMemoryConversationStore: conversationId must be a non-empty string');
    }
    return `${agencyId.trim()}:${conversationId.trim()}`;
  }

  /**
   * Retrieves a safe copy of the conversation message history.
   */
  async getHistory(agencyId: string, conversationId: string): Promise<AIMessage[]> {
    const key = this.getCompositeKey(agencyId, conversationId);
    const existing = this.store.get(key);
    if (!existing) {
      return [];
    }
    return cloneMessages(existing);
  }

  /**
   * Atomically validates and appends a complete turn to conversation history.
   * Optionally attaches turn metadata (idempotency key, response) for recovery.
   */
  async appendTurn(
    agencyId: string,
    conversationId: string,
    messages: AIMessage[],
    metadata?: TurnMetadata
  ): Promise<void> {
    const key = this.getCompositeKey(agencyId, conversationId);

    // 1. Validate the turn structure before touching the store
    validateTurnMessages(messages);

    // 2. Deep-clone messages
    const safeMessages = cloneMessages(messages);

    // 3. Deep-clone and validate metadata (fail before modifying state)
    let safeMetadata: TurnMetadata | undefined = undefined;
    if (metadata !== undefined) {
      if (typeof metadata !== 'object' || metadata === null) {
        throw new Error('appendTurn: metadata must be an object if provided.');
      }
      safeMetadata = JSON.parse(JSON.stringify(metadata)) as TurnMetadata;
      if (
        typeof safeMetadata.idempotencyKey !== 'string' ||
        typeof safeMetadata.requestFingerprint !== 'string' ||
        !safeMetadata.response
      ) {
        throw new Error('appendTurn: idempotent turns require key, fingerprint, and response metadata.');
      }
    }

    // 4. Prepare replacement arrays in memory
    const existingMessages = this.store.get(key) ?? [];
    const newMessages = [...existingMessages, ...safeMessages];

    const existingTurns = this.turnRecords.get(key) ?? [];
    let newTurns = existingTurns;
    if (safeMetadata) {
      const existingTurnIndex = existingTurns.findIndex(
        (turn) => turn.idempotencyKey === safeMetadata?.idempotencyKey
      );
      const existingTurn = existingTurnIndex >= 0 ? existingTurns[existingTurnIndex] : undefined;
      if (existingTurn && existingTurn.requestFingerprint !== safeMetadata.requestFingerprint) {
        throw new Error('appendTurn: idempotency key fingerprint mismatch.');
      }
      if (existingTurn?.status === 'completed') return;
      if (existingTurn && existingTurn.status !== 'in_flight') {
        throw new Error('appendTurn: turn is not eligible for completion.');
      }
      const completedTurn: PersistedTurnRecord = {
        idempotencyKey: safeMetadata.idempotencyKey!,
        requestFingerprint: safeMetadata.requestFingerprint!,
        status: 'completed',
        response: safeMetadata.response,
        messages: safeMessages,
        metadata: safeMetadata,
      };
      newTurns = existingTurnIndex >= 0
        ? existingTurns.map((turn, index) => index === existingTurnIndex ? completedTurn : turn)
        : [...existingTurns, completedTurn];
    }

    // 5. Commit mutations atomically only after all validation and cloning succeed
    this.store.set(key, newMessages);
    if (safeMetadata) this.turnRecords.set(key, newTurns);
  }

  async reserveTurn(
    agencyId: string,
    conversationId: string,
    idempotencyKey: string,
    requestFingerprint: string
  ): Promise<ConversationTurnReservation> {
    const key = this.getCompositeKey(agencyId, conversationId);
    if (!idempotencyKey.trim() || !/^[0-9a-f]{64}$/.test(requestFingerprint)) {
      throw new Error('reserveTurn: turn identity is invalid.');
    }
    const turns = this.turnRecords.get(key) ?? [];
    const existing = turns.find((turn) => turn.idempotencyKey === idempotencyKey);
    if (existing) {
      if (existing.requestFingerprint !== requestFingerprint) return { state: 'mismatch' };
      if (existing.status === 'completed') {
        return { state: 'completed', turn: clonePersistedTurn(existing) };
      }
      if (existing.status === 'recovery_required') {
        return { state: 'recovery_required', reason: existing.recoveryReason ?? 'Manual recovery is required.' };
      }
      return { state: 'in_flight' };
    }
    this.turnRecords.set(key, [
      ...turns,
      {
        idempotencyKey,
        requestFingerprint,
        status: 'in_flight',
        messages: [],
        metadata: { idempotencyKey, requestFingerprint },
      },
    ]);
    return { state: 'reserved' };
  }

  /**
   * Recovers a previously persisted turn by its idempotency key.
   */
  async findTurnByIdempotencyKey(
    agencyId: string,
    conversationId: string,
    idempotencyKey: string
  ): Promise<PersistedTurnRecord | null> {
    const key = this.getCompositeKey(agencyId, conversationId);
    const turns = this.turnRecords.get(key);
    if (!turns) return null;
    const found = turns.find((t) => t.idempotencyKey === idempotencyKey);
    if (!found) return null;
    return clonePersistedTurn(found);
  }

  async releaseTurn(
    agencyId: string,
    conversationId: string,
    idempotencyKey: string,
    requestFingerprint: string
  ): Promise<boolean> {
    const key = this.getCompositeKey(agencyId, conversationId);
    const turns = this.turnRecords.get(key) ?? [];
    const existing = turns.find((turn) => turn.idempotencyKey === idempotencyKey);
    if (!existing || existing.status !== 'in_flight' || existing.requestFingerprint !== requestFingerprint) {
      return false;
    }
    this.turnRecords.set(key, turns.filter((turn) => turn !== existing));
    return true;
  }

  async markTurnRecoveryRequired(
    agencyId: string,
    conversationId: string,
    idempotencyKey: string,
    requestFingerprint: string,
    reason: string
  ): Promise<void> {
    const key = this.getCompositeKey(agencyId, conversationId);
    const turns = this.turnRecords.get(key) ?? [];
    const index = turns.findIndex((turn) => turn.idempotencyKey === idempotencyKey);
    const existing = turns[index];
    if (!existing || existing.requestFingerprint !== requestFingerprint) {
      throw new Error('markTurnRecoveryRequired: turn identity does not match.');
    }
    if (existing.status === 'completed') return;
    const recovered: PersistedTurnRecord = {
      ...existing,
      status: 'recovery_required',
      recoveryReason: reason,
    };
    this.turnRecords.set(key, turns.map((turn, turnIndex) => turnIndex === index ? recovered : turn));
  }

  /**
   * Clears history for a specific conversation.
   */
  async clearHistory(agencyId: string, conversationId: string): Promise<void> {
    const key = this.getCompositeKey(agencyId, conversationId);
    this.store.delete(key);
    this.turnRecords.delete(key);
  }

  /**
   * Clears all stored conversations (test cleanup utility).
   */
  clearAll(): void {
    this.store.clear();
    this.turnRecords.clear();
  }
}

function clonePersistedTurn(turn: PersistedTurnRecord): PersistedTurnRecord {
  return {
    ...turn,
    messages: cloneMessages(turn.messages),
    metadata: turn.metadata ? (JSON.parse(JSON.stringify(turn.metadata)) as TurnMetadata) : undefined,
    response: turn.response ? (JSON.parse(JSON.stringify(turn.response)) as TurnMetadata['response']) : undefined,
  };
}
