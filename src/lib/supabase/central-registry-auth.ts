import 'server-only';

import { createServerClient, type CookieMethodsServer } from '@supabase/ssr';
import { cookies } from 'next/headers';
import { getCentralRegistryAuthConfig } from '../env.ts';

/** Creates a request-scoped Central Registry Auth client using the public anon key. */
export async function createCentralRegistryAuthClient(cookieMethods?: CookieMethodsServer) {
  const config = getCentralRegistryAuthConfig();
  const cookieStore = cookieMethods ? null : await cookies();

  const cookiesAdapter: CookieMethodsServer = cookieMethods ?? {
    getAll: () => cookieStore!.getAll(),
    setAll: (cookiesToSet) => {
      try {
        cookiesToSet.forEach(({ name, value, options }) => cookieStore!.set(name, value, options));
      } catch {
        // Server Components cannot write cookies. The scoped Next Proxy refreshes sessions.
      }
    },
  };

  return createServerClient(config.supabaseUrl, config.anonKey, {
    cookies: cookiesAdapter,
    cookieOptions: {
      httpOnly: true,
      secure: config.isProduction,
      sameSite: 'lax',
      path: '/',
    },
  });
}
