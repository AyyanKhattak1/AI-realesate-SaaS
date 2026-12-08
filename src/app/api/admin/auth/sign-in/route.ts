import { createCentralRegistryAuthClient } from '../../../../../lib/supabase/central-registry-auth.ts';
import { getCentralRegistryAuthConfig } from '../../../../../lib/env.ts';
import { hasTrustedAdminOrigin, getOperatorLoginRedirect } from '../../../../../lib/security/operator-auth.ts';
import { createOperatorSignInHandler, type OperatorSignInDependencies } from '../../../../../lib/api/operator-sign-in-handler.ts';

export function createAdminSignInHandler(dependencies: Partial<OperatorSignInDependencies> = {}) {
  return createOperatorSignInHandler({
    hasTrustedOrigin: hasTrustedAdminOrigin,
    getAuthConfig: getCentralRegistryAuthConfig,
    createAuthClient: createCentralRegistryAuthClient,
    getLoginRedirect: getOperatorLoginRedirect,
    ...dependencies,
  });
}

export const POST = createAdminSignInHandler();

