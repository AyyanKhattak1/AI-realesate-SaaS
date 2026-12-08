import { requireOperator } from '../../../../../../lib/security/operator-auth.ts';
import { getDemoAgencyDatabaseConfig } from '../../../../../../lib/env.ts';
import {
  createZohoStatusHandler,
  type ZohoStatusDependencies,
} from '../../../../../../lib/api/admin-zoho-handlers.ts';

export function createAdminZohoStatusRoute(dependencies: Partial<ZohoStatusDependencies> = {}) {
  return createZohoStatusHandler({
    requireOperator,
    getDatabaseConfig: getDemoAgencyDatabaseConfig,
    ...dependencies,
  });
}

export const GET = createAdminZohoStatusRoute();

