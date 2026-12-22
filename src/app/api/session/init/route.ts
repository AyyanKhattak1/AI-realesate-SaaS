/**
 * UqabAI Real Estate AI Assistant - Session Initialization API Route
 *
 * POST /api/session/init
 * OPTIONS /api/session/init (preflight)
 *
 * Tenant token and origin resolution is pinned to this deployment's validated
 * server-side agency configuration; no Central Registry lookup is performed.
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
