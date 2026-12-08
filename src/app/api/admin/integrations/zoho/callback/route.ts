import { requireOperator } from '../../../../../../lib/security/operator-auth.ts';
import {
  getZohoOAuthConfig,
  getVaultEncryptionConfig,
  getDemoAgencyDatabaseConfig,
} from '../../../../../../lib/env.ts';
import { createCentralRegistryOAuthStateStore } from '../../../../../../lib/integrations/zoho/zoho-oauth.ts';
import {
  createZohoCallbackHandler,
  type ZohoCallbackDependencies,
} from '../../../../../../lib/api/admin-zoho-handlers.ts';

export function createAdminZohoCallbackRoute(dependencies: Partial<ZohoCallbackDependencies> = {}) {
  return createZohoCallbackHandler({
    requireOperator,
    getZohoConfig: getZohoOAuthConfig,
    getVaultConfig: getVaultEncryptionConfig,
    getDatabaseConfig: getDemoAgencyDatabaseConfig,
    getStateSecret: () => getZohoOAuthConfig().stateSecret,
    getStateStore: () => createCentralRegistryOAuthStateStore(),
    ...dependencies,
  });
}

export const GET = createAdminZohoCallbackRoute();
