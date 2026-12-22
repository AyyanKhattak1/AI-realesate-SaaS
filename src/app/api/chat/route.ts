/**
 * UqabAI Real Estate AI Assistant - Chat API Route
 *
 * POST /api/chat
 * OPTIONS /api/chat (preflight)
 *
 * Tenant token and origin resolution is pinned to this deployment's validated
 * server-side agency configuration; no Central Registry lookup is performed.
 *
 * No in-memory rate limiters, conversation stores, idempotency managers, or
 * mock AI providers are instantiated in production.
 */

import { createProductionChatHandler } from '../../../lib/api/production-chat-handler.ts';
import { handleCorsPreflight } from '../../../lib/security/cors.ts';

const handler = createProductionChatHandler();

export async function POST(request: Request): Promise<Response> {
  return handler(request);
}

export async function OPTIONS(request: Request): Promise<Response> {
  return handleCorsPreflight(request);
}
