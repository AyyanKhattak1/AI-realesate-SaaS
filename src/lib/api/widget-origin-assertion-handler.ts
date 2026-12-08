import 'server-only';

import { z } from 'zod';
import type { ITenantResolver } from '../../types/tenant.ts';
import type { SessionSigningConfig } from '../env.ts';
import { getServerEnv, getSessionSigningConfig } from '../env.ts';
import { parseCanonicalOrigin } from '../security/cors.ts';
import { readBoundedJson } from '../security/body-reader.ts';
import { createWidgetOriginAssertion } from '../security/widget-origin-assertion.ts';
import { embedTokenSchema } from '../validation/api.ts';
import { getProductionInfrastructure } from '../runtime/production-runtime.ts';

const requestSchema = z.object({
  embedToken: embedTokenSchema,
  parentOrigin: z.string().min(1).max(512),
}).strict();

export interface WidgetOriginAssertionHandlerDependencies {
  tenantResolver?: ITenantResolver;
  signingConfig?: SessionSigningConfig;
  hostedWidgetOrigin?: string;
  now?: () => number;
}

/** Issues the origin assertion only to same-origin iframe code, after token/domain resolution. */
export function createWidgetOriginAssertionHandler(deps: WidgetOriginAssertionHandlerDependencies = {}) {
  return async function POST(request: Request): Promise<Response> {
    const fail = (status: number, message: string) => Response.json({ success: false, error: message }, {
      status,
      headers: { 'Cache-Control': 'no-store', 'Vary': 'Origin' },
    });

    const actualOrigin = parseCanonicalOrigin(request.headers.get('origin'));
    let hostedWidgetOrigin: string;
    let signingConfig: SessionSigningConfig;
    let tenantResolver: ITenantResolver;
    try {
      hostedWidgetOrigin = deps.hostedWidgetOrigin ?? new URL(getServerEnv().APP_URL).origin;
      signingConfig = deps.signingConfig ?? getSessionSigningConfig();
      tenantResolver = deps.tenantResolver ?? getProductionInfrastructure().tenantResolver;
    } catch {
      return fail(503, 'Widget origin verification is unavailable.');
    }
    const hosted = parseCanonicalOrigin(hostedWidgetOrigin);
    if (!actualOrigin.isValid || !actualOrigin.canonicalOrigin || !hosted.isValid ||
        actualOrigin.canonicalOrigin !== hosted.canonicalOrigin) {
      return fail(403, 'Widget origin verification failed.');
    }

    let rawBody: unknown;
    try { rawBody = await readBoundedJson<unknown>(request, 8192); }
    catch { return fail(400, 'Invalid widget origin request.'); }
    const parsed = requestSchema.safeParse(rawBody);
    if (!parsed.success) return fail(400, 'Invalid widget origin request.');
    const parentOrigin = parseCanonicalOrigin(parsed.data.parentOrigin);
    if (!parentOrigin.isValid || !parentOrigin.canonicalOrigin || parentOrigin.canonicalOrigin !== parsed.data.parentOrigin) {
      return fail(403, 'Parent origin verification failed.');
    }

    const tenant = await tenantResolver.resolveTenant({
      embedToken: parsed.data.embedToken,
      origin: parentOrigin.canonicalOrigin,
    });
    if (!tenant.success) {
      return fail(tenant.code === 'REGISTRY_UNAVAILABLE' ? 503 : 403, 'Parent origin is not verified for this widget.');
    }

    try {
      const assertion = createWidgetOriginAssertion(parsed.data.embedToken, parentOrigin.canonicalOrigin, signingConfig, deps.now?.());
      return Response.json({ success: true, assertion }, {
        headers: { 'Cache-Control': 'no-store', 'Vary': 'Origin' },
      });
    } catch {
      return fail(503, 'Widget origin verification is unavailable.');
    }
  };
}
