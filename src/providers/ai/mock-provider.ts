/**
 * UqabAI Real Estate AI Assistant - Deterministic Mock AI Provider
 *
 * A fully deterministic IAIProvider implementation for use in tests.
 * Never makes external API calls. Responses are scripted via a queue
 * that the test author controls.
 *
 * Usage:
 *   const provider = new MockAIProvider();
 *   provider.enqueue({ role: 'assistant', content: 'Hello', finishReason: 'stop' });
 *   // ...call engine...
 *   provider.assertAllConsumed(); // verify the test used all queued responses
 */

import type {
  AICompletionOptions,
  AICompletionResult,
  AIMessage,
  AIToolCall,
  IAIProvider,
} from '../../types/providers';

// ============================================================================
// QUEUED RESPONSE SHAPE
// ============================================================================

/**
 * A scripted response to be returned by the mock on the next generateCompletion call.
 */
export interface MockAIResponse {
  /** The role of the returned message — almost always 'assistant' */
  role?: 'assistant';
  /** Text content of the message */
  content: string;
  /** Whether the model is requesting tool calls in this response */
  finishReason: 'stop' | 'tool_calls' | 'length' | 'error';
  /** Tool calls to request (only meaningful when finishReason === 'tool_calls') */
  toolCalls?: AIToolCall[];
  /** Optional usage stats */
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
}

// ============================================================================
// MOCK PROVIDER
// ============================================================================

export class MockAIProvider implements IAIProvider {
  readonly providerId = 'mock-deterministic';

  private readonly queue: MockAIResponse[] = [];
  /** All calls made to generateCompletion, for assertion in tests */
  public readonly calls: Array<{ messages: AIMessage[]; options: AICompletionOptions | undefined }> = [];

  /**
   * Enqueues a scripted response. Responses are consumed FIFO.
   */
  enqueue(response: MockAIResponse): this {
    this.queue.push(response);
    return this;
  }

  /**
   * Enqueues multiple scripted responses at once.
   */
  enqueueAll(responses: MockAIResponse[]): this {
    this.queue.push(...responses);
    return this;
  }

  /**
   * Returns the number of responses still waiting in the queue.
   */
  get queueSize(): number {
    return this.queue.length;
  }

  /**
   * Throws if any scripted responses were not consumed, indicating a test
   * that didn't exercise the expected number of orchestration rounds.
   */
  assertAllConsumed(): void {
    if (this.queue.length > 0) {
      throw new Error(
        `MockAIProvider: ${this.queue.length} scripted response(s) were not consumed. ` +
          'The engine made fewer calls than expected.'
      );
    }
  }

  /**
   * Resets state between tests.
   */
  reset(): void {
    this.queue.length = 0;
    this.calls.length = 0;
  }

  // --------------------------------------------------------------------------
  // IAIProvider implementation
  // --------------------------------------------------------------------------

  async generateCompletion(
    messages: AIMessage[],
    options?: AICompletionOptions
  ): Promise<AICompletionResult> {
    this.calls.push({ messages: [...messages], options });

    if (options?.signal?.aborted) {
      throw new Error('Operation aborted prior to AI completion generation.');
    }

    if (this.queue.length === 0) {
      throw new Error(
        'MockAIProvider: generateCompletion() was called but the response queue is empty. ' +
          'Enqueue a scripted response before running the engine.'
      );
    }

    const scripted = this.queue.shift()!;

    if (options?.signal?.aborted) {
      throw new Error('Operation aborted during AI completion generation.');
    }

    const message: AIMessage = {
      role: scripted.role ?? 'assistant',
      content: scripted.content,
      ...(scripted.toolCalls && scripted.toolCalls.length > 0
        ? { toolCalls: scripted.toolCalls }
        : {}),
    };

    return {
      message,
      finishReason: scripted.finishReason,
      usage: scripted.usage,
    };
  }
}

