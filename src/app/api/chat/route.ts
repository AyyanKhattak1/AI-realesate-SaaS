/**
 * UqabAI Real Estate AI Assistant - Chat API Route
 *
 * POST /api/chat
 * OPTIONS /api/chat (preflight)
 *
 * PRODUCTION SECURITY INVARIANT:
 * Uses DeferredTenantResolver as the production resolver, which unconditionally
 * fails closed with HTTP 503 SERVICE_UNAVAILABLE until persistent Central Tenant
 * Registry infrastructure is provisioned.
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
