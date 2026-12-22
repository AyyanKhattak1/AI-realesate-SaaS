/** Production restoration resolves only this deployment's configured agency. */
import { createProductionSessionRestoreHandler } from '../../../../lib/api/production-session-restore-handler.ts';
import { handleCorsPreflight } from '../../../../lib/security/cors.ts';

const handler = createProductionSessionRestoreHandler();

export async function POST(request: Request): Promise<Response> {
  return handler(request);
}

export async function OPTIONS(request: Request): Promise<Response> {
  return handleCorsPreflight(request);
}
