import assert from 'node:assert/strict';
import { DEMO_AGENCY_ID, DEMO_AGENCY_EMBED_TOKEN } from '../src/modules/demo/demo-agency-identity.ts';
import { InMemoryConversationStore } from '../src/modules/chat/conversation-store.ts';
import { MockAIProvider } from '../src/providers/ai/mock-provider.ts';
import { SupabaseConversationStore } from '../src/modules/demo/supabase-conversation-store.ts';
import { resetEnvCacheForTesting } from '../src/lib/env.ts';
import type { AgencySettings } from '../src/types/database.ts';
const { createDemoRuntime } = await import('../src/modules/demo/demo-runtime.ts');

const fixedNow = Date.parse('2026-11-12T09:00:00.000Z');
const signingConfig = { activeKid: 'test', keys: { test: `utf8:${'s'.repeat(32)}` } };
const databaseConfig = {
  supabaseUrl: 'https://abcdefghijklmnopqrst.supabase.co',
  serviceRoleKey: 'sb_secret_test-only-service-role-secret',
};
const agencySettings: AgencySettings = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  is_singleton: true,
  agency_name: 'UqabAI Demo Agency',
  brand_color: '#876d42',
  logo_url: null,
  primary_contact_email: null,
  primary_contact_phone: null,
  timezone: 'Europe/London',
  default_currency: 'GBP',
  assistant_name: 'Ayla',
  assistant_instructions: null,
  assistant_personality: 'Warm and direct',
  operating_hours: { monday: { start: '09:00', end: '18:00' } },
  qualification_criteria: { collect_budget: true },
  fallback_contact_info: null,
  created_at: '2026-11-01T00:00:00.000Z',
  updated_at: '2026-11-01T00:00:00.000Z',
};

const environmentKeys = ['NODE_ENV', 'DEMO_MODE_ENABLED', 'APP_URL', 'GEMINI_API_KEY', 'DEMO_AGENCY_SUPABASE_URL', 'DEMO_AGENCY_SUPABASE_SERVICE_ROLE_KEY'] as const;
const environment = process.env as Record<string, string | undefined>;
const previousEnvironment = Object.fromEntries(environmentKeys.map((key) => [key, environment[key]]));
environment.NODE_ENV = 'test';
environment.DEMO_MODE_ENABLED = 'false';
environment.APP_URL = 'https://demo.uqabai.example';
delete environment.GEMINI_API_KEY;
resetEnvCacheForTesting();

try {
  assert.throws(
    () => createDemoRuntime({ provider: new MockAIProvider(), appUrl: 'https://demo.uqabai.example', signingConfig }),
    /not configured/,
    'runtime refuses to start without explicit Demo Agency database configuration'
  );
  assert.throws(
    () => createDemoRuntime({ databaseConfig, appUrl: 'https://demo.uqabai.example', signingConfig }),
    /not configured/,
    'runtime refuses to start without Gemini configuration when no provider is injected'
  );

  const settingsDiagnostics: string[] = [];
  const originalSettingsError = console.error;
  console.error = (...values: unknown[]) => { settingsDiagnostics.push(String(values[0])); };
  try {
    const runSettingsLoader = (config: typeof databaseConfig, fetcher: typeof fetch) => createDemoRuntime({
      databaseConfig: config, appUrl: 'https://demo.uqabai.example', signingConfig,
      provider: new MockAIProvider(), fetcher, nodeEnv: 'test', conversationStore: new InMemoryConversationStore(),
    }).getAgencySettings();
    const cases: Array<{ category: string; config?: typeof databaseConfig; fetcher: typeof fetch }> = [
      { category: 'fetch_exception', fetcher: async () => { throw new Error('PRIVATE_RAW_FETCH_EXCEPTION'); } },
      { category: 'http_error', fetcher: async () => new Response('PRIVATE_RESPONSE_BODY', { status: 503 }) },
      { category: 'invalid_json', fetcher: async () => new Response('{bad json', { status: 200 }) },
      { category: 'unexpected_row_count', fetcher: async () => Response.json([]) },
      { category: 'settings_schema_invalid', fetcher: async () => Response.json([{ ...agencySettings, agency_name: 42 }]) },
    ];
    for (const item of cases) {
      settingsDiagnostics.length = 0;
      await assert.rejects(
        () => runSettingsLoader(item.config ?? databaseConfig, item.fetcher),
        (error: unknown) => error instanceof Error && error.message === 'Demo Agency settings are temporarily unavailable.',
      );
      const joined = settingsDiagnostics.join('\n');
      assert(joined.includes(`\"category\":\"${item.category}\"`), `${item.category} diagnostic emitted`);
      assert(joined.includes('abcdefghijklmnopqrst'), 'safe project reference included');
      assert(!joined.includes(databaseConfig.supabaseUrl) && !joined.includes(databaseConfig.serviceRoleKey));
      assert(!joined.includes('PRIVATE_RAW_FETCH_EXCEPTION') && !joined.includes('PRIVATE_RESPONSE_BODY') && !joined.includes('UqabAI Demo Agency'));
      if (item.category === 'http_error') assert(joined.includes('\"status\":503'));
    }
    settingsDiagnostics.length = 0;
    const loadedSettings = await runSettingsLoader(databaseConfig, async () => Response.json([agencySettings]));
    assert.equal(loadedSettings.agency_name, agencySettings.agency_name);
    assert.equal(settingsDiagnostics.length, 0, 'valid settings do not emit a failure diagnostic');
    settingsDiagnostics.length = 0;
    const previousDemoMode = environment.DEMO_MODE_ENABLED;
    const previousDemoUrl = environment.DEMO_AGENCY_SUPABASE_URL;
    const previousDemoKey = environment.DEMO_AGENCY_SUPABASE_SERVICE_ROLE_KEY;
    try {
      delete environment.DEMO_AGENCY_SUPABASE_URL;
      delete environment.DEMO_AGENCY_SUPABASE_SERVICE_ROLE_KEY;
      resetEnvCacheForTesting();
      assert.throws(() => createDemoRuntime({ provider: new MockAIProvider(), appUrl: 'https://demo.uqabai.example', signingConfig }), /not configured/);
      assert(settingsDiagnostics.join('\n').includes('missing_configuration'));
      assert(!settingsDiagnostics.join('\n').includes(databaseConfig.supabaseUrl) && !settingsDiagnostics.join('\n').includes(databaseConfig.serviceRoleKey));
      settingsDiagnostics.length = 0;
      environment.DEMO_MODE_ENABLED = 'true';
      environment.DEMO_AGENCY_SUPABASE_URL = 'http://invalid-config.example';
      environment.DEMO_AGENCY_SUPABASE_SERVICE_ROLE_KEY = 'PRIVATE_RAW_KEY_VALUE';
      resetEnvCacheForTesting();
      assert.throws(() => createDemoRuntime({ provider: new MockAIProvider(), appUrl: 'https://demo.uqabai.example', signingConfig }), /not configured/);
      const invalidConfigurationLog = settingsDiagnostics.join('\n');
      assert(invalidConfigurationLog.includes('invalid_configuration'));
      assert(!invalidConfigurationLog.includes('invalid-config.example') && !invalidConfigurationLog.includes('PRIVATE_RAW_KEY_VALUE'));
      assert(invalidConfigurationLog.includes('"projectRef":null'));
    } finally {
      if (previousDemoMode !== undefined) environment.DEMO_MODE_ENABLED = previousDemoMode;
      else delete environment.DEMO_MODE_ENABLED;
      if (previousDemoUrl !== undefined) environment.DEMO_AGENCY_SUPABASE_URL = previousDemoUrl;
      else delete environment.DEMO_AGENCY_SUPABASE_URL;
      if (previousDemoKey !== undefined) environment.DEMO_AGENCY_SUPABASE_SERVICE_ROLE_KEY = previousDemoKey;
      else delete environment.DEMO_AGENCY_SUPABASE_SERVICE_ROLE_KEY;
      resetEnvCacheForTesting();
    }
  } finally {
    console.error = originalSettingsError;
  }

  const provider = new MockAIProvider()
    .enqueue({
      content: '', finishReason: 'tool_calls',
      toolCalls: [{ id: 'call-search-1', name: 'search_properties', arguments: { city: 'London' } }],
    })
    .enqueue({
      content: '', finishReason: 'tool_calls',
      toolCalls: [{ id: 'call-finalize-1', name: 'finalize_response', arguments: {
        version: 'response_plan@1', speechAct: 'present_results',
        propertyIds: ['90000000-0000-4000-8000-000000000101'],
      } }],
    })
    .enqueue({ content: 'UNTRUSTED RAW PROVIDER PROSE', finishReason: 'stop' })
    .enqueue({
      content: '', finishReason: 'tool_calls',
      toolCalls: [{ id: 'call-finalize-invalid', name: 'finalize_response', arguments: {
        version: 'unsupported', speechAct: 'greet', factualText: 'UNTRUSTED INVALID PLAN CONTENT',
      } }],
    });
  const conversationStore = new InMemoryConversationStore();
  const rpcCalls: Array<{ path: string; body: Record<string, unknown>; apikey: string | null; authorization: string | null }> = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    if (url.pathname === '/rest/v1/agency_settings') {
      assert.equal(init?.method, 'GET');
      assert.equal(headers.get('apikey'), databaseConfig.serviceRoleKey);
      assert.equal(headers.get('authorization'), null, 'new-format secret keys omit Authorization');
      assert.equal(url.searchParams.get('is_singleton'), 'eq.true');
      return Response.json([agencySettings]);
    }
    if (url.pathname === '/rest/v1/properties') {
      assert.equal(init?.method, 'GET');
      assert.equal(url.searchParams.get('is_demo_sample'), 'eq.true');
      return Response.json([{
        id: '90000000-0000-4000-8000-000000000101', source_id: null, external_id: 'DEMO-101',
        title: 'DEMO SAMPLE - Camden Garden Flat', slug: null,
        description: 'Fictional sample listing.', listing_type: 'sale', property_type: 'apartment',
        status: 'available', price: 725000, currency: 'GBP', rental_frequency: null,
        bedrooms: 2, bathrooms: 1, area_value: 850, area_unit: 'sqft', address: null,
        city: 'London', community: 'Camden', sub_community: null, latitude: null, longitude: null,
        amenities: ['balcony'], features: {}, listing_url: 'https://uqabai-demo.example/properties/demo-101',
        featured: false, last_synced_at: null, last_verified_at: null, is_demo_sample: true,
        verification_status: 'unknown', published_at: null,
        created_at: '2026-11-01T00:00:00.000Z', updated_at: '2026-11-01T00:00:00.000Z',
      }], { headers: { 'content-range': '0-0/1' } });
    }
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    rpcCalls.push({ path: url.pathname, body, apikey: headers.get('apikey'), authorization: headers.get('authorization') });
    if (url.pathname === '/rest/v1/rpc/reserve_demo_session_initialization') {
      assert.match(String(body.p_secret_hash), /^\\x[0-9a-f]{64}$/);
      return Response.json([{
        result: 'created', session_id: '11111111-1111-4111-8111-111111111111',
        session_started_at: '2026-11-12T08:59:00.000Z', expires_at: '2026-11-12T09:14:00.000Z',
      }]);
    }
    if (url.pathname === '/rest/v1/rpc/create_demo_conversation_for_session') {
      assert.equal(body.p_session_id, '11111111-1111-4111-8111-111111111111');
      return Response.json([{
        session_id: '11111111-1111-4111-8111-111111111111',
        conversation_id: '22222222-2222-4222-8222-222222222222',
      }]);
    }
    throw new Error(`Unexpected demo database request: ${url.pathname}`);
  };

  const runtime = createDemoRuntime({
    databaseConfig,
    appUrl: 'https://demo.uqabai.example',
    signingConfig,
    provider,
    conversationStore,
    fetcher,
    now: () => fixedNow,
    nodeEnv: 'test',
  });
  assert.equal(runtime.tenantResolver !== undefined, true);
  assert.equal(runtime.conversationStore, conversationStore);
  assert.equal(runtime.chatService !== undefined, true);
  assert.equal(DEMO_AGENCY_ID, '512c232b-82c6-4717-bb10-151ce552f3ee');
  const defaultStoreRuntime = createDemoRuntime({
    databaseConfig, appUrl: 'https://demo.uqabai.example', signingConfig,
    provider: new MockAIProvider(), getAgencySettings: async () => agencySettings, fetcher, now: () => fixedNow,
  });
  assert.equal(defaultStoreRuntime.conversationStore instanceof SupabaseConversationStore, true);

  const initializationSecret = Buffer.alloc(32, 7).toString('base64url');
  const initialize = () => runtime.handleSessionInit(new Request('https://demo.uqabai.example/api/demo/session/init', {
    method: 'POST',
    headers: { origin: 'https://demo.uqabai.example', 'content-type': 'application/json' },
    body: JSON.stringify({ embedToken: DEMO_AGENCY_EMBED_TOKEN, initializationSecret }),
  }));
  const initResponse = await initialize();
  assert.equal(initResponse.status, 200);
  const initBody = await initResponse.json() as { success: boolean; data?: { sessionToken: string; sessionId: string; conversationId: string; agency: { default_currency: string; timezone: string } } };
  assert.equal(initBody.success, true);
  assert.equal(initBody.data?.sessionId, '11111111-1111-4111-8111-111111111111');
  assert.equal(initBody.data?.conversationId, '22222222-2222-4222-8222-222222222222');
  assert.equal(initBody.data?.agency.default_currency, 'GBP');
  assert.equal(initBody.data?.agency.timezone, 'Europe/London');
  assert.equal('primary_contact_phone' in initBody.data!.agency, false, 'session response excludes private settings columns');
  assert.equal(rpcCalls.length, 2);
  assert.equal(rpcCalls[0].apikey, databaseConfig.serviceRoleKey);
  assert.equal(rpcCalls[1].apikey, databaseConfig.serviceRoleKey);
  assert.equal(rpcCalls[0].authorization, null, 'new-format secret keys omit Authorization');
  assert.equal(rpcCalls[1].authorization, null, 'new-format secret keys omit Authorization');

  const replayResponse = await initialize();
  assert.equal(replayResponse.status, 200, 'same secret can replay an initialization request');
  const replayBody = await replayResponse.json() as typeof initBody;
  assert.equal(replayBody.data?.sessionId, initBody.data?.sessionId);
  assert.equal(replayBody.data?.conversationId, initBody.data?.conversationId);

  const invalidTokenResponse = await runtime.handleChat(new Request('https://demo.uqabai.example/api/demo/chat', {
    method: 'POST', headers: {
      origin: 'https://demo.uqabai.example', 'content-type': 'application/json',
      'x-session-token': `${initBody.data!.sessionToken}tampered`,
      'idempotency-key': '33333333-3333-4333-8333-333333333333',
    }, body: JSON.stringify({ embedToken: DEMO_AGENCY_EMBED_TOKEN, message: 'Do not run the model.' }),
  }));
  assert.equal(invalidTokenResponse.status, 401, 'invalid session signatures are rejected before chat execution');
  assert.equal(provider.calls.length, 0);

  const rejectedOrigin = await runtime.handleSessionInit(new Request('https://attacker.example/api/demo/session/init', {
    method: 'POST', headers: { origin: 'https://attacker.example', 'content-type': 'application/json' },
    body: JSON.stringify({ embedToken: DEMO_AGENCY_EMBED_TOKEN, initializationSecret }),
  }));
  assert.equal(rejectedOrigin.status, 403);
  assert.equal(rpcCalls.length, 4, 'origin rejection performs no RPC calls');

  const chatResponse = await runtime.handleChat(new Request('https://demo.uqabai.example/api/demo/chat', {
    method: 'POST',
    headers: {
      origin: 'https://demo.uqabai.example',
      'content-type': 'application/json',
      'x-session-token': initBody.data!.sessionToken,
      'idempotency-key': '33333333-3333-4333-8333-333333333333',
    },
    body: JSON.stringify({ embedToken: DEMO_AGENCY_EMBED_TOKEN, message: 'Show me sample homes in London.' }),
  }));
  assert.equal(chatResponse.status, 200);
  const chatBody = await chatResponse.json() as { success: boolean; data?: { message: string; sessionId: string; suggestedProperties?: Array<{ id: string; isDemoSample: boolean; currency: string }> } };
  assert.equal(chatBody.success, true);
  assert.equal(chatBody.data?.message, 'Here is the information I could verify from the available records.');
  assert.equal(chatBody.data?.message.includes('UNTRUSTED'), false, 'valid plan renders through deterministic templates, not provider prose');
  assert.equal(chatBody.data?.sessionId, initBody.data?.sessionId);
  assert.deepEqual(chatBody.data?.suggestedProperties?.map((item) => [item.id, item.isDemoSample, item.currency]), [
    ['90000000-0000-4000-8000-000000000101', true, 'GBP'],
  ]);
  assert.equal((await conversationStore.getHistory(DEMO_AGENCY_ID, '22222222-2222-4222-8222-222222222222')).length, 6);

  const rawProseResponse = await runtime.handleChat(new Request('https://demo.uqabai.example/api/demo/chat', {
    method: 'POST', headers: {
      origin: 'https://demo.uqabai.example', 'content-type': 'application/json',
      'x-session-token': initBody.data!.sessionToken,
      'idempotency-key': '33333333-3333-4333-8333-333333333334',
    }, body: JSON.stringify({ embedToken: DEMO_AGENCY_EMBED_TOKEN, message: 'Tell me what you found.' }),
  }));
  assert.equal(rawProseResponse.status, 200);
  const rawProseBody = await rawProseResponse.json() as { data?: { message: string; structuredResponse?: { blocks: unknown[] } } };
  assert.equal(rawProseBody.data?.message, 'I couldn’t verify that information right now. Please try again or ask me to check the agency catalog.');
  assert.deepEqual(rawProseBody.data?.structuredResponse?.blocks, []);
  assert.equal(rawProseBody.data?.message.includes('UNTRUSTED RAW PROVIDER PROSE'), false);

  const invalidPlanResponse = await runtime.handleChat(new Request('https://demo.uqabai.example/api/demo/chat', {
    method: 'POST', headers: {
      origin: 'https://demo.uqabai.example', 'content-type': 'application/json',
      'x-session-token': initBody.data!.sessionToken,
      'idempotency-key': '33333333-3333-4333-8333-333333333335',
    }, body: JSON.stringify({ embedToken: DEMO_AGENCY_EMBED_TOKEN, message: 'Show me details.' }),
  }));
  assert.equal(invalidPlanResponse.status, 200);
  const invalidPlanBody = await invalidPlanResponse.json() as { data?: { message: string; structuredResponse?: { blocks: unknown[] } } };
  assert.equal(invalidPlanBody.data?.message, 'I couldn’t verify that information right now. Please try again or ask me to check the agency catalog.');
  assert.deepEqual(invalidPlanBody.data?.structuredResponse?.blocks, []);
  assert.equal(invalidPlanBody.data?.message.includes('UNTRUSTED INVALID PLAN CONTENT'), false);
  provider.assertAllConsumed();

  const malformedRuntime = createDemoRuntime({
    databaseConfig, appUrl: 'https://demo.uqabai.example', signingConfig,
    provider: new MockAIProvider(), conversationStore: new InMemoryConversationStore(),
    getAgencySettings: async () => agencySettings,
    fetcher: async () => Response.json([{ result: 'created' }]),
    now: () => fixedNow, nodeEnv: 'test',
  });
  const malformedInit = await malformedRuntime.handleSessionInit(new Request('https://demo.uqabai.example/api/demo/session/init', {
    method: 'POST', headers: { origin: 'https://demo.uqabai.example', 'content-type': 'application/json' },
    body: JSON.stringify({ embedToken: DEMO_AGENCY_EMBED_TOKEN, initializationSecret }),
  }));
  assert.equal(malformedInit.status, 503, 'malformed RPC data fails closed without issuing a session token');

  const originalConsoleError = console.error;
  const diagnosticLogs: string[] = [];
  console.error = (...args: unknown[]) => { diagnosticLogs.push(args.map((arg) => typeof arg === 'string' ? arg : JSON.stringify(arg)).join(' ')); };
  try {
    const networkRuntime = createDemoRuntime({
      databaseConfig, appUrl: 'https://demo.uqabai.example', signingConfig,
      provider: new MockAIProvider(), conversationStore: new InMemoryConversationStore(),
      getAgencySettings: async () => agencySettings,
      fetcher: async () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('request failed Authorization: Bearer leaked-token +971501234567 visitor@example.test'), { code: 'ECONNRESET' }) }); },
      now: () => fixedNow, nodeEnv: 'test',
    });
    const networkResponse = await networkRuntime.handleSessionInit(new Request('https://demo.uqabai.example/api/demo/session/init', {
      method: 'POST', headers: { origin: 'https://demo.uqabai.example', 'content-type': 'application/json' },
      body: JSON.stringify({ embedToken: DEMO_AGENCY_EMBED_TOKEN, initializationSecret }),
    }));
    assert.equal(networkResponse.status, 503);
    const log = diagnosticLogs.join('\n');
    assert.match(log, /elapsedMs/);
    assert.match(log, /timedOut/);
    assert.match(log, /ECONNRESET/);
    assert(!log.includes(databaseConfig.serviceRoleKey));
    assert(!log.includes('Authorization: Bearer leaked-token'));
    assert(!log.includes('+971501234567'));
    assert(!log.includes('visitor@example.test'));
    assert(!log.includes(initializationSecret));

    diagnosticLogs.length = 0;
    const timeoutRuntime = createDemoRuntime({
      databaseConfig, appUrl: 'https://demo.uqabai.example', signingConfig,
      provider: new MockAIProvider(), conversationStore: new InMemoryConversationStore(),
      getAgencySettings: async () => agencySettings,
      fetcher: async (_input, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
      }),
      now: () => fixedNow, nodeEnv: 'test',
    });
    const timeoutResponse = await timeoutRuntime.handleSessionInit(new Request('https://demo.uqabai.example/api/demo/session/init', {
      method: 'POST', headers: { origin: 'https://demo.uqabai.example', 'content-type': 'application/json' },
      body: JSON.stringify({ embedToken: DEMO_AGENCY_EMBED_TOKEN, initializationSecret }),
    }));
    assert.equal(timeoutResponse.status, 503);
    const timeoutLog = diagnosticLogs.join('\n');
    assert.match(timeoutLog, /"timedOut":true/);
    assert.match(timeoutLog, /"elapsedMs":1[45]\d{3}/);
    assert(!timeoutLog.includes(databaseConfig.serviceRoleKey));
    assert(!timeoutLog.includes(initializationSecret));
  } finally {
    console.error = originalConsoleError;
  }
  console.log('Demo runtime composition tests passed.');
} finally {
  for (const key of environmentKeys) {
    const value = previousEnvironment[key];
    if (value === undefined) delete environment[key];
    else environment[key] = value;
  }
  resetEnvCacheForTesting();
}
