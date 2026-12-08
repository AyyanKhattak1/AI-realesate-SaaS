import { requireOperator } from '../../../../../../lib/security/operator-auth.ts';
import { getZohoOAuthConfig } from '../../../../../../lib/env.ts';
import { createCentralRegistryOAuthStateStore } from '../../../../../../lib/integrations/zoho/zoho-oauth.ts';
import {
  createZohoAuthorizeHandler,
  type ZohoAuthorizeDependencies,
} from '../../../../../../lib/api/admin-zoho-handlers.ts';

export function createAdminZohoAuthorizeRoute(dependencies: Partial<ZohoAuthorizeDependencies> = {}) {
  return createZohoAuthorizeHandler({
    requireOperator,
    getZohoConfig: getZohoOAuthConfig,
    getStateSecret: () => getZohoOAuthConfig().stateSecret,
    getStateStore: () => createCentralRegistryOAuthStateStore(),
    ...dependencies,
  });
}

export const GET = createAdminZohoAuthorizeRoute();
