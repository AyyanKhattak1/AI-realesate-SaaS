import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const TEST_AGENCY_ID = '512c232b-82c6-4717-bb10-151ce552f3ee';
const TEST_TOKEN = 'agency-a-public-embed-token';
const TEST_CONFIG = {
  agencyId: TEST_AGENCY_ID,
  embedToken: TEST_TOKEN,
  verifiedDomains: ['agency-a.example.com'],
  status: 'active' as const,
  rateLimitRpm: 60,
  monthlyMessageQuota: 1000,
  slug: 'agency-a',
  name: 'Agency A',
  timezone: 'Europe/London',
};

const envKeys = [
  'AGENCY_DEPLOYMENT_AGENCY_ID', 'AGENCY_DEPLOYMENT_EMBED_TOKEN',
  'AGENCY_DEPLOYMENT_VERIFIED_DOMAINS_JSON', 'AGENCY_DEPLOYMENT_STATUS',
  'AGENCY_DEPLOYMENT_RATE_LIMIT_RPM', 'AGENCY_DEPLOYMENT_MONTHLY_MESSAGE_QUOTA',
  'AGENCY_DEPLOYMENT_SLUG', 'AGENCY_DEPLOYMENT_NAME', 'AGENCY_DEPLOYMENT_TIMEZONE',
  'AGENCY_DEPLOYMENT_SUPABASE_URL', 'AGENCY_DEPLOYMENT_SUPABASE_SERVICE_ROLE_KEY',
];

async function withDeploymentEnv<T>(overrides: Partial<Record<(typeof envKeys)[number], string>>, run: () => Promise<T>): Promise<T> {
  const original = new Map(envKeys.map((key) => [key, process.env[key]]));
  for (const key of envKeys) delete process.env[key];
  Object.assign(process.env, {
    AGENCY_DEPLOYMENT_AGENCY_ID: TEST_AGENCY_ID,
    AGENCY_DEPLOYMENT_EMBED_TOKEN: TEST_TOKEN,
    AGENCY_DEPLOYMENT_VERIFIED_DOMAINS_JSON: '["agency-a.example.com"]',
    AGENCY_DEPLOYMENT_STATUS: 'active',
    AGENCY_DEPLOYMENT_RATE_LIMIT_RPM: '60',
    AGENCY_DEPLOYMENT_MONTHLY_MESSAGE_QUOTA: '1000',
    AGENCY_DEPLOYMENT_SLUG: 'agency-a',
    AGENCY_DEPLOYMENT_NAME: 'Agency A',
    AGENCY_DEPLOYMENT_TIMEZONE: 'Europe/London',
    AGENCY_DEPLOYMENT_SUPABASE_URL: 'https://abcdefghijklmnopqrst.supabase.co',
    AGENCY_DEPLOYMENT_SUPABASE_SERVICE_ROLE_KEY: 'test-deployment-service-role-key',
    ...overrides,
  });
  const { resetEnvCacheForTesting } = await import('../src/lib/env.ts');
  resetEnvCacheForTesting();
  try { return await run(); }
  finally {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetEnvCacheForTesting();
  }
}

let passed = 0;
let failed = 0;
async function test(name: string, run: () => Promise<void> | void): Promise<void> {
  try { await run(); console.log(`✓ ${name}`); passed++; }
  catch (error) { console.error(`✗ ${name}`); console.error(error); failed++; }
}

void (async () => {
  const { DeploymentPinnedTenantResolver } = await import('../src/modules/tenant/deployment-pinned-tenant-resolver.ts');
  const { DeploymentPinnedConnectionFactory } = await import('../src/modules/tenant/deployment-pinned-connection-factory.ts');
  const { getAgencyDeploymentTenantConfig, getAgencyDeploymentDatabaseConfig } = await import('../src/lib/env.ts');
  const { evaluateEmbedPolicy } = await import('../src/lib/security/embed-policy-gate.ts');

  await test('resolves only the configured active agency after exact token and origin validation', async () => {
    const resolver = new DeploymentPinnedTenantResolver(TEST_CONFIG);
    const result = await resolver.resolveTenant({ embedToken: TEST_TOKEN, origin: 'https://agency-a.example.com' });
    assert.equal(result.success, true);
    if (!result.success) return;
    assert.equal(result.context.agency.id, TEST_AGENCY_ID);
    assert.equal(result.context.agency.status, 'active');
    assert.equal(result.context.agency.monthlyMessageQuota, 1000);
    assert.deepEqual(result.context.agency.verifiedDomains, ['agency-a.example.com']);
  });

  await test('visitor-supplied agency selectors cannot change the configured agency', async () => {
    const resolver = new DeploymentPinnedTenantResolver(TEST_CONFIG);
    const result = await resolver.resolveTenant({
      embedToken: TEST_TOKEN,
      origin: 'https://agency-a.example.com',
      agencyId: '10000000-0000-4000-8000-000000000002',
      headers: { 'x-agency-id': '10000000-0000-4000-8000-000000000002' },
      cookies: { agencyId: '10000000-0000-4000-8000-000000000002' },
    } as unknown as Parameters<typeof resolver.resolveTenant>[0]);
    assert.equal(result.success, true);
    if (result.success) assert.equal(result.context.agency.id, TEST_AGENCY_ID);
    const wrongToken = await resolver.resolveTenant({ embedToken: 'agency-b-public-embed-token', origin: 'https://agency-a.example.com' });
    assert.deepEqual(wrongToken, { success: false, code: 'TOKEN_INVALID', message: 'Agency not found or invalid embed token.' });
  });

  await test('rejects unverified origins and inactive deployment configuration', async () => {
    const active = new DeploymentPinnedTenantResolver(TEST_CONFIG);
    assert.equal((await active.resolveTenant({ embedToken: TEST_TOKEN, origin: 'https://attacker.example' })).success, false);
    const inactive = new DeploymentPinnedTenantResolver({ ...TEST_CONFIG, status: 'suspended' });
    assert.equal((await inactive.resolveTenant({ embedToken: TEST_TOKEN, origin: 'https://agency-a.example.com' })).success, false);
  });

  await test('proxy framing policy remains token-specific and emits only explicit HTTPS ancestors', async () => {
    const resolver = new DeploymentPinnedTenantResolver(TEST_CONFIG);
    const events: unknown[] = [];
    const allowed = await evaluateEmbedPolicy(TEST_TOKEN, resolver, (event) => events.push(event));
    assert.deepEqual(allowed, { allowed: true, frameAncestorSources: ['https://agency-a.example.com'] });
    const denied = await evaluateEmbedPolicy('agency-b-public-embed-token', resolver, (event) => events.push(event));
    assert.deepEqual(denied, { allowed: false, status: 404 });
    assert.equal(events.length, 1);
  });

  await test('fixed connection factory refuses any different agency and creates fresh scoped clients', async () => {
    const database = { supabaseUrl: 'https://abcdefghijklmnopqrst.supabase.co', serviceRoleKey: 'service-role-key-test-only' };
    let clients = 0;
    const factory = new DeploymentPinnedConnectionFactory(TEST_AGENCY_ID, database, () => {
      clients++;
      return { from: (() => undefined) as never, rpc: (() => undefined) as never };
    });
    const resolver = new DeploymentPinnedTenantResolver(TEST_CONFIG);
    const resolution = await resolver.resolveTenant({ embedToken: TEST_TOKEN, origin: 'https://agency-a.example.com' });
    assert.equal(resolution.success, true);
    if (!resolution.success) return;
    const first = await factory.getDatabaseClient(resolution.context);
    const second = await factory.getDatabaseClient(resolution.context);
    assert.equal(first.agencyId, TEST_AGENCY_ID);
    assert.equal(second.agencyId, TEST_AGENCY_ID);
    assert.equal(clients, 2);
    await assert.rejects(() => factory.getDatabaseClient({ ...resolution.context, agency: { ...resolution.context.agency, id: '10000000-0000-4000-8000-000000000002' } }));
  });

  await test('missing and malformed deployment settings fail closed; valid config parses', async () => {
    await withDeploymentEnv({ AGENCY_DEPLOYMENT_AGENCY_ID: '' }, async () => {
      assert.throws(() => getAgencyDeploymentTenantConfig(), /Invalid server environment variables/);
    });
    await withDeploymentEnv({ AGENCY_DEPLOYMENT_VERIFIED_DOMAINS_JSON: '{bad' }, async () => {
      assert.throws(() => getAgencyDeploymentTenantConfig(), /Agency deployment configuration is unavailable or invalid/);
    });
    await withDeploymentEnv({ AGENCY_DEPLOYMENT_SUPABASE_URL: 'http://abcdefghijklmnopqrst.supabase.co' }, async () => {
      assert.throws(() => getAgencyDeploymentDatabaseConfig(), /Invalid server environment variables/);
    });
    await withDeploymentEnv({}, async () => {
      assert.equal(getAgencyDeploymentTenantConfig().agencyId, TEST_AGENCY_ID);
      assert.equal(getAgencyDeploymentDatabaseConfig().supabaseUrl, 'https://abcdefghijklmnopqrst.supabase.co');
    });
  });

  await test('production runtime, proxy, and request handlers contain no Registry routing calls', () => {
    const runtime = readFileSync('src/lib/runtime/production-runtime.ts', 'utf8');
    const proxy = readFileSync('src/proxy.ts', 'utf8');
    const homepage = readFileSync('src/app/page.tsx', 'utf8');
    assert.doesNotMatch(runtime, /CentralRegistryTenantRepository|CentralRegistryTenantCredentialResolver|RegistryTenantResolver|getCentralRegistryDatabaseConfig/);
    assert.doesNotMatch(proxy, /CentralRegistryTenantRepository|RegistryTenantResolver/);
    assert.match(homepage, /getAgencyDeploymentTenantConfig/);
    assert.match(homepage, /<ChatWidget embedToken=\{deployment\.embedToken\}/);
    assert.doesNotMatch(homepage, /api\/demo|uqabai-demo-agency|createDemoFetch/);
    assert.doesNotMatch(homepage, /AGENCY_DEPLOYMENT_SUPABASE_SERVICE_ROLE_KEY|serviceRoleKey/);
    for (const file of [
      'src/lib/api/production-session-init-handler.ts',
      'src/lib/api/production-session-restore-handler.ts',
      'src/lib/api/production-chat-handler.ts',
      'src/lib/api/production-lead-contact-handler.ts',
      'src/lib/api/widget-origin-assertion-handler.ts',
    ]) {
      assert.match(readFileSync(file, 'utf8'), /tenantResolver\.resolveTenant/);
    }
  });

  console.log(`\nResults: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
})();
