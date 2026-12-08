import assert from 'node:assert/strict';
import { createDemoSessionInitHandler } from '../src/lib/api/demo-session-init-handler.ts';
import type { AgencySettings } from '../src/types/database.ts';

const origin = 'https://demo.example.test';
const serviceRoleKey = 'service-role-secret-sentinel';
const initializationSecret = Buffer.alloc(32, 9).toString('base64url');
const settings = {
  agency_name: 'Test Demo', assistant_name: 'Ayla', default_currency: 'TRY', timezone: 'Europe/Istanbul',
  brand_color: null, logo_url: null, operating_hours: null,
} as unknown as AgencySettings;
const signingConfig = { activeKid: 'test', keys: { test: `utf8:${'s'.repeat(32)}` } };

function request(): Request {
  return new Request(`${origin}/api/demo/session/init`, {
    method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ embedToken: 'uqabai-demo-agency', initializationSecret }),
  });
}

function handler(fetcher: typeof fetch, timeoutMs = 15_000) {
  return createDemoSessionInitHandler({
    databaseConfig: { supabaseUrl: 'https://project.example.test', serviceRoleKey },
    appOrigin: origin, signingConfig, getAgencySettings: async () => settings, fetcher,
    reservationTimeoutMs: timeoutMs,
  });
}

const originalError = console.error;
const logs: string[] = [];
console.error = (...args: unknown[]) => { logs.push(args.map((arg) => typeof arg === 'string' ? arg : JSON.stringify(arg)).join(' ')); };
try {
  const networkFailure = handler(async () => {
    const cause = Object.assign(new Error(`Authorization: Bearer do-not-log ${serviceRoleKey} token=visitor-session +971501234567 visitor@example.test request-body=private-data`), { code: 'ECONNRESET' });
    throw new TypeError('fetch failed', { cause });
  });
  const networkResponse = await networkFailure(request());
  assert.equal(networkResponse.status, 503);
  const diagnostic = logs.join('\n');
  assert.match(diagnostic, /"name":"TypeError"/);
  assert.match(diagnostic, /"code":"ECONNRESET"/);
  assert.match(diagnostic, /"elapsedMs":\d+/);
  assert.match(diagnostic, /"timedOut":false/);
  for (const secret of [serviceRoleKey, initializationSecret, 'do-not-log', 'visitor-session', '+971501234567', 'visitor@example.test', 'private-data']) {
    assert(!diagnostic.includes(secret), `diagnostic must redact ${secret}`);
  }

  logs.length = 0;
  const timeout = handler(async (_input, init) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
  }), 10);
  const timeoutResponse = await timeout(request());
  assert.equal(timeoutResponse.status, 503);
  const timeoutDiagnostic = logs.join('\n');
  assert.match(timeoutDiagnostic, /"timedOut":true/);
  assert.match(timeoutDiagnostic, /"elapsedMs":\d+/);
  assert(!timeoutDiagnostic.includes(serviceRoleKey));
  assert(!timeoutDiagnostic.includes(initializationSecret));
} finally {
  console.error = originalError;
}

console.log('Demo session initialization diagnostics tests passed.');
