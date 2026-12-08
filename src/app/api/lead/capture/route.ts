import { createProductionLeadContactHandler } from '../../../../lib/api/production-lead-contact-handler.ts';
import { handleCorsPreflight } from '../../../../lib/security/cors.ts';

const handler = createProductionLeadContactHandler();

export async function POST(request: Request): Promise<Response> {
  return handler(request);
}

export async function OPTIONS(request: Request): Promise<Response> {
  return handleCorsPreflight(request);
}
