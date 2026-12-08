import { createCentralRegistryAuthClient } from '../../../../../lib/supabase/central-registry-auth.ts';
import { getOperatorLoginRedirect, hasTrustedAdminOrigin } from '../../../../../lib/security/operator-auth.ts';
import { NextResponse } from 'next/server';

export async function POST(request: Request): Promise<Response> {
  if (!hasTrustedAdminOrigin(request.headers.get('origin'))) {
    return Response.json({ error: 'Request could not be verified.' }, { status: 403, headers: { 'Cache-Control': 'no-store' } });
  }

  try {
    const client = await createCentralRegistryAuthClient();
    const { error } = await client.auth.signOut({ scope: 'local' });
    if (error) {
      return Response.json({ error: 'Sign out is temporarily unavailable.' }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
    }
    return NextResponse.redirect(getOperatorLoginRedirect('/admin/login'), { status: 303, headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return Response.json({ error: 'Sign out is temporarily unavailable.' }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }
}
