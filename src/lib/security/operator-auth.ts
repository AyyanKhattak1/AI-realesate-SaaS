import 'server-only';

import { getCentralRegistryAuthConfig, getServerEnv } from '../env.ts';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface OperatorIdentity {
  id: string;
  email: string | null;
}

export type OperatorAuthorization =
  | { authorized: true; operator: OperatorIdentity }
  | { authorized: false; reason: 'unauthenticated' | 'forbidden' | 'unavailable' };

interface AuthUserLookupResult {
  data: { user: { id: string; email?: string | null } | null };
  error: unknown;
}

/** Parses only explicit UUIDs. Malformed allowlist configuration fails closed. */
export function parseOperatorUserIds(value: string): ReadonlySet<string> {
  const entries = value.split(',').map((entry) => entry.trim());
  if (entries.length === 0 || entries.some((entry) => !UUID_PATTERN.test(entry))) {
    throw new Error('Operator allowlist configuration is invalid.');
  }
  return new Set(entries.map((entry) => entry.toLowerCase()));
}

function authErrorStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('status' in error)) return undefined;
  const status = error.status;
  return typeof status === 'number' ? status : undefined;
}

/** Verifies the signed-in identity via Auth and authorizes only an exact allowlisted UUID. */
export async function authorizeOperator(
  getUser: () => Promise<AuthUserLookupResult>,
  allowlistedIds: ReadonlySet<string>
): Promise<OperatorAuthorization> {
  if (allowlistedIds.size === 0) return { authorized: false, reason: 'unavailable' };

  let result: AuthUserLookupResult;
  try {
    result = await getUser();
  } catch {
    return { authorized: false, reason: 'unavailable' };
  }

  if (result.error) {
    const status = authErrorStatus(result.error);
    return status === 400 || status === 401
      ? { authorized: false, reason: 'unauthenticated' }
      : { authorized: false, reason: 'unavailable' };
  }

  const user = result.data?.user;
  if (!user || !UUID_PATTERN.test(user.id)) {
    return { authorized: false, reason: 'unauthenticated' };
  }

  const normalizedId = user.id.toLowerCase();
  if (!allowlistedIds.has(normalizedId)) {
    return { authorized: false, reason: 'forbidden' };
  }

  return { authorized: true, operator: { id: normalizedId, email: user.email ?? null } };
}

/** Request-level authorization. Every protected page or API handler must call this itself. */
export async function requireOperator(): Promise<OperatorAuthorization> {
  try {
    const config = getCentralRegistryAuthConfig();
    const allowlist = parseOperatorUserIds(config.operatorUserIds);
    const authClient = await (await import('../supabase/central-registry-auth.ts')).createCentralRegistryAuthClient();
    return await authorizeOperator(() => authClient.auth.getUser(), allowlist);
  } catch {
    return { authorized: false, reason: 'unavailable' };
  }
}

/** Exact canonical-origin check used for browser-originated admin mutations. */
export function hasTrustedAdminOrigin(origin: string | null): boolean {
  if (!origin) return false;
  try {
    return new URL(origin).origin === getCentralRegistryAuthConfig().appUrl && origin === new URL(origin).origin;
  } catch {
    return false;
  }
}

export function getOperatorLoginRedirect(path = '/admin/login'): URL {
  return new URL(path, getServerEnv().APP_URL);
}

