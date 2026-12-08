import { createCentralRegistryAuthClient } from '../../../../../lib/supabase/central-registry-auth.ts';
import { getOperatorLoginRedirect, requireOperator } from '../../../../../lib/security/operator-auth.ts';
import { NextResponse } from 'next/server';

const CALLBACK_HEADERS = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
};

export async function GET(request: Request): Promise<Response> {
  try {
    const url = new URL(request.url);
    const codes = url.searchParams.getAll('code');
    if (codes.length !== 1 || !codes[0] || url.searchParams.has('error')) {
      return NextResponse.redirect(getOperatorLoginRedirect('/admin/login?error=1'), { status: 303, headers: CALLBACK_HEADERS });
    }

    const client = await createCentralRegistryAuthClient();
    const { error } = await client.auth.exchangeCodeForSession(codes[0]);
    if (error) {
      await client.auth.signOut({ scope: 'local' });
      return NextResponse.redirect(getOperatorLoginRedirect('/admin/login?error=1'), { status: 303, headers: CALLBACK_HEADERS });
    }

    const authorization = await requireOperator();
    if (!authorization.authorized) {
      await client.auth.signOut({ scope: 'local' });
      return NextResponse.redirect(getOperatorLoginRedirect('/admin/login?error=1'), { status: 303, headers: CALLBACK_HEADERS });
    }

    return NextResponse.redirect(getOperatorLoginRedirect('/admin'), { status: 303, headers: CALLBACK_HEADERS });
  } catch {
    try {
      return NextResponse.redirect(getOperatorLoginRedirect('/admin/login?error=1'), { status: 303, headers: CALLBACK_HEADERS });
    } catch {
      return Response.json({ error: 'Sign in could not be completed.' }, { status: 503, headers: CALLBACK_HEADERS });
    }
  }
}
