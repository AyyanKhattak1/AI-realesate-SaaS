/**
 * Server-only Google Gemini AI provider implementation using @google/genai SDK.
 *
 * All model tool calls are returned to AIEngine; this provider never executes
 * tools and has no access to tenant services or database credentials.
 */

import {
  GoogleGenAI,
  type Content,
  type FunctionCall,
  type GenerateContentConfig,
  type Part,
} from '@google/genai';
import { getServerEnv } from '../../lib/env.ts';
import type {
  AICompletionOptions,
  AICompletionResult,
  AIMessage,
  AIToolCall,
  IAIProvider,
} from '../../types/providers.ts';

export const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';
const DEFAULT_TIMEOUT_MS = 30_000;

export type GeminiProviderErrorCode =
  | 'MISSING_API_KEY'
  | 'AUTHENTICATION'
  | 'RATE_LIMITED'
  | 'UNAVAILABLE'
  | 'TIMEOUT'
  | 'ABORTED'
  | 'REQUEST_FAILED'
  | 'INVALID_RESPONSE';

const SAFE_ERROR_MESSAGES: Record<GeminiProviderErrorCode, string> = {
  MISSING_API_KEY: 'Google Gemini is not configured. Set GEMINI_API_KEY on the server.',
  AUTHENTICATION: 'Google Gemini rejected the configured credentials.',
  RATE_LIMITED: 'Google Gemini is rate limiting requests. Please try again shortly.',
  UNAVAILABLE: 'Google Gemini is temporarily unavailable.',
  TIMEOUT: 'Google Gemini did not respond before the request timed out.',
  ABORTED: 'The Google Gemini request was cancelled.',
  REQUEST_FAILED: 'Google Gemini could not process the request.',
  INVALID_RESPONSE: 'Google Gemini returned an invalid completion response.',
};

export class GeminiProviderError extends Error {
  readonly code: GeminiProviderErrorCode;
  readonly status?: number;
  readonly model?: string;
  readonly diagnostics?: GeminiHttpDiagnostic;

  constructor(
    code: GeminiProviderErrorCode,
    status?: number,
    details: { model?: string; diagnostics?: GeminiHttpDiagnostic } = {}
  ) {
    super(SAFE_ERROR_MESSAGES[code]);
    this.name = 'GeminiProviderError';
    this.code = code;
    this.status = status;
    this.model = details.model;
    this.diagnostics = details.diagnostics;
  }
}

export interface GeminiHttpDiagnostic {
  googleCode?: number;
  googleStatus?: 'INVALID_ARGUMENT' | 'FAILED_PRECONDITION' | 'PERMISSION_DENIED' | 'RESOURCE_EXHAUSTED' | 'UNAUTHENTICATED' | 'INTERNAL' | 'UNAVAILABLE' | 'UNKNOWN';
  errorCategory?: 'invalid_argument' | 'permission_denied' | 'resource_exhausted' | 'serialization' | 'service_unavailable' | 'rate_limited' | 'authentication' | 'unknown';
  structuredErrorPresent?: boolean;
  conversationMessageCount?: number;
  functionCallCount?: number;
  functionResultCount?: number;
  validationMessage?: string;
}

function extractNon400Diagnostic(error: unknown, status: number): Pick<GeminiHttpDiagnostic, 'googleCode' | 'googleStatus' | 'errorCategory' | 'structuredErrorPresent'> {
  let googleCode: number | undefined;
  let googleStatus: GeminiHttpDiagnostic['googleStatus'] = 'UNKNOWN';
  let structuredErrorPresent = false;
  try {
    if (error instanceof Error) {
      const parsed: unknown = JSON.parse(error.message);
      const root = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as { error?: unknown }).error : undefined;
      if (root && typeof root === 'object' && !Array.isArray(root)) {
        structuredErrorPresent = true;
        const record = root as { code?: unknown; status?: unknown };
        if (typeof record.code === 'number' && Number.isInteger(record.code) && record.code >= 100 && record.code <= 599) googleCode = record.code;
        const statuses = ['INVALID_ARGUMENT', 'FAILED_PRECONDITION', 'PERMISSION_DENIED', 'RESOURCE_EXHAUSTED', 'UNAUTHENTICATED', 'INTERNAL', 'UNAVAILABLE'];
        if (typeof record.status === 'string' && statuses.includes(record.status)) googleStatus = record.status as GeminiHttpDiagnostic['googleStatus'];
      }
    }
  } catch { /* Keep unknown when the SDK does not expose a safe structured payload. */ }
  const errorCategory: NonNullable<GeminiHttpDiagnostic['errorCategory']> =
    status === 429 ? 'rate_limited' :
    googleStatus === 'UNAVAILABLE' ? 'service_unavailable' :
    googleStatus === 'RESOURCE_EXHAUSTED' ? 'resource_exhausted' :
    googleStatus === 'PERMISSION_DENIED' ? 'permission_denied' :
    googleStatus === 'UNAUTHENTICATED' ? 'authentication' : 'unknown';
  return { ...(googleCode !== undefined ? { googleCode } : {}), googleStatus, errorCategory, structuredErrorPresent };
}

const MAX_DIAGNOSTIC_MESSAGE_LENGTH = 240;
const VISITOR_REDACTION_MARKER = '[visitor content redacted]';
const SECRET_PATTERNS = [
  /(?:AIza)[A-Za-z0-9_-]{20,}/gi,
  /\bBearer\s+[^\s,;]+/gi,
  /\b(?:api[_ -]?key|authorization|token|secret|password)\b\s*[:=]\s*[^\s,;]+/gi,
  /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,
];

function sanitizeValidationMessage(value: unknown, visitorMessages: readonly string[]): string | undefined {
  if (typeof value !== 'string') return undefined;
  let visitorPlaceholder = '\u0000\u0001';
  let secretPlaceholder = '\u0000\u0002';
  while (value.includes(visitorPlaceholder) || value.includes(secretPlaceholder)) {
    visitorPlaceholder += '\u0003';
    secretPlaceholder += '\u0004';
  }
  let safe = value;
  for (const visitorMessage of visitorMessages) {
    const candidate = visitorMessage.trim();
    if (candidate.length >= 3) safe = safe.split(candidate).join(visitorPlaceholder);
    // Google may echo only part of a user message in its validation detail.
    // Redact echoed fragments, including short names and phone number groups.
    for (const word of candidate.match(/[\p{L}]{3,}|\d{3,}/gu) ?? []) {
      safe = safe.replace(new RegExp(word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu'), visitorPlaceholder);
    }
  }
  for (const pattern of SECRET_PATTERNS) safe = safe.replace(pattern, secretPlaceholder);
  safe = safe.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  safe = safe.split(visitorPlaceholder).join(VISITOR_REDACTION_MARKER);
  safe = safe.split(secretPlaceholder).join('[redacted]');
  return safe ? safe.slice(0, MAX_DIAGNOSTIC_MESSAGE_LENGTH) : undefined;
}

function extractHttp400Diagnostic(error: unknown, sensitiveRequestText: readonly string[], metadata: Pick<GeminiHttpDiagnostic, 'conversationMessageCount' | 'functionCallCount' | 'functionResultCount'>): GeminiHttpDiagnostic | undefined {
  try {
    if (!(error instanceof Error) || !('status' in error) || (error as Error & { status?: unknown }).status !== 400) return undefined;
    const parsed: unknown = JSON.parse(error.message);
    if (!parsed || typeof parsed !== 'object' || !('error' in parsed)) return undefined;
    const googleError = (parsed as { error?: unknown }).error;
    if (!googleError || typeof googleError !== 'object' || Array.isArray(googleError)) return undefined;
    const value = googleError as { code?: unknown; status?: unknown; message?: unknown };
    const googleCode = typeof value.code === 'number' && Number.isInteger(value.code) ? value.code : undefined;
    const allowedStatuses = new Set(['INVALID_ARGUMENT', 'FAILED_PRECONDITION', 'PERMISSION_DENIED', 'RESOURCE_EXHAUSTED', 'UNAUTHENTICATED', 'INTERNAL', 'UNAVAILABLE']);
    const googleStatus = typeof value.status === 'string' && allowedStatuses.has(value.status) ? value.status as GeminiHttpDiagnostic['googleStatus'] : 'UNKNOWN';
    const rawMessage = typeof value.message === 'string' ? value.message.toLowerCase() : '';
    const errorCategory: NonNullable<GeminiHttpDiagnostic['errorCategory']> =
      googleStatus === 'PERMISSION_DENIED' || googleStatus === 'UNAUTHENTICATED' ? 'permission_denied' :
      googleStatus === 'RESOURCE_EXHAUSTED' ? 'resource_exhausted' :
      /function|tool|content|parts|candidate|serialization/.test(rawMessage) ? 'serialization' :
      /invalid argument|invalid value|unsupported|malformed|required field/.test(rawMessage) ? 'invalid_argument' : 'unknown';
    const validationMessage = sanitizeValidationMessage(value.message, sensitiveRequestText);
    return { ...metadata, ...(googleCode !== undefined ? { googleCode } : {}), googleStatus, errorCategory, ...(validationMessage ? { validationMessage } : {}) };
  } catch {
    return undefined;
  }
}

export interface GeminiProviderOptions {
  /** Server-side API key. If omitted, GEMINI_API_KEY is read at construction. */
  apiKey?: string;
  /** Model ID override. If omitted, GEMINI_MODEL is read from server env. */
  model?: string;
  /** Injectable fetch boundary for deterministic tests. */
  fetch?: typeof fetch;
  /** Injectable GoogleGenAI client instance for tests. */
  client?: GoogleGenAI;
  timeoutMs?: number;
}

function providerErrorForStatus(
  status: number | undefined,
  details: { model: string }
): GeminiProviderError {
  if (status === 401 || status === 403) {
    return new GeminiProviderError('AUTHENTICATION', status, details);
  }
  if (status === 429) {
    return new GeminiProviderError('RATE_LIMITED', status, details);
  }
  if (status === 408 || status === 504) {
    return new GeminiProviderError('TIMEOUT', status, details);
  }
  if (status !== undefined && status >= 500) {
    return new GeminiProviderError('UNAVAILABLE', status, details);
  }
  return new GeminiProviderError('REQUEST_FAILED', status, details);
}

function safeParseJson(value: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { result: parsed };
  } catch {
    return { result: value };
  }
}

export class GeminiProvider implements IAIProvider {
  readonly providerId = 'gemini';

  private readonly apiKey?: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly customFetch?: typeof fetch;
  private readonly customClient?: GoogleGenAI;
  private cachedClient?: GoogleGenAI;

  constructor(options: GeminiProviderOptions = {}) {
    if (typeof window !== 'undefined') {
      throw new Error('GeminiProvider is server-only and cannot be constructed in a browser.');
    }
    const env = getServerEnv();
    this.apiKey = options.apiKey?.trim() || env.GEMINI_API_KEY;
    this.model = (options.model ?? env.GEMINI_MODEL ?? DEFAULT_GEMINI_MODEL).trim();
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.customFetch = options.fetch;
    this.customClient = options.client;

    if (!this.model || !Number.isSafeInteger(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new Error('Gemini provider configuration is invalid.');
    }
  }

  private getClient(): GoogleGenAI {
    if (this.customClient) return this.customClient;
    if (!this.apiKey) {
      throw new GeminiProviderError('MISSING_API_KEY');
    }
    if (!this.cachedClient) {
      this.cachedClient = new GoogleGenAI({
        apiKey: this.apiKey,
        apiVersion: 'v1beta',
        ...(this.customFetch ? { httpOptions: { fetch: this.customFetch } } : {}),
      });
    }
    return this.cachedClient;
  }

  async generateCompletion(
    messages: AIMessage[],
    options: AICompletionOptions = {}
  ): Promise<AICompletionResult> {
    if (!this.customClient && !this.apiKey) {
      throw new GeminiProviderError('MISSING_API_KEY');
    }
    if (options.signal?.aborted) {
      throw new GeminiProviderError('ABORTED');
    }

    const model = options.model?.trim() || this.model;
    if (!model) {
      throw new Error('Gemini model configuration is invalid.');
    }

    // 1. Build system instruction
    const systemParts: string[] = [];
    if (options.systemPrompt && options.systemPrompt.trim()) {
      systemParts.push(options.systemPrompt.trim());
    }
    for (const msg of messages) {
      if (msg.role === 'system' && msg.content && msg.content.trim()) {
        systemParts.push(msg.content.trim());
      }
    }
    const systemInstruction = systemParts.length > 0 ? systemParts.join('\n\n') : undefined;

    // 2. Build conversation contents (excluding system messages)
    const contents: Content[] = [];

    for (const message of messages) {
      if (message.role === 'system') {
        continue;
      }

      if (message.role === 'user') {
        contents.push({
          role: 'user',
          parts: [{ text: message.content || '' }],
        });
        continue;
      }

      if (message.role === 'assistant') {
        const parts: Part[] = [];
        if (message.content && message.content.trim()) {
          parts.push({ text: message.content });
        }
        if (message.toolCalls && message.toolCalls.length > 0) {
          for (const call of message.toolCalls) {
            parts.push({
              functionCall: {
                name: call.name,
                args: call.arguments,
                ...(call.id ? { id: call.id } : {}),
              },
              ...(call.providerMetadata?.geminiThoughtSignature ? { thoughtSignature: call.providerMetadata.geminiThoughtSignature } : {}),
            });
          }
        }
        if (parts.length === 0) {
          parts.push({ text: '' });
        }
        contents.push({
          role: 'model',
          parts,
        });
        continue;
      }

      if (message.role === 'tool') {
        const responseData = safeParseJson(message.content);
        const functionResponsePart: Part = {
          functionResponse: {
            name: message.name || 'tool_response',
            response: responseData,
            ...(message.toolCallId ? { id: message.toolCallId } : {}),
          },
        };

        // If the preceding message in contents is already a user turn with function responses,
        // merge into the same turn (canonical multi-tool response pattern in Gemini).
        const lastContent = contents[contents.length - 1];
        if (
          lastContent &&
          lastContent.role === 'user' &&
          lastContent.parts &&
          lastContent.parts.length > 0 &&
          lastContent.parts.every((p: Part) => Boolean(p.functionResponse))
        ) {
          lastContent.parts.push(functionResponsePart);
        } else {
          contents.push({
            role: 'user',
            parts: [functionResponsePart],
          });
        }
      }
    }

    // Ensure at least one content entry exists
    if (contents.length === 0) {
      contents.push({
        role: 'user',
        parts: [{ text: '' }],
      });
    }

    // 3. Configure tools
    const config: GenerateContentConfig = {};
    if (systemInstruction) {
      config.systemInstruction = systemInstruction;
    }
    if (options.temperature !== undefined) {
      config.temperature = options.temperature;
    }
    if (options.maxTokens !== undefined) {
      config.maxOutputTokens = options.maxTokens;
    }
    if (options.tools && options.tools.length > 0) {
      config.tools = [
        {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          functionDeclarations: options.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            // AIToolParameterSchema uses Record<string, unknown> properties;
            // cast through unknown to satisfy the stricter Schema type.
            parameters: tool.parameters as unknown as import('@google/genai').Schema,
          })),
        },
      ];
    }

    // 4. Setup cancellation and timeout
    const controller = new AbortController();
    let timedOut = false;
    const onCallerAbort = () => controller.abort();
    options.signal?.addEventListener('abort', onCallerAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    config.abortSignal = controller.signal;

    const abortPromise = new Promise<never>((_, reject) => {
      if (controller.signal.aborted) {
        reject(new GeminiProviderError(timedOut ? 'TIMEOUT' : 'ABORTED', undefined, { model }));
        return;
      }
      controller.signal.addEventListener(
        'abort',
        () => {
          reject(new GeminiProviderError(timedOut ? 'TIMEOUT' : 'ABORTED', undefined, { model }));
        },
        { once: true }
      );
    });

    try {
      const client = this.getClient();
      const response = await Promise.race([
        client.models.generateContent({
          model,
          contents,
          config,
        }),
        abortPromise,
      ]);

      if (!response || !Array.isArray(response.candidates) || response.candidates.length === 0) {
        throw new GeminiProviderError('INVALID_RESPONSE', undefined, { model });
      }

      const candidate = response.candidates[0];
      if (!candidate) {
        throw new GeminiProviderError('INVALID_RESPONSE', undefined, { model });
      }

      // Extract text content safely
      let content = response.text;
      if (content === undefined) {
        const textParts = candidate.content?.parts
          ?.filter((p) => typeof p.text === 'string')
          .map((p) => p.text as string);
        content = textParts && textParts.length > 0 ? textParts.join('') : '';
      }

      // Extract function calls safely
      const rawFunctionCalls: FunctionCall[] =
        response.functionCalls ??
        candidate.content?.parts
          ?.filter((p) => Boolean(p.functionCall))
          .map((p) => p.functionCall as FunctionCall) ??
        [];

      const toolCalls: AIToolCall[] = [];
      const callParts = candidate.content?.parts?.filter((part) => Boolean(part.functionCall)) ?? [];
      for (let i = 0; i < rawFunctionCalls.length; i++) {
        const fc = rawFunctionCalls[i];
        if (fc && fc.name) {
          toolCalls.push({
            id: fc.id || `call_${fc.name}_${i + 1}`,
            name: fc.name,
            arguments: (fc.args as Record<string, unknown>) || {},
            ...(typeof callParts[i]?.thoughtSignature === 'string' ? { providerMetadata: { geminiThoughtSignature: callParts[i]!.thoughtSignature } } : {}),
          });
        }
      }

      // Determine finish reason
      let finishReason: AICompletionResult['finishReason'];
      if (toolCalls.length > 0) {
        finishReason = 'tool_calls';
      } else {
        switch (candidate.finishReason) {
          case 'STOP':
            finishReason = 'stop';
            break;
          case 'MAX_TOKENS':
            finishReason = 'length';
            break;
          case 'SAFETY':
          case 'RECITATION':
          case 'BLOCKLIST':
          case 'PROHIBITED_CONTENT':
          case 'SPII':
          case 'MALFORMED_FUNCTION_CALL':
            finishReason = 'error';
            break;
          default:
            finishReason = 'stop';
            break;
        }
      }

      // Extract token usage
      let usage: AICompletionResult['usage'];
      if (response.usageMetadata) {
        usage = {
          promptTokens: response.usageMetadata.promptTokenCount ?? 0,
          completionTokens: response.usageMetadata.candidatesTokenCount ?? 0,
          totalTokens: response.usageMetadata.totalTokenCount ?? 0,
        };
      }

      return {
        message: {
          role: 'assistant',
          content: content ?? '',
          ...(toolCalls.length > 0 ? { toolCalls } : {}),
        },
        finishReason,
        ...(usage ? { usage } : {}),
      };
    } catch (error) {
      if (error instanceof GeminiProviderError) {
        throw error;
      }
      if (options.signal?.aborted) {
        throw new GeminiProviderError('ABORTED', undefined, { model });
      }
      if (timedOut) {
        throw new GeminiProviderError('TIMEOUT', undefined, { model });
      }

      const status = typeof error === 'object' && error !== null && 'status' in error
        ? Number((error as { status?: unknown }).status) || undefined
        : undefined;

      const sensitiveRequestText = [
        options.systemPrompt ?? '',
        ...messages.map((message) => message.content),
        ...messages.flatMap((message) => message.toolCalls?.map((call) => JSON.stringify(call.arguments)) ?? []),
      ];
      const diagnostics = status === 400 ? extractHttp400Diagnostic(error, sensitiveRequestText, {
        conversationMessageCount: messages.length,
        functionCallCount: messages.reduce((count, message) => count + (message.toolCalls?.length ?? 0), 0),
        functionResultCount: messages.filter((message) => message.role === 'tool').length,
      }) : status !== undefined ? extractNon400Diagnostic(error, status) : undefined;
      throw new GeminiProviderError(
        providerErrorForStatus(status, { model }).code,
        status,
        { model, ...(diagnostics ? { diagnostics } : {}) },
      );
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onCallerAbort);
    }
  }
}
