import { createWidgetOriginAssertionHandler } from '../../../../lib/api/widget-origin-assertion-handler.ts';

const handler = createWidgetOriginAssertionHandler();

export async function POST(request: Request): Promise<Response> {
  return handler(request);
}

/** This endpoint is same-origin-only; deliberately emit no cross-origin CORS grants. */
export async function OPTIONS(): Promise<Response> {
  return new Response(null, { status: 204, headers: { 'Vary': 'Origin' } });
}
