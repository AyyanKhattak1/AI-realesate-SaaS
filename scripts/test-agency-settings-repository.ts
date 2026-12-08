import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  AgencySettingsConfigurationError,
  ISO_4217_LIST_ONE_CODES,
  SupabaseTenantAgencySettingsRepository,
  parseAgencySettingsRow,
} from '../src/modules/tenant/agency-settings-repository.ts';
import type { ITenantDatabaseClient, TenantContext } from '../src/types/tenant.ts';

const agencyA = '10000000-0000-4000-8000-000000000001';
const agencyB = '20000000-0000-4000-8000-000000000002';
const emailCases = JSON.parse(await readFile(new URL('./fixtures/notification-email-validation-cases.json', import.meta.url), 'utf8')) as { valid: string[]; invalid: string[] };

function context(agencyId = agencyA, name = 'Agency Alpha'): TenantContext {
  return {
    agency: {
      id: agencyId,
      slug: 'agency',
      name,
      verifiedDomains: ['example.test'],
      status: 'active',
      rateLimitRpm: 60,
      monthlyMessageQuota: 100,
      currentMonthMessageCount: 0,
      timezone: 'Asia/Dubai',
    },
    resolvedAt: new Date('2026-11-26T00:00:00.000Z'),
  };
}

function settings(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: '90000000-0000-4000-8000-000000000001',
    is_singleton: true,
    agency_name: 'Agency Alpha',
    brand_color: null,
    logo_url: null,
    primary_contact_email: null,
    primary_contact_phone: null,
    timezone: 'Europe/London',
    default_currency: 'GBP',
    assistant_name: 'Alpha Assistant',
    assistant_instructions: null,
    assistant_personality: null,
    operating_hours: {},
    qualification_criteria: {},
    fallback_contact_info: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function client(agencyId: string, rows: unknown[], error: unknown | null = null): ITenantDatabaseClient {
  let filtered = rows;
  let rowLimit = Infinity;
  const builder = {
    eq: (column: string, value: unknown) => {
      filtered = filtered.filter((row) => (row as Record<string, unknown>)[column] === value);
      return builder;
    },
    limit: (value: number) => { rowLimit = value; return builder; },
    then: (resolve: (result: unknown) => unknown) => Promise.resolve({
      data: error ? null : filtered.slice(0, rowLimit),
      error,
    }).then(resolve),
  };
  return {
    agencyId,
    from: (() => ({ select: () => builder })) as unknown as ITenantDatabaseClient['from'],
    rpc: (() => Promise.resolve({ data: null, error: null })) as unknown as ITenantDatabaseClient['rpc'],
  };
}

function expectConfigurationError(operation: () => Promise<unknown> | unknown): Promise<void> {
  return Promise.resolve().then(operation).then(
    () => { throw new Error('Expected tenant settings validation to fail.'); },
    (error: unknown) => assert.ok(error instanceof AgencySettingsConfigurationError),
  );
}

let passed = 0;
async function test(name: string, operation: () => Promise<void>): Promise<void> {
  await operation();
  passed++;
  process.stdout.write(`  ✓ ${name}\n`);
}

await test('loads one valid settings row from the matching tenant client', async () => {
  const loaded = await new SupabaseTenantAgencySettingsRepository(client(agencyA, [settings()])).getSettings(context());
  assert.equal(loaded.default_currency, 'GBP');
  assert.equal(loaded.timezone, 'Europe/London');
});

await test('missing singleton row fails closed', async () => {
  await expectConfigurationError(() => new SupabaseTenantAgencySettingsRepository(client(agencyA, [])).getSettings(context()));
});

await test('database read errors fail closed without exposing database details', async () => {
  await expectConfigurationError(() => new SupabaseTenantAgencySettingsRepository(client(agencyA, [], { message: 'private database detail' })).getSettings(context()));
});

await test('multiple singleton rows fail closed', async () => {
  await expectConfigurationError(() => new SupabaseTenantAgencySettingsRepository(client(agencyA, [settings(), settings({ id: '90000000-0000-4000-8000-000000000002' })])).getSettings(context()));
});

await test('notification recipient settings use the shared valid and invalid address cases', async () => {
  for (const address of emailCases.valid) {
    const loaded = await new SupabaseTenantAgencySettingsRepository(client(agencyA, [settings({ primary_contact_email: address })])).getSettings(context());
    assert.equal(loaded.primary_contact_email, address);
  }
  for (const address of emailCases.invalid) {
    await expectConfigurationError(() => new SupabaseTenantAgencySettingsRepository(client(agencyA, [settings({ primary_contact_email: address })])).getSettings(context()));
  }
});

await test('invalid currency fails closed', async () => {
  for (const currency of ['ZZZ', 'US', 'gbp', '', 'gBP', '123', 'GB-P']) {
    await expectConfigurationError(() => new SupabaseTenantAgencySettingsRepository(client(agencyA, [settings({ default_currency: currency })])).getSettings(context()));
  }
});

await test('accepts configured ISO 4217 List One currency and fund codes', async () => {
  for (const currency of ['GBP', 'TRY', 'USD', 'XAF', 'XDR']) {
    const loaded = await new SupabaseTenantAgencySettingsRepository(client(agencyA, [settings({ default_currency: currency })])).getSettings(context());
    assert.equal(loaded.default_currency, currency);
  }
});

await test('maintained ISO 4217 List One set has 178 unique codes', async () => {
  assert.equal(ISO_4217_LIST_ONE_CODES.size, 178);
});

await test('invalid timezone fails closed', async () => {
  await expectConfigurationError(() => new SupabaseTenantAgencySettingsRepository(client(agencyA, [settings({ timezone: 'Mars/Olympus' })])).getSettings(context()));
});

await test('malformed required fields fail closed', async () => {
  const malformed = settings();
  delete malformed['assistant_name'];
  await expectConfigurationError(() => new SupabaseTenantAgencySettingsRepository(client(agencyA, [malformed])).getSettings(context()));
});

await test('settings agency identity must match the resolved tenant identity', async () => {
  await expectConfigurationError(() => new SupabaseTenantAgencySettingsRepository(client(agencyA, [settings({ agency_name: 'Another Agency' })])).getSettings(context()));
});

await test('tenant A settings cannot be read through tenant B context/client', async () => {
  const tenantARepository = new SupabaseTenantAgencySettingsRepository(client(agencyA, [settings()]));
  await expectConfigurationError(() => tenantARepository.getSettings(context(agencyB, 'Agency Alpha')));
  await expectConfigurationError(() => new SupabaseTenantAgencySettingsRepository(client(agencyB, [settings()])).getSettings(context(agencyB, 'Agency Bravo')));
});

await test('empty optional hours and qualification remain explicitly unconfigured', async () => {
  const parsed = parseAgencySettingsRow(settings({ operating_hours: {}, qualification_criteria: {} }));
  assert.deepEqual(parsed.operating_hours, {});
  assert.deepEqual(parsed.qualification_criteria, {});
});

process.stdout.write(`\nAgency settings repository tests passed: ${passed}\n`);
