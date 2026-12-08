import { z } from 'zod';

const emailSchema = z.string().trim().email().max(254);
const MAX_FORM_BYTES = 4096;

export interface OperatorSignInClient {
  auth: {
    signInWithOtp(input: {
      email: string;
      options: { shouldCreateUser: false; emailRedirectTo: string };
    }): Promise<{ error: unknown | null }>;
  };
}

export interface OperatorSignInDependencies {
  hasTrustedOrigin(origin: string | null): boolean;
  getAuthConfig(): { appUrl: string };
  createAuthClient(): Promise<OperatorSignInClient>;
  getLoginRedirect(path: string): URL;
}

function responseRedirect(url: URL): Response {
  return new Response(null, {
    status: 303,
    headers: { Location: url.toString(), 'Cache-Control': 'no-store' },
  });
}

/** Route handler factory keeps HTTP behavior testable with mocked Auth dependencies. */
export function createOperatorSignInHandler(dependencies: OperatorSignInDependencies) {
  const genericResponse = () => responseRedirect(dependencies.getLoginRedirect('/admin/login?requested=1'));

  return async function POST(request: Request): Promise<Response> {
    try {
      if (!dependencies.hasTrustedOrigin(request.headers.get('origin'))) {
        return Response.json({ error: 'Request could not be verified.' }, {
          status: 403,
          headers: { 'Cache-Control': 'no-store' },
        });
      }
    } catch {
      return Response.json({ error: 'Request could not be verified.' }, {
        status: 403,
        headers: { 'Cache-Control': 'no-store' },
      });
    }

    try {
      if (request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/x-www-form-urlencoded') {
        return Response.json({ error: 'Invalid sign-in request.' }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
      }
      const contentLength = Number(request.headers.get('content-length') ?? 0);
      if (contentLength > MAX_FORM_BYTES) {
        return Response.json({ error: 'Invalid sign-in request.' }, { status: 413, headers: { 'Cache-Control': 'no-store' } });
      }
      const body = await request.text();
      if (new TextEncoder().encode(body).byteLength > MAX_FORM_BYTES) {
        return Response.json({ error: 'Invalid sign-in request.' }, { status: 413, headers: { 'Cache-Control': 'no-store' } });
      }

      const email = emailSchema.safeParse(new URLSearchParams(body).get('email'));
      if (!email.success) {
        return Response.json({ error: 'Enter a valid email address.' }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
      }

      const config = dependencies.getAuthConfig();
      const client = await dependencies.createAuthClient();
      const { error } = await client.auth.signInWithOtp({
        email: email.data,
        options: {
          shouldCreateUser: false,
          emailRedirectTo: new URL('/api/admin/auth/callback', config.appUrl).toString(),
        },
      });

      // Auth errors may include unknown users or rate limits; keep the response identical.
      if (error) return genericResponse();
      return genericResponse();
    } catch {
      try {
        // A transport/Auth failure is not evidence that an email was delivered.
        return genericResponse();
      } catch {
        return Response.json({ error: 'Sign in is temporarily unavailable.' }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
      }
    }
  };
}
