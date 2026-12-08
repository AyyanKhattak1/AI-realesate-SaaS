import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { authorizeOperator, hasTrustedAdminOrigin, parseOperatorUserIds } from '../src/lib/security/operator-auth.ts';
import { isAppUrlValidForEnvironment, resetEnvCacheForTesting } from '../src/lib/env.ts';
import { createOperatorSignInHandler } from '../src/lib/api/operator-sign-in-handler.ts';
import { POST as adminSignInPost, createAdminSignInHandler } from '../src/app/api/admin/auth/sign-in/route.ts';

const ALLOWED_ID = '2c5d0a18-740e-4c0a-96ef-e4a4f56a9c20';
const OTHER_ID = '7eb93e8c-35c8-4510-8d34-047801d1b210';
let passed = 0;

// Deterministic in-memory synthetic test configuration for route and direct unit tests (no real secrets, no .env reading)
Object.assign(process.env, {
  NODE_ENV: 'test',
  APP_URL: 'http://localhost:3000',
  CENTRAL_REGISTRY_SUPABASE_URL: 'https://central.example.test',
  CENTRAL_REGISTRY_SUPABASE_ANON_KEY: 'test-anon-placeholder',
  UQABAI_OPERATOR_USER_IDS: ALLOWED_ID,
});
resetEnvCacheForTesting();

function check(name: string, action: () => void): void {
  action();
  passed++;
  process.stdout.write(`PASS ${name}\n`);
}

async function checkAsync(name: string, action: () => Promise<void>): Promise<void> {
  await action();
  passed++;
  process.stdout.write(`PASS ${name}\n`);
}

function testTrustedOriginInIsolatedProcess(options: {
  origin?: string | null;
  appUrl?: string;
  nodeEnv?: 'development' | 'production' | 'test';
  centralUrl?: string;
  anonKey?: string;
  operatorIds?: string;
}): boolean {
  const isOriginNull = options.origin === null || options.origin === undefined;
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    NODE_ENV: options.nodeEnv ?? 'development',
    APP_URL: options.appUrl ?? 'http://localhost:3000',
    CENTRAL_REGISTRY_SUPABASE_URL: options.centralUrl ?? 'https://central.example.test',
    CENTRAL_REGISTRY_SUPABASE_ANON_KEY: options.anonKey ?? 'test-anon-placeholder',
    UQABAI_OPERATOR_USER_IDS: options.operatorIds ?? ALLOWED_ID,
    TEST_ORIGIN: isOriginNull ? '' : (options.origin ?? ''),
    ORIGIN_IS_NULL: isOriginNull ? '1' : '0',
  };
  for (const [key, value] of Object.entries({
    CENTRAL_REGISTRY_SUPABASE_URL: options.centralUrl,
    CENTRAL_REGISTRY_SUPABASE_ANON_KEY: options.anonKey,
    UQABAI_OPERATOR_USER_IDS: options.operatorIds,
    APP_URL: options.appUrl,
  })) {
    if (value === undefined) continue;
    env[key] = value;
  }

  const child = spawnSync(process.execPath, [
    '--no-warnings',
    '--experimental-strip-types',
    '--experimental-loader', './scripts/server-only-test-loader.mjs',
    '--input-type=module',
    '-e', "import { hasTrustedAdminOrigin } from './src/lib/security/operator-auth.ts'; const o = process.env.ORIGIN_IS_NULL === '1' ? null : process.env.TEST_ORIGIN; process.stdout.write('RESULT=' + String(hasTrustedAdminOrigin(o)));",
  ], { cwd: process.cwd(), env, encoding: 'utf8', timeout: 10_000, maxBuffer: 1024 * 1024 });

  assert.equal(child.error, undefined, 'origin helper subprocess completed');
  assert.equal(child.status, 0, 'origin helper subprocess exited successfully');
  const result = child.stdout.trim().split('\n').at(-1);
  assert.ok(result === 'RESULT=true' || result === 'RESULT=false', 'origin helper returned a boolean marker');
  return result === 'RESULT=true';
}

function signInRequest(origin: string | null = 'https://admin.example.test'): Request {
  const headers: Record<string, string> = {
    'Content-Type': 'application/x-www-form-urlencoded',
  };
  if (origin !== null) {
    headers.Origin = origin;
  }
  return new Request('http://localhost:3000/api/admin/auth/sign-in', {
    method: 'POST',
    headers,
    body: new URLSearchParams({ email: 'operator@example.test' }),
  });
}

const allowlist = parseOperatorUserIds(` ${ALLOWED_ID.toUpperCase()},${ALLOWED_ID} `);

check('allowlist accepts and normalizes UUIDs', () => {
  assert.equal(allowlist.size, 1);
  assert.ok(allowlist.has(ALLOWED_ID));
});

check('malformed allowlist fails closed', () => {
  assert.throws(() => parseOperatorUserIds(`${ALLOWED_ID},not-a-uuid`));
  assert.throws(() => parseOperatorUserIds(''));
});

check('production accepts HTTPS APP_URL', () => {
  assert.equal(isAppUrlValidForEnvironment('production', 'https://admin.example.test'), true);
});

check('production rejects HTTP APP_URL including loopback', () => {
  assert.equal(isAppUrlValidForEnvironment('production', 'http://admin.example.test'), false);
  assert.equal(isAppUrlValidForEnvironment('production', 'http://localhost:3000'), false);
  assert.equal(isAppUrlValidForEnvironment('production', 'http://127.0.0.1:3000'), false);
});

check('development and test allow HTTP only on localhost or 127.0.0.1', () => {
  assert.equal(isAppUrlValidForEnvironment('development', 'http://localhost:3000'), true);
  assert.equal(isAppUrlValidForEnvironment('test', 'http://127.0.0.1:3000'), true);
  assert.equal(isAppUrlValidForEnvironment('development', 'http://admin.example.test'), false);
  assert.equal(isAppUrlValidForEnvironment('test', 'http://192.168.1.10:3000'), false);
});

check('malformed and non-HTTP(S) APP_URL values are rejected', () => {
  assert.equal(isAppUrlValidForEnvironment('production', 'not a URL'), false);
  assert.equal(isAppUrlValidForEnvironment('development', 'ftp://localhost:21'), false);
});

const originCases: Array<{ name: string; input: Parameters<typeof testTrustedOriginInIsolatedProcess>[0]; expected: boolean }> = [
  // 1. Exact localhost origin accepted
  { name: 'hasTrustedAdminOrigin accepts exact localhost origin', input: { origin: 'http://localhost:3000' }, expected: true },

  // 2. Different port rejected
  { name: 'hasTrustedAdminOrigin rejects a different port', input: { origin: 'http://localhost:3001' }, expected: false },
  { name: 'hasTrustedAdminOrigin rejects default port 80 when port 3000 is configured', input: { origin: 'http://localhost' }, expected: false },

  // 3. Different hostname rejected
  { name: 'hasTrustedAdminOrigin rejects a different hostname (127.0.0.1)', input: { origin: 'http://127.0.0.1:3000' }, expected: false },
  { name: 'hasTrustedAdminOrigin rejects an attacker hostname', input: { origin: 'http://attacker.example.test' }, expected: false },

  // 4. HTTP/HTTPS mismatch rejected
  { name: 'hasTrustedAdminOrigin rejects HTTP/HTTPS mismatch (HTTP origin vs HTTPS appUrl)', input: { origin: 'http://localhost:3000', appUrl: 'https://localhost:3000' }, expected: false },
  { name: 'hasTrustedAdminOrigin rejects HTTP/HTTPS mismatch (HTTPS origin vs HTTP appUrl)', input: { origin: 'https://localhost:3000', appUrl: 'http://localhost:3000' }, expected: false },

  // 5. Missing Origin rejected
  { name: 'hasTrustedAdminOrigin rejects missing Origin (undefined/omitted)', input: {}, expected: false },
  { name: 'hasTrustedAdminOrigin rejects missing Origin (explicit null)', input: { origin: null }, expected: false },
  { name: 'hasTrustedAdminOrigin rejects empty string Origin', input: { origin: '' }, expected: false },

  // 6. Malformed Origin rejected
  { name: 'hasTrustedAdminOrigin rejects malformed Origin', input: { origin: 'not-an-origin' }, expected: false },
  { name: 'hasTrustedAdminOrigin rejects Origin with trailing slash', input: { origin: 'http://localhost:3000/' }, expected: false },
  { name: 'hasTrustedAdminOrigin rejects Origin with path component', input: { origin: 'http://localhost:3000/admin' }, expected: false },
  { name: 'hasTrustedAdminOrigin rejects non-HTTP protocol origin (javascript:)', input: { origin: 'javascript:void(0)' }, expected: false },

  // 7. Missing required Auth configuration rejected safely
  { name: 'hasTrustedAdminOrigin rejects missing Central Registry URL safely', input: { origin: 'http://localhost:3000', centralUrl: '' }, expected: false },
  { name: 'hasTrustedAdminOrigin rejects missing anon key safely', input: { origin: 'http://localhost:3000', anonKey: '' }, expected: false },
  { name: 'hasTrustedAdminOrigin rejects missing operator allowlist safely', input: { origin: 'http://localhost:3000', operatorIds: '   ' }, expected: false },
  { name: 'hasTrustedAdminOrigin rejects completely unconfigured Auth safely', input: { origin: 'http://localhost:3000', centralUrl: '', anonKey: '', operatorIds: '   ' }, expected: false },

  // 8. Invalid APP_URL rejected safely
  { name: 'hasTrustedAdminOrigin rejects invalid production APP_URL safely', input: { origin: 'http://localhost:3000', appUrl: 'http://localhost:3000', nodeEnv: 'production' }, expected: false },
  { name: 'hasTrustedAdminOrigin rejects malformed APP_URL safely', input: { origin: 'http://localhost:3000', appUrl: 'not a valid url' }, expected: false },
  { name: 'hasTrustedAdminOrigin rejects non-HTTP(S) APP_URL safely', input: { origin: 'http://localhost:3000', appUrl: 'ftp://localhost:3000' }, expected: false },

  // Parsing check
  { name: 'malformed nonblank allowlist is not mistaken for this Origin-gate 403', input: { origin: 'http://localhost:3000', operatorIds: 'not-a-uuid' }, expected: true },
];

for (const testCase of originCases) {
  check(testCase.name, () => {
    assert.equal(testTrustedOriginInIsolatedProcess(testCase.input), testCase.expected);
  });
}

// In-process direct unit checks for hasTrustedAdminOrigin
check('hasTrustedAdminOrigin direct: exact localhost origin accepted', () => {
  assert.equal(hasTrustedAdminOrigin('http://localhost:3000'), true);
});

check('hasTrustedAdminOrigin direct: different port rejected', () => {
  assert.equal(hasTrustedAdminOrigin('http://localhost:3001'), false);
  assert.equal(hasTrustedAdminOrigin('http://localhost:80'), false);
});

check('hasTrustedAdminOrigin direct: different hostname rejected', () => {
  assert.equal(hasTrustedAdminOrigin('http://127.0.0.1:3000'), false);
  assert.equal(hasTrustedAdminOrigin('http://attacker.example.test'), false);
});

check('hasTrustedAdminOrigin direct: HTTP/HTTPS mismatch rejected', () => {
  assert.equal(hasTrustedAdminOrigin('https://localhost:3000'), false);
});

check('hasTrustedAdminOrigin direct: missing Origin rejected', () => {
  assert.equal(hasTrustedAdminOrigin(null), false);
  assert.equal(hasTrustedAdminOrigin(''), false);
});

check('hasTrustedAdminOrigin direct: malformed Origin rejected', () => {
  assert.equal(hasTrustedAdminOrigin('not-an-origin'), false);
  assert.equal(hasTrustedAdminOrigin('http://localhost:3000/'), false);
  assert.equal(hasTrustedAdminOrigin('http://localhost:3000/admin'), false);
  assert.equal(hasTrustedAdminOrigin('javascript:void(0)'), false);
});

// Production route POST direct execution tests
await checkAsync('admin sign-in route POST: untrusted Origin returns HTTP 403 with generic response', async () => {
  const response = await adminSignInPost(signInRequest('https://untrusted-attacker.example.test'));
  assert.equal(response.status, 403);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.text();
  assert.equal(body, JSON.stringify({ error: 'Request could not be verified.' }));
  // Proves the 403 response remains generic and reveals no configuration details
  assert.equal(body.includes('config'), false);
  assert.equal(body.includes('secret'), false);
  assert.equal(body.includes('supabase'), false);
  assert.equal(body.includes('http'), false);
});

await checkAsync('admin sign-in route POST: missing Origin header returns HTTP 403', async () => {
  const response = await adminSignInPost(signInRequest(null));
  assert.equal(response.status, 403);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.text();
  assert.equal(body, JSON.stringify({ error: 'Request could not be verified.' }));
});

await checkAsync('admin sign-in route POST: malformed Origin header returns HTTP 403', async () => {
  const response = await adminSignInPost(signInRequest('not-an-origin'));
  assert.equal(response.status, 403);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.text();
  assert.equal(body, JSON.stringify({ error: 'Request could not be verified.' }));
});

await checkAsync('admin sign-in route POST: different port returns HTTP 403', async () => {
  const response = await adminSignInPost(signInRequest('http://localhost:3001'));
  assert.equal(response.status, 403);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.text();
  assert.equal(body, JSON.stringify({ error: 'Request could not be verified.' }));
});

// Route-level handler tests with mocked dependencies
await checkAsync('route-level: untrusted Origin returns HTTP 403 before invoking Auth client', async () => {
  let authCalls = 0;
  const handler = createAdminSignInHandler({
    createAuthClient: async () => {
      authCalls++;
      throw new Error('Supabase client must not be contacted for untrusted origin');
    },
  });
  const response = await handler(signInRequest('https://evil.attacker.test'));
  assert.equal(response.status, 403);
  assert.equal(authCalls, 0);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.text();
  assert.equal(body, JSON.stringify({ error: 'Request could not be verified.' }));
  assert.equal(body.includes('config'), false);
  assert.equal(body.includes('secret'), false);
  assert.equal(body.includes('supabase'), false);
});

await checkAsync('route-level: trusted Origin proceeds to Auth flow with mocked client', async () => {
  let authCalls = 0;
  let receivedPayload: { email: string; options: { shouldCreateUser: false; emailRedirectTo: string } } | undefined;
  const handler = createAdminSignInHandler({
    createAuthClient: async () => ({
      auth: {
        signInWithOtp: async (input) => {
          authCalls++;
          receivedPayload = input;
          return { error: null };
        },
      },
    }),
  });
  const response = await handler(signInRequest('http://localhost:3000'));
  assert.equal(response.status, 303);
  assert.equal(authCalls, 1);
  const location = response.headers.get('location');
  assert.ok(location);
  assert.equal(new URL(location).pathname, '/admin/login');
  assert.deepEqual(receivedPayload, {
    email: 'operator@example.test',
    options: {
      shouldCreateUser: false,
      emailRedirectTo: 'http://localhost:3000/api/admin/auth/callback',
    },
  });
});

await checkAsync('route-level: 403 response remains generic when Auth configuration throws sensitive error', async () => {
  let authCalls = 0;
  const handler = createAdminSignInHandler({
    hasTrustedOrigin: () => {
      throw new Error('DATABASE_PASSWORD_LEAK: sensitive-db-secret at connection string');
    },
    createAuthClient: async () => {
      authCalls++;
      throw new Error('Supabase client must not be contacted');
    },
  });
  const response = await handler(signInRequest('https://attacker.example.test'));
  assert.equal(response.status, 403);
  assert.equal(authCalls, 0);
  const body = await response.text();
  assert.equal(body, JSON.stringify({ error: 'Request could not be verified.' }));
  assert.equal(body.includes('DATABASE_PASSWORD_LEAK'), false);
  assert.equal(body.includes('sensitive-db-secret'), false);
});

await checkAsync('sign-in handler returns a generic 403 before invoking Auth for untrusted Origin', async () => {
  let authCalls = 0;
  const handler = createOperatorSignInHandler({
    hasTrustedOrigin: () => false,
    getAuthConfig: () => { throw new Error('configuration detail must not be used'); },
    createAuthClient: async () => { authCalls++; throw new Error('Auth must not be called'); },
    getLoginRedirect: () => new URL('https://admin.example.test/admin/login?requested=1'),
  });
  const response = await handler(signInRequest('https://attacker.example.test'));
  const body = await response.text();
  assert.equal(response.status, 403);
  assert.equal(body, JSON.stringify({ error: 'Request could not be verified.' }));
  assert.equal(authCalls, 0);
  assert.ok(!body.includes('configuration') && !body.includes('secret'));
});

await checkAsync('sign-in handler proceeds to mocked Auth for trusted Origin', async () => {
  let authCalls = 0;
  let received: { email: string; options: { shouldCreateUser: false; emailRedirectTo: string } } | undefined;
  const handler = createOperatorSignInHandler({
    hasTrustedOrigin: (origin) => origin === 'https://admin.example.test',
    getAuthConfig: () => ({ appUrl: 'https://admin.example.test' }),
    createAuthClient: async () => ({
      auth: {
        signInWithOtp: async (input) => {
          authCalls++;
          received = input;
          return { error: null };
        },
      },
    }),
    getLoginRedirect: (path) => new URL(path, 'https://admin.example.test'),
  });
  const response = await handler(signInRequest());
  assert.equal(response.status, 303);
  assert.equal(new URL(response.headers.get('location') ?? '').pathname, '/admin/login');
  assert.equal(authCalls, 1);
  assert.equal(received?.email, 'operator@example.test');
  assert.equal(received?.options.shouldCreateUser, false);
  assert.equal(received?.options.emailRedirectTo, 'https://admin.example.test/api/admin/auth/callback');
});

await checkAsync('Auth error preserves the same generic sign-in response', async () => {
  const handler = createOperatorSignInHandler({
    hasTrustedOrigin: () => true,
    getAuthConfig: () => ({ appUrl: 'https://admin.example.test' }),
    createAuthClient: async () => ({ auth: { signInWithOtp: async () => ({ error: new Error('synthetic Auth failure') }) } }),
    getLoginRedirect: (path) => new URL(path, 'https://admin.example.test'),
  });
  const response = await handler(signInRequest());
  assert.equal(response.status, 303);
  assert.equal(new URL(response.headers.get('location') ?? '').search, '?requested=1');
});

await checkAsync('allowlisted verified Auth user is authorized', async () => {
  const result = await authorizeOperator(async () => ({
    data: { user: { id: ALLOWED_ID.toUpperCase(), email: 'operator@example.test' } },
    error: null,
  }), allowlist);
  assert.deepEqual(result, {
    authorized: true,
    operator: { id: ALLOWED_ID, email: 'operator@example.test' },
  });
});

await checkAsync('missing Auth user is unauthorized', async () => {
  const result = await authorizeOperator(async () => ({ data: { user: null }, error: null }), allowlist);
  assert.deepEqual(result, { authorized: false, reason: 'unauthenticated' });
});

await checkAsync('unallowlisted user metadata cannot grant operator access', async () => {
  const getUser = async () => ({
    data: { user: Object.assign({ id: OTHER_ID }, { user_metadata: { role: 'operator' } }) },
    error: null,
  });
  const result = await authorizeOperator(getUser, allowlist);
  assert.deepEqual(result, { authorized: false, reason: 'forbidden' });
});

await checkAsync('malformed identity from Auth is rejected', async () => {
  const result = await authorizeOperator(async () => ({ data: { user: { id: 'not-a-uuid' } }, error: null }), allowlist);
  assert.deepEqual(result, { authorized: false, reason: 'unauthenticated' });
});

await checkAsync('invalid session Auth response is unauthorized', async () => {
  const result = await authorizeOperator(async () => ({
    data: { user: null },
    error: Object.assign(new Error('synthetic invalid session'), { status: 401 }),
  }), allowlist);
  assert.deepEqual(result, { authorized: false, reason: 'unauthenticated' });
});

await checkAsync('Auth service errors fail closed as unavailable', async () => {
  const result = await authorizeOperator(async () => ({
    data: { user: null },
    error: Object.assign(new Error('synthetic Auth outage'), { status: 503 }),
  }), allowlist);
  assert.deepEqual(result, { authorized: false, reason: 'unavailable' });
});

await checkAsync('thrown Auth/network errors fail closed as unavailable', async () => {
  const result = await authorizeOperator(async () => { throw new Error('synthetic network failure'); }, allowlist);
  assert.deepEqual(result, { authorized: false, reason: 'unavailable' });
});

process.stdout.write(`\n${passed} operator-auth checks passed.\n`);
