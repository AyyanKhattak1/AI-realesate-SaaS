import { getDemoRuntime } from '../../../../../modules/demo/demo-runtime.ts';

export async function POST(request: Request): Promise<Response> {
  try {
    return await getDemoRuntime().handleSessionRestore(request);
  } catch {
    return Response.json({ success: false, error: { code: 'DEMO_DISABLED', message: 'The Fixed Demo Agency is not configured.' } }, {
      status: 503,
      headers: { 'Cache-Control': 'no-store', Vary: 'Origin' },
    });
  }
}

export function OPTIONS(request: Request): Response {
  try {
    return getDemoRuntime().handleOptions(request);
  } catch {
    return new Response(null, { status: 204, headers: { Vary: 'Origin' } });
  }
}
