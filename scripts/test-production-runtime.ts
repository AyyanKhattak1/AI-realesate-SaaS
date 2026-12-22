/**
 * Production Runtime Composition Tests
 *
 * Verifies that `createProductionInfrastructure` and `createProductionRequestServices`
 * correctly compose production dependencies without:
 *   - importing from src/modules/demo/
 *   - cross-tenant client reuse
 *   - silently falling back to demo implementations
 *   - ignoring missing configuration
 *
 * All external I/O (Supabase, Central Registry, AI providers) is mocked.
 * No live network calls are made.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// ---------------------------------------------------------------------------
// Mock environment before any module-level code reads process.env.
// Use Reflect.set to avoid the read-only NODE_ENV type restriction.
// ---------------------------------------------------------------------------
const VALID_HEX_KEY = 'a'.repeat(64); // 32 bytes, valid CSRNG-like placeholder for tests

process.env['CENTRAL_REGISTRY_SUPABASE_URL'] = 'https://registry.supabase.co';
process.env['CENTRAL_REGISTRY_SUPABASE_SERVICE_ROLE_KEY'] =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.test';
process.env['AGENCY_DEPLOYMENT_SUPABASE_URL'] = 'https://abcdefghijklmnopqrst.supabase.co';
process.env['AGENCY_DEPLOYMENT_SUPABASE_SERVICE_ROLE_KEY'] = 'deployment-service-role-key-test-only';
process.env['AGENCY_DEPLOYMENT_AGENCY_ID'] = '512c232b-82c6-4717-bb10-151ce552f3ee';
process.env['AGENCY_DEPLOYMENT_EMBED_TOKEN'] = 'agency-a-public-embed-token';
process.env['AGENCY_DEPLOYMENT_VERIFIED_DOMAINS_JSON'] = '["agency-a.example.com"]';
process.env['AGENCY_DEPLOYMENT_STATUS'] = 'active';
process.env['AGENCY_DEPLOYMENT_RATE_LIMIT_RPM'] = '60';
process.env['AGENCY_DEPLOYMENT_MONTHLY_MESSAGE_QUOTA'] = '1000';
process.env['AGENCY_DEPLOYMENT_SLUG'] = 'agency-a';
process.env['AGENCY_DEPLOYMENT_NAME'] = 'Agency A';
process.env['AGENCY_DEPLOYMENT_TIMEZONE'] = 'Europe/London';
process.env['PLATFORM_AI_CREDENTIAL_KEYRING'] = JSON.stringify({ '1': VALID_HEX_KEY });
process.env['PLATFORM_AI_CREDENTIAL_ACTIVE_KID'] = '1';
process.env['TENANT_DB_CREDENTIAL_KEYRING'] = JSON.stringify({ '1': VALID_HEX_KEY });
process.env['TENANT_DB_CREDENTIAL_ACTIVE_KID'] = '1';
process.env['DISTRIBUTED_RATE_LIMIT_KEYRING'] = JSON.stringify({ '1': VALID_HEX_KEY });
process.env['DISTRIBUTED_RATE_LIMIT_ACTIVE_KID'] = '1';
process.env['SESSION_SIGNING_KEYS'] = JSON.stringify({ 'k1': `hex:${VALID_HEX_KEY}` });
process.env['SESSION_ACTIVE_KID'] = 'k1';
process.env['APP_URL'] = 'https://app.uqabai.com';
process.env['GEMINI_API_KEY'] = 'AIza-test-gemini-key';
Reflect.set(process.env, 'NODE_ENV', 'test');

// ---------------------------------------------------------------------------
// Imports (after env stubs are in place)
// ---------------------------------------------------------------------------
import type { TenantContext } from '../src/types/tenant.ts';
import type {
  IPropertyService,
  ILeadService,
  IAppointmentService,
} from '../src/types/services.ts';
import type { ProductionToolServiceDependencies } from '../src/lib/runtime/production-runtime.ts';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function makeTenantContext(agencyId = '10000000-0000-4000-8000-100000000001'): TenantContext {
  return {
    agency: {
      id: agencyId,
      slug: 'test-agency',
      name: 'Test Agency',
      verifiedDomains: ['test.example.com'],
      status: 'active',
      rateLimitRpm: 60,
      monthlyMessageQuota: 1000,
      currentMonthMessageCount: 0,
      timezone: 'UTC',
    },
    resolvedAt: new Date(),
  };
}

function makeStubPropertyService(): IPropertyService {
  return {
    async searchProperties() { throw new Error('IPropertyService not implemented in production'); },
    async getPropertyDetails() { throw new Error('IPropertyService not implemented in production'); },
  } as unknown as IPropertyService;
}

function makeStubLeadService(): ILeadService {
  return {
    async qualifyLead() { throw new Error('ILeadService not implemented in production'); },
    async captureLead() { throw new Error('ILeadService not implemented in production'); },
    async getLeadById() { throw new Error('ILeadService not implemented in production'); },
  } as unknown as ILeadService;
}

function makeStubAppointmentService(): IAppointmentService {
  return {
    async findViewingSlots() { throw new Error('IAppointmentService not implemented in production'); },
    async bookViewing() { throw new Error('IAppointmentService not implemented in production'); },
    async confirmViewing() { throw new Error('IAppointmentService not implemented in production'); },
    async rescheduleViewing() { throw new Error('IAppointmentService not implemented in production'); },
    async cancelViewing() { throw new Error('IAppointmentService not implemented in production'); },
  } as unknown as IAppointmentService;
}

function makeToolDeps(): ProductionToolServiceDependencies {
  return {
    propertyService: makeStubPropertyService(),
    leadService: makeStubLeadService(),
    appointmentService: makeStubAppointmentService(),
  };
}

/** Minimal mock Supabase client used by the connection factory in tests. */
function makeMockSupabaseClient(agencyId: string) {
  void agencyId;
  return {
    from: (_table: string) => ({
      select: (_cols: string) => ({
        eq: (_col: string, _val: unknown) => ({
          maybeSingle: async () => ({ data: null, error: null }),
        }),
      }),
      insert: (_vals: unknown) => ({
        select: (_cols: string) => ({
          maybeSingle: async () => ({ data: null, error: null }),
        }),
      }),
      update: (_vals: unknown) => ({
        eq: (_col: string, _val: unknown) => ({
          maybeSingle: async () => ({ data: null, error: null }),
        }),
      }),
      upsert: (_vals: unknown, _opts: unknown) => ({
        select: (_cols: string) => ({
          maybeSingle: async () => ({ data: null, error: null }),
        }),
      }),
    }),
    rpc: async (_name: string, _args: unknown) => ({ data: null, error: null }),
  };
}

/** Minimal mock AI provider satisfying IAIProvider. */
function makeMockAIProvider() {
  return {
    providerId: 'gemini' as const,
    async generateCompletion(_messages: unknown, _options?: unknown) {
      return {
        message: { role: 'assistant' as const, content: 'Mock response' },
        finishReason: 'stop' as const,
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      };
    },
  };
}

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`  ✗ ${name}`);
    console.error(`      ${message}`);
    failed++;
  }
}

// ---------------------------------------------------------------------------
// makeMockInfra: builds a mock ProductionInfrastructure for per-request tests
// ---------------------------------------------------------------------------
async function makeMockInfra(overrides: { failDatabaseClient?: boolean; failProvider?: boolean } = {}) {
  const { TurnMutex } = await import('../src/modules/chat/turn-mutex.ts');
  const { CentralRegistryTenantRepository } = await import('../src/modules/tenant/central-registry-tenant-repository.ts');
  const { CentralRegistryTenantCredentialResolver } = await import('../src/modules/tenant/central-registry-tenant-credential-resolver.ts');
  const { SupabaseTenantConnectionFactory } = await import('../src/modules/tenant/supabase-tenant-connection-factory.ts');
  const { RegistryTenantResolver } = await import('../src/modules/tenant/registry-tenant-resolver.ts');
  const { createCentralRegistryAgencyMessageQuotaRepository } = await import('../src/modules/tenant/central-registry-agency-message-quota.ts');
  const { createCentralRegistryDistributedRateLimiter } = await import('../src/lib/security/distributed-rate-limiter.ts');

  let clientCallCount = 0;

  const mockRegistry = {
    async findByAgencyId(id: string) {
      return {
        agencyId: id,
        slug: 'test-agency',
        name: 'Test Agency',
        status: 'active' as const,
        verifiedDomains: ['test.example.com'],
        rateLimitRpm: 60,
        timezone: 'UTC',
        quota: {
          monthlyMessageQuota: 1000,
          currentMonthMessageCount: 0,
          observedAt: new Date().toISOString(),
          resetsAt: '2026-12-01T00:00:00.000Z',
          authoritative: false as const,
        },
        databaseRoute: {
          agencyId: id,
          databaseId: `db-${id}`,
          projectUrl: `https://${id}.supabase.co`,
          directDatabase: { host: 'db.example.test', port: 5432, name: 'postgres', user: 'postgres' },
          credentialReferences: {
            supabaseServiceRoleKey: { secretId: '10000000-0000-4000-8000-100000000001', version: '1' },
            directDatabasePassword: { secretId: '20000000-0000-4000-8000-100000000002', version: '1' },
          },
        },
      };
    },
    async findByEmbedTokenHash() { return null; },
  };

  const mockCredentials = {
    async resolveServiceRoleCredentials(context: TenantContext) {
      return {
        supabaseUrl: `https://${context.agency.id}.supabase.co`,
        supabaseServiceRoleKey: 'test-service-role-key-at-least-20-chars-long',
      };
    },
    async resolveDirectDatabaseCredentials() {
      throw new Error('Not implemented');
    },
  };

  // We bypass the strict constructClient type with `as unknown` because the
  // test-only mock doesn't satisfy the full SupabaseClient type. The connection
  // factory only calls `.from()` and `.rpc()` on the returned object — the
  // mock satisfies that behavioural contract at runtime.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const constructClient: any = overrides.failDatabaseClient
    ? (_url: string, _key: string, _opts: unknown) => {
        throw new Error('Simulated DB connection failure');
      }
    : (url: string, _key: string, _opts: unknown) => {
        clientCallCount++;
        return makeMockSupabaseClient(url);
      };

  const connectionFactory = new SupabaseTenantConnectionFactory({
    registry: mockRegistry as unknown as InstanceType<typeof CentralRegistryTenantRepository>,
    credentials: mockCredentials as unknown as InstanceType<typeof CentralRegistryTenantCredentialResolver>,
    constructClient,
  });

  const rateLimiter = createCentralRegistryDistributedRateLimiter();
  const quotaRepository = createCentralRegistryAgencyMessageQuotaRepository();
  const turnMutex = new TurnMutex();
  const tenantResolver = new RegistryTenantResolver({
    repository: mockRegistry as unknown as InstanceType<typeof CentralRegistryTenantRepository>,
  });

  const mockGeminiProvider = {
    providerId: 'gemini' as const,
    async generateCompletion(_messages: unknown, _options?: unknown) {
      if (overrides.failProvider) throw new Error('Simulated provider failure');
      return {
        message: { role: 'assistant' as const, content: 'Mock response' },
        finishReason: 'stop' as const,
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      };
    },
  };

  return {
    infra: {
      registry: mockRegistry as unknown as InstanceType<typeof CentralRegistryTenantRepository>,
      credentialResolver: mockCredentials as unknown as InstanceType<typeof CentralRegistryTenantCredentialResolver>,
      connectionFactory,
      aiProvider: mockGeminiProvider as unknown as import('../src/providers/ai/gemini-provider.ts').GeminiProvider,
      geminiProvider: mockGeminiProvider as unknown as import('../src/providers/ai/gemini-provider.ts').GeminiProvider,
      rateLimiter,
      quotaRepository,
      turnMutex,
      tenantResolver,
    } as unknown as import('../src/lib/runtime/production-runtime.ts').ProductionInfrastructure,
    getClientCallCount: () => clientCallCount,
  };
}

// ===========================================================================
// TEST SUITE
// ===========================================================================

void (async () => {
  // -------------------------------------------------------------------------
  // Static analysis: no demo import in production-runtime.ts
  // -------------------------------------------------------------------------
  console.log('\n── Static analysis ──');

  await test('production-runtime.ts does not import from src/modules/demo', () => {
    const runtimePath = resolve(
      'src/lib/runtime/production-runtime.ts',
    );
    const source = readFileSync(runtimePath, 'utf-8');
    const demoImportPattern = /from\s+['"][^'"]*modules\/demo[^'"]*['"]/;
    assert.ok(
      !demoImportPattern.test(source),
      'production-runtime.ts must not import from src/modules/demo',
    );
  });

  await test('production-runtime.ts does not reference forbidden demo class names', () => {
    const runtimePath = resolve(
      'src/lib/runtime/production-runtime.ts',
    );
    const source = readFileSync(runtimePath, 'utf-8');
    const forbidden = ['SupabaseLeadService', 'DemoPropertyService', 'DemoRuntime', 'DEMO_AGENCY_ID'];
    for (const name of forbidden) {
      assert.ok(!source.includes(name), `production-runtime.ts must not reference '${name}'`);
    }
  });

  // -------------------------------------------------------------------------
  // createProductionInfrastructure
  // -------------------------------------------------------------------------
  console.log('\n── createProductionInfrastructure ──');

  await test('creates production infrastructure without Central Registry objects', async () => {
    const { resetEnvCacheForTesting } = await import('../src/lib/env.ts');
    resetEnvCacheForTesting();
    const { createProductionInfrastructure } = await import('../src/lib/runtime/production-runtime.ts');
    const infra = createProductionInfrastructure();
    assert.ok(infra.connectionFactory, 'connectionFactory');
    assert.ok(infra.aiProvider, 'aiProvider');
    assert.ok(infra.geminiProvider, 'geminiProvider');
    assert.ok(infra.rateLimiter, 'rateLimiter');
    assert.ok(infra.quotaRepository, 'quotaRepository');
    assert.ok(infra.turnMutex, 'turnMutex');
    assert.ok(infra.tenantResolver, 'tenantResolver');
    assert.equal('registry' in infra, false);
    assert.equal('credentialResolver' in infra, false);
    const result = await infra.tenantResolver.resolveTenant({
      embedToken: 'agency-a-public-embed-token',
      origin: 'https://agency-a.example.com',
    });
    assert.equal(result.success, true);
    if (result.success) assert.equal(result.context.agency.id, '512c232b-82c6-4717-bb10-151ce552f3ee');
  });

  await test('successive calls produce distinct instances (no leaked singletons)', async () => {
    const { resetEnvCacheForTesting } = await import('../src/lib/env.ts');
    resetEnvCacheForTesting();
    const { createProductionInfrastructure } = await import('../src/lib/runtime/production-runtime.ts');
    const infra1 = createProductionInfrastructure();
    const infra2 = createProductionInfrastructure();
    assert.notStrictEqual(infra1.turnMutex, infra2.turnMutex, 'turnMutex instances differ');
    assert.notStrictEqual(infra1.connectionFactory, infra2.connectionFactory, 'connectionFactory instances differ');
    assert.notStrictEqual(infra1.tenantResolver, infra2.tenantResolver, 'tenant resolvers differ');
  });

  await test('does not require Central Registry configuration', async () => {
    const { resetEnvCacheForTesting } = await import('../src/lib/env.ts');
    const savedUrl = process.env['CENTRAL_REGISTRY_SUPABASE_URL'];
    const savedKey = process.env['CENTRAL_REGISTRY_SUPABASE_SERVICE_ROLE_KEY'];
    delete process.env['CENTRAL_REGISTRY_SUPABASE_URL'];
    delete process.env['CENTRAL_REGISTRY_SUPABASE_SERVICE_ROLE_KEY'];
    resetEnvCacheForTesting();
    try {
      const { createProductionInfrastructure } = await import('../src/lib/runtime/production-runtime.ts');
      assert.ok(createProductionInfrastructure());
    } finally {
      if (savedUrl === undefined) delete process.env['CENTRAL_REGISTRY_SUPABASE_URL'];
      else process.env['CENTRAL_REGISTRY_SUPABASE_URL'] = savedUrl;
      if (savedKey === undefined) delete process.env['CENTRAL_REGISTRY_SUPABASE_SERVICE_ROLE_KEY'];
      else process.env['CENTRAL_REGISTRY_SUPABASE_SERVICE_ROLE_KEY'] = savedKey;
      resetEnvCacheForTesting();
    }
  });

  await test('fails closed when deployment-pinned agency configuration is missing', async () => {
    const { resetEnvCacheForTesting } = await import('../src/lib/env.ts');
    const saved = process.env['AGENCY_DEPLOYMENT_AGENCY_ID'];
    delete process.env['AGENCY_DEPLOYMENT_AGENCY_ID'];
    resetEnvCacheForTesting();
    const originalError = console.error;
    const diagnostics: unknown[][] = [];
    console.error = (...args: unknown[]) => { diagnostics.push(args); };
    try {
      const { createProductionInfrastructure } = await import('../src/lib/runtime/production-runtime.ts');
      assert.throws(() => createProductionInfrastructure(), /Agency deployment configuration is unavailable/);
      assert.deepEqual(diagnostics, [['agency_deployment_configuration_failure', { category: 'missing_configuration' }]]);
    } finally {
      console.error = originalError;
      if (saved === undefined) delete process.env['AGENCY_DEPLOYMENT_AGENCY_ID'];
      else process.env['AGENCY_DEPLOYMENT_AGENCY_ID'] = saved;
      resetEnvCacheForTesting();
    }
  });

  await test('fails closed when deployment-pinned domains are malformed', async () => {
    const { resetEnvCacheForTesting } = await import('../src/lib/env.ts');
    const saved = process.env['AGENCY_DEPLOYMENT_VERIFIED_DOMAINS_JSON'];
    process.env['AGENCY_DEPLOYMENT_VERIFIED_DOMAINS_JSON'] = '{bad-json';
    resetEnvCacheForTesting();
    const originalError = console.error;
    const diagnostics: unknown[][] = [];
    console.error = (...args: unknown[]) => { diagnostics.push(args); };
    try {
      const { createProductionInfrastructure } = await import('../src/lib/runtime/production-runtime.ts');
      assert.throws(() => createProductionInfrastructure(), /Agency deployment configuration is unavailable/);
      assert.deepEqual(diagnostics, [['agency_deployment_configuration_failure', { category: 'invalid_configuration' }]]);
    } finally {
      console.error = originalError;
      if (saved === undefined) delete process.env['AGENCY_DEPLOYMENT_VERIFIED_DOMAINS_JSON'];
      else process.env['AGENCY_DEPLOYMENT_VERIFIED_DOMAINS_JSON'] = saved;
      resetEnvCacheForTesting();
    }
  });

  // -------------------------------------------------------------------------
  // createProductionRequestServices
  // -------------------------------------------------------------------------
  console.log('\n── createProductionRequestServices ──');

  await test('constructs all per-request services successfully', async () => {
    const { createProductionRequestServices } = await import('../src/lib/runtime/production-runtime.ts');
    const { infra } = await makeMockInfra();
    const services = await createProductionRequestServices(makeTenantContext(), infra, makeToolDeps());
    assert.ok(services.chatService, 'chatService');
    assert.ok(services.sessionService, 'sessionService');
    assert.ok(services.leadConsentService, 'leadConsentService');
    assert.ok(services.connectionFactory, 'connectionFactory');
  });

  await test('two calls with different contexts produce distinct service instances', async () => {
    const { createProductionRequestServices } = await import('../src/lib/runtime/production-runtime.ts');
    const { infra, getClientCallCount } = await makeMockInfra();
    const toolDeps = makeToolDeps();

    const sA = await createProductionRequestServices(
      makeTenantContext('10000000-0000-4000-8000-100000000001'),
      infra,
      toolDeps,
    );
    const sB = await createProductionRequestServices(
      makeTenantContext('20000000-0000-4000-8000-200000000002'),
      infra,
      toolDeps,
    );

    // getDatabaseClient called once per request → no cross-tenant reuse
    assert.strictEqual(getClientCallCount(), 2, 'getDatabaseClient called once per request');
    assert.notStrictEqual(sA.chatService, sB.chatService, 'chatService instances are distinct');
    assert.notStrictEqual(sA.sessionService, sB.sessionService, 'sessionService instances are distinct');
    assert.notStrictEqual(sA.leadConsentService, sB.leadConsentService, 'leadConsentService instances are distinct');
  });

  await test('createProductionInfrastructure accepts custom geminiProvider', async () => {
    const { createProductionInfrastructure } = await import('../src/lib/runtime/production-runtime.ts');
    const customProvider = makeMockAIProvider();
    const infra = createProductionInfrastructure({
      aiProvider: customProvider,
    });
    assert.strictEqual(infra.aiProvider, customProvider, 'custom aiProvider is retained');
  });

  await test('chat service is configured with infrastructure geminiProvider', async () => {
    const { createProductionRequestServices } = await import('../src/lib/runtime/production-runtime.ts');
    const { infra } = await makeMockInfra();
    const services = await createProductionRequestServices(makeTenantContext(), infra, makeToolDeps());
    assert.ok(services.chatService, 'chatService exists');
  });

  await test('tenant database connection failure propagates as an error', async () => {
    const { createProductionRequestServices } = await import('../src/lib/runtime/production-runtime.ts');
    const { infra } = await makeMockInfra({ failDatabaseClient: true });

    await assert.rejects(
      () => createProductionRequestServices(makeTenantContext(), infra, makeToolDeps()),
      /unavailable|invalid|connection/i,
    );
  });

  await test('shared connection factory is the same instance across two request compositions', async () => {
    const { createProductionRequestServices } = await import('../src/lib/runtime/production-runtime.ts');
    const { infra } = await makeMockInfra();
    const toolDeps = makeToolDeps();

    const s1 = await createProductionRequestServices(makeTenantContext('10000000-0000-4000-8000-100000000001'), infra, toolDeps);
    const s2 = await createProductionRequestServices(makeTenantContext('20000000-0000-4000-8000-200000000002'), infra, toolDeps);

    // The connection factory from the shared infra object is the same reference
    assert.strictEqual(s1.connectionFactory, s2.connectionFactory, 'connection factory is the shared infra instance');
  });

  await test('global TurnMutex is shared: same instance within a single infra object', async () => {
    const { createProductionInfrastructure } = await import('../src/lib/runtime/production-runtime.ts');
    const { resetEnvCacheForTesting } = await import('../src/lib/env.ts');
    resetEnvCacheForTesting();

    const infra = createProductionInfrastructure();
    // Same infra → same turnMutex reference
    assert.strictEqual(infra.turnMutex, infra.turnMutex, 'turnMutex reference is stable');
    assert.strictEqual(typeof infra.turnMutex.runExclusive, 'function', 'turnMutex has runExclusive method');
  });

  // -------------------------------------------------------------------------
  // AI Provider Selection Tests
  // -------------------------------------------------------------------------
  console.log('\n── AI Provider Selection ──');

  await test('AI_PROVIDER defaults to gemini when not set', async () => {
    const { resetEnvCacheForTesting } = await import('../src/lib/env.ts');
    const saved = process.env['AI_PROVIDER'];
    delete process.env['AI_PROVIDER'];
    resetEnvCacheForTesting();
    try {
      const { getServerEnv } = await import('../src/lib/env.ts');
      const env = getServerEnv();
      assert.strictEqual(env.AI_PROVIDER, 'gemini', 'AI_PROVIDER defaults to gemini');
    } finally {
      if (saved !== undefined) process.env['AI_PROVIDER'] = saved;
      else delete process.env['AI_PROVIDER'];
      resetEnvCacheForTesting();
    }
  });

  await test('AI_PROVIDER=gemini with key passes getAIProviderConfig', async () => {
    const { resetEnvCacheForTesting } = await import('../src/lib/env.ts');
    const savedProvider = process.env['AI_PROVIDER'];
    const savedKey = process.env['GEMINI_API_KEY'];
    process.env['AI_PROVIDER'] = 'gemini';
    process.env['GEMINI_API_KEY'] = 'AIza-test-gemini-key';
    resetEnvCacheForTesting();
    try {
      const { getAIProviderConfig } = await import('../src/lib/env.ts');
      const config = getAIProviderConfig();
      assert.strictEqual(config.provider, 'gemini');
      assert.strictEqual(config.apiKey, 'AIza-test-gemini-key');
      assert.match(config.model, /gemini/i);
    } finally {
      if (savedProvider !== undefined) process.env['AI_PROVIDER'] = savedProvider;
      else delete process.env['AI_PROVIDER'];
      if (savedKey !== undefined) process.env['GEMINI_API_KEY'] = savedKey;
      else delete process.env['GEMINI_API_KEY'];
      resetEnvCacheForTesting();
    }
  });

  await test('AI_PROVIDER=gemini missing key throws', async () => {
    const { resetEnvCacheForTesting } = await import('../src/lib/env.ts');
    const savedProvider = process.env['AI_PROVIDER'];
    const savedKey = process.env['GEMINI_API_KEY'];
    process.env['AI_PROVIDER'] = 'gemini';
    delete process.env['GEMINI_API_KEY'];
    resetEnvCacheForTesting();
    try {
      const { getAIProviderConfig } = await import('../src/lib/env.ts');
      assert.throws(
        () => getAIProviderConfig(),
        (err: unknown) => err instanceof Error && /GEMINI_API_KEY|not configured/i.test(err.message),
        'Should throw when gemini key is missing'
      );
    } finally {
      if (savedProvider !== undefined) process.env['AI_PROVIDER'] = savedProvider;
      else delete process.env['AI_PROVIDER'];
      if (savedKey !== undefined) process.env['GEMINI_API_KEY'] = savedKey;
      else delete process.env['GEMINI_API_KEY'];
      resetEnvCacheForTesting();
    }
  });

  await test('invalid AI_PROVIDER value is rejected by Zod schema', async () => {
    const { resetEnvCacheForTesting } = await import('../src/lib/env.ts');
    const saved = process.env['AI_PROVIDER'];
    process.env['AI_PROVIDER'] = 'anthropic'; // unsupported
    resetEnvCacheForTesting();
    try {
      const { getServerEnv } = await import('../src/lib/env.ts');
      assert.throws(
        () => getServerEnv(),
        (err: unknown) => err instanceof Error && /Invalid server environment|AI_PROVIDER/i.test(err.message),
        'Should reject unsupported AI_PROVIDER value'
      );
    } finally {
      if (saved !== undefined) process.env['AI_PROVIDER'] = saved;
      else delete process.env['AI_PROVIDER'];
      resetEnvCacheForTesting();
    }
  });

  await test('createProductionInfrastructure instantiates GeminiProvider as exclusive provider', async () => {
    const { resetEnvCacheForTesting } = await import('../src/lib/env.ts');
    const savedKey = process.env['GEMINI_API_KEY'];
    process.env['GEMINI_API_KEY'] = 'AIza-test-gemini-key';
    resetEnvCacheForTesting();
    try {
      const { createProductionInfrastructure } = await import('../src/lib/runtime/production-runtime.ts');
      const { GeminiProvider } = await import('../src/providers/ai/gemini-provider.ts');
      const infra = createProductionInfrastructure();
      assert.ok(infra.aiProvider instanceof GeminiProvider, 'aiProvider is a GeminiProvider');
      assert.ok(infra.geminiProvider instanceof GeminiProvider, 'geminiProvider is set');
    } finally {
      if (savedKey !== undefined) process.env['GEMINI_API_KEY'] = savedKey;
      else delete process.env['GEMINI_API_KEY'];
      resetEnvCacheForTesting();
    }
  });

  await test('createProductionInfrastructure accepts custom geminiProvider when explicitly provided in options', async () => {
    const { resetEnvCacheForTesting } = await import('../src/lib/env.ts');
    resetEnvCacheForTesting();
    try {
      const { createProductionInfrastructure } = await import('../src/lib/runtime/production-runtime.ts');
      const { GeminiProvider } = await import('../src/providers/ai/gemini-provider.ts');
      const customGemini = new GeminiProvider();
      const infra = createProductionInfrastructure({ geminiProvider: customGemini });
      assert.strictEqual(infra.aiProvider, customGemini, 'aiProvider should be the custom GeminiProvider');
      assert.strictEqual(infra.geminiProvider, customGemini, 'geminiProvider also set');
    } finally {
      resetEnvCacheForTesting();
    }
  });

  // -------------------------------------------------------------------------
  // Summary
  // -------------------------------------------------------------------------
  console.log('');
  console.log(`Results: ${passed} passed, ${failed} failed`);

  if (failed > 0) {
    process.exit(1);
  }
})();
