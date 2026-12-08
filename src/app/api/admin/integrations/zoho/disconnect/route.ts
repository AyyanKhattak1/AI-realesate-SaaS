import { requireOperator, hasTrustedAdminOrigin } from '../../../../../../lib/security/operator-auth.ts';
import { getDemoAgencyDatabaseConfig, getVaultEncryptionConfig } from '../../../../../../lib/env.ts';
import {
  createZohoDisconnectHandler,
  type ZohoDisconnectDependencies,
} from '../../../../../../lib/api/admin-zoho-handlers.ts';

export function createAdminZohoDisconnectRoute(dependencies: Partial<ZohoDisconnectDependencies> = {}) {
  return createZohoDisconnectHandler({
    requireOperator,
    hasTrustedOrigin: hasTrustedAdminOrigin,
    getDatabaseConfig: getDemoAgencyDatabaseConfig,
    getVaultConfig: getVaultEncryptionConfig,
    ...dependencies,
  });
}

export const POST = createAdminZohoDisconnectRoute();
