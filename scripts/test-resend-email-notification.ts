import assert from 'node:assert/strict';
import {
  ResendEmailNotification,
  type ResendEmailClient,
} from '../src/providers/integrations/resend-email-notification.ts';

type SendResult = Awaited<ReturnType<ResendEmailClient['emails']['send']>>;
type SendCall = { payload: unknown; options: unknown };

const testConfig = {
  RESEND_API_KEY: 'test-resend-api-key-never-log',
  RESEND_FROM_EMAIL: 'notifications@example.test',
};

function clientReturning(result: SendResult, calls: SendCall[] = []): ResendEmailClient {
  return {
    emails: {
      async send(payload, options) {
        calls.push({ payload, options });
        return result;
      },
    },
  };
}

function successResult(id = 'email_123'): SendResult {
  return { data: { id }, error: null, headers: null };
}

function errorResult(name: string, statusCode: number | null): SendResult {
  return {
    data: null,
    error: { name, statusCode, message: 'provider detail includes test-resend-api-key-never-log' },
    headers: null,
  } as SendResult;
}

const validPayload = {
  channel: 'email' as const,
  recipient: 'agency@example.test',
  subject: 'A new inquiry',
  content: 'A visitor requested contact.',
  idempotencyKey: 'tenant-event/evt_123',
};

let passed = 0;
const failures: string[] = [];

async function test(name: string, run: () => void | Promise<void>): Promise<void> {
  try {
    await run();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    failures.push(name);
    console.error(`FAIL ${name}: ${error instanceof Error ? error.message : 'unknown failure'}`);
  }
}

await test('sends caller-provided subject and plain text with validated sender', async () => {
  const calls: SendCall[] = [];
  const adapter = new ResendEmailNotification({
    apiKey: testConfig.RESEND_API_KEY,
    fromEmail: testConfig.RESEND_FROM_EMAIL,
    client: clientReturning(successResult(), calls),
  });
  assert.deepEqual(await adapter.sendNotification(validPayload), { status: 'sent', messageId: 'email_123' });
  assert.deepEqual(calls[0]?.payload, {
    from: testConfig.RESEND_FROM_EMAIL,
    to: validPayload.recipient,
    subject: validPayload.subject,
    text: validPayload.content,
  });
});

await test('reports missing API key without constructing or exposing a provider client', async () => {
  const adapter = new ResendEmailNotification({ fromEmail: testConfig.RESEND_FROM_EMAIL, getConfig: () => ({}) });
  const result = await adapter.sendNotification(validPayload);
  assert.equal(result.status, 'failed');
  if (result.status === 'failed') {
    assert.equal(result.error.code, 'CONFIGURATION_MISSING');
    assert.match(result.error.message, /RESEND_API_KEY/);
    assert.equal(result.error.retryable, false);
  }
});

await test('reports missing sender address clearly', async () => {
  const adapter = new ResendEmailNotification({ apiKey: testConfig.RESEND_API_KEY, getConfig: () => ({}) });
  const result = await adapter.sendNotification(validPayload);
  assert.equal(result.status, 'failed');
  if (result.status === 'failed') {
    assert.equal(result.error.code, 'CONFIGURATION_MISSING');
    assert.match(result.error.message, /RESEND_FROM_EMAIL/);
  }
});

await test('rejects malformed server configuration without exposing configuration values', async () => {
  const adapter = new ResendEmailNotification({ apiKey: 'secret with spaces', fromEmail: 'bad sender' });
  const result = await adapter.sendNotification(validPayload);
  assert.equal(result.status, 'failed');
  if (result.status === 'failed') {
    assert.equal(result.error.code, 'CONFIGURATION_INVALID');
    assert.doesNotMatch(JSON.stringify(result), /secret with spaces|bad sender/);
  }
});

await test('maps provider rejection to a permanent typed failure', async () => {
  const adapter = new ResendEmailNotification({
    apiKey: testConfig.RESEND_API_KEY,
    fromEmail: testConfig.RESEND_FROM_EMAIL,
    client: clientReturning(errorResult('validation_error', 422)),
  });
  const result = await adapter.sendNotification(validPayload);
  assert.equal(result.status, 'failed');
  if (result.status === 'failed') {
    assert.equal(result.error.code, 'PROVIDER_REJECTED');
    assert.equal(result.error.statusCode, 422);
    assert.equal(result.error.retryable, false);
    assert.doesNotMatch(JSON.stringify(result), /test-resend-api-key-never-log|provider detail/);
  }
});

await test('maps rate limits to retryable provider failures', async () => {
  const adapter = new ResendEmailNotification({
    apiKey: testConfig.RESEND_API_KEY,
    fromEmail: testConfig.RESEND_FROM_EMAIL,
    client: clientReturning(errorResult('rate_limit_exceeded', 429)),
  });
  const result = await adapter.sendNotification(validPayload);
  assert.equal(result.status, 'failed');
  if (result.status === 'failed') {
    assert.equal(result.error.code, 'PROVIDER_RATE_LIMITED');
    assert.equal(result.error.retryable, true);
  }
});

await test('maps server errors to retryable provider-unavailable failures', async () => {
  const adapter = new ResendEmailNotification({
    apiKey: testConfig.RESEND_API_KEY,
    fromEmail: testConfig.RESEND_FROM_EMAIL,
    client: clientReturning(errorResult('internal_server_error', 503)),
  });
  const result = await adapter.sendNotification(validPayload);
  assert.equal(result.status, 'failed');
  if (result.status === 'failed') {
    assert.equal(result.error.code, 'PROVIDER_UNAVAILABLE');
    assert.equal(result.error.retryable, true);
  }
});

await test('maps timeout and network failures to retryable results', async () => {
  const timedOutClient: ResendEmailClient = {
    emails: {
      send: (_payload, options) => new Promise((resolve) => {
        options?.signal?.addEventListener('abort', () => resolve(errorResult('application_error', null)), { once: true });
      }),
    },
  };
  const timeoutAdapter = new ResendEmailNotification({
    apiKey: testConfig.RESEND_API_KEY,
    fromEmail: testConfig.RESEND_FROM_EMAIL,
    client: timedOutClient,
    timeoutMs: 1,
  });
  const timeoutResult = await timeoutAdapter.sendNotification(validPayload);
  assert.equal(timeoutResult.status, 'failed');
  if (timeoutResult.status === 'failed') {
    assert.equal(timeoutResult.error.code, 'PROVIDER_TIMEOUT');
    assert.equal(timeoutResult.error.retryable, true);
  }

  const networkAdapter = new ResendEmailNotification({
    apiKey: testConfig.RESEND_API_KEY,
    fromEmail: testConfig.RESEND_FROM_EMAIL,
    client: { emails: { send: async () => { throw new Error('transport includes test-resend-api-key-never-log'); } } },
  });
  const networkResult = await networkAdapter.sendNotification(validPayload);
  assert.equal(networkResult.status, 'failed');
  if (networkResult.status === 'failed') {
    assert.equal(networkResult.error.code, 'PROVIDER_NETWORK_ERROR');
    assert.equal(networkResult.error.retryable, true);
    assert.doesNotMatch(JSON.stringify(networkResult), /test-resend-api-key-never-log|transport includes/);
  }
});

await test('forwards the stable idempotency key through the official SDK request options', async () => {
  const calls: SendCall[] = [];
  const adapter = new ResendEmailNotification({
    apiKey: testConfig.RESEND_API_KEY,
    fromEmail: testConfig.RESEND_FROM_EMAIL,
    client: clientReturning(successResult(), calls),
  });
  await adapter.sendNotification(validPayload);
  assert.equal((calls[0]?.options as { idempotencyKey?: string }).idempotencyKey, validPayload.idempotencyKey);
});

await test('does not log secrets or provider response details', async () => {
  const logs: string[] = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  console.log = (...args: unknown[]) => logs.push(args.join(' '));
  console.warn = (...args: unknown[]) => logs.push(args.join(' '));
  console.error = (...args: unknown[]) => logs.push(args.join(' '));
  try {
    const adapter = new ResendEmailNotification({
      apiKey: testConfig.RESEND_API_KEY,
      fromEmail: testConfig.RESEND_FROM_EMAIL,
      client: clientReturning(errorResult('validation_error', 422)),
    });
    await adapter.sendNotification(validPayload);
  } finally {
    console.log = original.log;
    console.warn = original.warn;
    console.error = original.error;
  }
  assert.deepEqual(logs, []);
});

console.log(`\n${passed} passed; ${failures.length} failed`);
if (failures.length) process.exitCode = 1;
