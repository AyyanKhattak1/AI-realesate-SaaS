/**
 * UqabAI Real Estate AI Assistant - Session Initialization API Route
 *
 * POST /api/session/init
 * OPTIONS /api/session/init (preflight)
 *
 * PRODUCTION SECURITY INVARIANT:
 * Uses DeferredTenantResolver as the production resolver, which unconditionally
 * fails closed with HTTP 503 SERVICE_UNAVAILABLE until persistent Central Tenant
 * Registry infrastructure is provisioned.
 *
 * No in-memory rate limiters or stores are instantiated in production.
 */

import { createProductionSessionInitHandler } from '../../../../lib/api/production-session-init-handler.ts';
import { handleCorsPreflight } from '../../../../lib/security/cors.ts';

const handler = createProductionSessionInitHandler();

export async function POST(request: Request): Promise<Response> {
  return handler(request);
}

export async function OPTIONS(request: Request): Promise<Response> {
  return handleCorsPreflight(request);
}
