/**
 * UqabAI Real Estate AI Assistant - AI Provider Abstraction
 *
 * Defines provider contracts for LLM communication (Gemini, Claude, OpenAI),
 * keeping provider SDK implementation details completely decoupled from business logic.
 */

export type {
  AICompletionOptions,
  AICompletionResult,
  AIMessage,
  AIRole,
  AIStreamChunk,
  AIToolCall,
  AIToolDefinition,
  AIToolParameterSchema,
  IAIProvider,
} from '../../types/providers';

// Mock provider for testing (no external calls)
export { MockAIProvider } from './mock-provider.ts';
export type { MockAIResponse } from './mock-provider.ts';
export { GeminiProvider, GeminiProviderError, DEFAULT_GEMINI_MODEL } from './gemini-provider.ts';
export type { GeminiProviderErrorCode, GeminiProviderOptions } from './gemini-provider.ts';
