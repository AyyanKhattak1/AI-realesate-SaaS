import { NextResponse, type NextRequest } from 'next/server';
import { CentralRegistryTenantRepository } from './modules/tenant/central-registry-tenant-repository.ts';
import { RegistryTenantResolver } from './modules/tenant/registry-tenant-resolver.ts';
import { embedTokenSchema } from './lib/validation/api.ts';
import { createEmbedPolicyDeniedResponse, evaluateEmbedPolicy, logEmbedPolicyDiagnostic } from './lib/security/embed-policy-gate.ts';

const resolver = new RegistryTenantResolver({ repository: new CentralRegistryTenantRepository() });

/** Apply a token-specific framing policy before the hosted widget document renders. */
export async function proxy(request: NextRequest): Promise<Response> {
  const match = /^\/embed\/([^/]+)\/?$/.exec(request.nextUrl.pathname);
  if (!match) return NextResponse.next();

  let rawToken: string;
  try { rawToken = decodeURIComponent(match[1]); } catch { return createEmbedPolicyDeniedResponse(404); }
  const token = embedTokenSchema.safeParse(rawToken);
  if (!token.success) return createEmbedPolicyDeniedResponse(404);

  const decision = await evaluateEmbedPolicy(token.data, resolver, logEmbedPolicyDiagnostic);
  if (!decision.allowed) return createEmbedPolicyDeniedResponse(decision.status);

  const response = NextResponse.next();
  response.headers.set('Content-Security-Policy', `frame-ancestors ${decision.frameAncestorSources.join(' ')}; object-src 'none'; base-uri 'none'`);
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

export const config = { matcher: ['/embed/:path*'] };
