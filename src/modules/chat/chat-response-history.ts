import type { AIMessage } from '../../types/providers.ts';
import type { SessionRestoreResponse } from '../../types/api.ts';
import { validateStructuredChatResponse } from '../../lib/validation/chat-response.ts';

/** Restores only server-validated structured blocks; older assistant prose stays explicitly legacy. */
export function projectRestoredChatMessages(
  history: readonly AIMessage[],
  agencyId: string
): SessionRestoreResponse['messages'] {
  const restored: SessionRestoreResponse['messages'] = [];
  let pendingStructuredResponse: NonNullable<SessionRestoreResponse['messages'][number]['structuredResponse']> | undefined;

  for (const message of history) {
    if (message.role === 'user') {
      pendingStructuredResponse = undefined;
      restored.push({ role: 'user', content: message.content });
      continue;
    }
    if (message.role === 'tool' && message.name === 'finalize_response') {
      pendingStructuredResponse = undefined;
      try {
        const result = JSON.parse(message.content) as { success?: unknown; source?: unknown; data?: unknown };
        if (result.success === true && result.source === 'structured_response') {
          pendingStructuredResponse = validateStructuredChatResponse(result.data, agencyId) ?? undefined;
        }
      } catch {
        pendingStructuredResponse = undefined;
      }
      continue;
    }
    if (message.role !== 'assistant' || message.toolCalls?.length || !message.content.trim()) continue;
    const hasStoredProjection = message.metadata !== undefined && Object.hasOwn(message.metadata, 'structuredResponse');
    const storedProjection = hasStoredProjection
      ? validateStructuredChatResponse(message.metadata?.structuredResponse, agencyId)
      : null;
    const projected = hasStoredProjection ? storedProjection : pendingStructuredResponse;
    restored.push({
      role: 'assistant',
      content: message.content,
      ...(projected ? { structuredResponse: projected } : { legacyResponse: true }),
    });
    pendingStructuredResponse = undefined;
  }

  return restored;
}
