import { NextResponse, type NextRequest } from 'next/server';
import { CentralRegistryTenantRepository } from './modules/tenant/central-registry-tenant-repository.ts';
import { RegistryTenantResolver } from './modules/tenant/registry-tenant-resolver.ts';
import { embedTokenSchema } from './lib/validation/api.ts';
import { tenantFrameAncestorSources } from './lib/security/tenant-frame-policy.ts';

const resolver = new RegistryTenantResolver({ repository: new CentralRegistryTenantRepository() });

/** Apply a token-specific framing policy before the hosted widget document renders. */
export async function proxy(request: NextRequest): Promise<Response> {
  const match = /^\/embed\/([^/]+)\/?$/.exec(request.nextUrl.pathname);
  if (!match) return NextResponse.next();

  let rawToken: string;
  try { rawToken = decodeURIComponent(match[1]); } catch { return denied(404); }
  const token = embedTokenSchema.safeParse(rawToken);
  if (!token.success) return denied(404);

  const policy = await resolver.resolveEmbedPolicy(token.data);
  if (!policy.success) return denied(policy.code === 'TOKEN_INVALID' ? 404 : 503);
  const sources = tenantFrameAncestorSources(policy.verifiedDomains);
  if (!sources) return denied(503);

  const response = NextResponse.next();
  response.headers.set('Content-Security-Policy', `frame-ancestors ${sources.join(' ')}; object-src 'none'; base-uri 'none'`);
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

function denied(status: 404 | 503): Response {
  return new Response(status === 404 ? 'Not found' : 'Widget policy is temporarily unavailable.', {
    status,
    headers: {
      'Content-Security-Policy': "frame-ancestors 'none'; object-src 'none'; base-uri 'none'",
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

export const config = { matcher: ['/embed/:path*'] };
