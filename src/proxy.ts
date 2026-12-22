import { NextResponse, type NextRequest } from 'next/server';
import { createDeploymentPinnedTenantResolver } from './modules/tenant/deployment-pinned-tenant-resolver.ts';
import { getAgencyDeploymentDatabaseConfig } from './lib/env.ts';
import { embedTokenSchema } from './lib/validation/api.ts';
import { createEmbedPolicyDeniedResponse, evaluateEmbedPolicy, logEmbedPolicyDiagnostic } from './lib/security/embed-policy-gate.ts';

/** Apply a token-specific framing policy before the hosted widget document renders. */
export async function proxy(request: NextRequest): Promise<Response> {
  const match = /^\/embed\/([^/]+)\/?$/.exec(request.nextUrl.pathname);
  if (!match) return NextResponse.next();

  let rawToken: string;
  try { rawToken = decodeURIComponent(match[1]); } catch { return createEmbedPolicyDeniedResponse(404); }
  const token = embedTokenSchema.safeParse(rawToken);
  if (!token.success) return createEmbedPolicyDeniedResponse(404);

  // Next Proxy runs separately from route rendering; construct a small resolver
  // from validated deployment config per invocation and perform no Registry I/O.
  let resolver;
  try {
    getAgencyDeploymentDatabaseConfig();
    resolver = createDeploymentPinnedTenantResolver();
  } catch {
    logEmbedPolicyDiagnostic({ correlationId: 'invalid-config', reason: 'deployment_configuration_invalid' });
    return createEmbedPolicyDeniedResponse(503);
  }
  const decision = await evaluateEmbedPolicy(token.data, resolver, logEmbedPolicyDiagnostic);
  if (!decision.allowed) return createEmbedPolicyDeniedResponse(decision.status);

  const response = NextResponse.next();
  response.headers.set('Content-Security-Policy', `frame-ancestors ${decision.frameAncestorSources.join(' ')}; object-src 'none'; base-uri 'none'`);
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

export const config = { matcher: ['/embed/:path*'] };
