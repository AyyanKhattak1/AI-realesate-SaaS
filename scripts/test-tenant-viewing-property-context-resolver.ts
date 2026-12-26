import assert from 'node:assert/strict';
import type { SessionTokenPayload } from '../src/lib/security/session.ts';
import { TenantViewingPropertyContextResolver } from '../src/modules/tenant/tenant-viewing-property-context-resolver.ts';
import type { AIMessage } from '../src/types/providers.ts';
import type { ITenantConnectionFactory, ITenantDatabaseClient, TenantContext } from '../src/types/tenant.ts';

const agencyId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const conversationId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const sessionId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const origin = 'https://agency.example';
const greenwichId = '90000000-0000-4000-8000-000000000102';
const otherPropertyId = '90000000-0000-4000-8000-000000000103';

const context: TenantContext = {
  agency: {
    id: agencyId, slug: 'test', name: 'Test Agency', verifiedDomains: ['agency.example'],
    status: 'active', rateLimitRpm: 40, monthlyMessageQuota: 100,
    currentMonthMessageCount: 0, timezone: 'UTC',
  },
  resolvedAt: new Date('2026-12-01T00:00:00.000Z'),
};

function evidence(id: string, title: string): Record<string, unknown> {
  return {
    id, title, description: null, listingType: 'sale', propertyType: 'townhouse', status: 'available',
    isDemoSample: true, price: 21_800_000, currency: 'TRY', rentalFrequency: null,
    bedrooms: 3, bathrooms: 2, areaValue: 180, areaUnit: 'sqm', city: 'Istanbul',
    community: 'Besiktas', subCommunity: null, address: null, amenities: ['courtyard'],
    listingUrl: 'https://agency.example/properties/greenwich', lastVerifiedAt: null, freshness: 'unknown',
    evidence: { source: 'agency_catalog', agencyId, retrievedAt: '2026-12-01T00:00:00.000Z' },
  };
}

function toolHistory(properties: Record<string, unknown>[], source = 'agency_catalog'): AIMessage[] {
  return [
    { role: 'user', content: 'Show me properties.' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'call-1', name: 'search_properties', arguments: {} }] },
    {
      role: 'tool', name: 'search_properties', toolCallId: 'call-1',
      content: JSON.stringify({ success: true, source, data: { properties } }),
    },
  ];
}

function fixture(options: {
  validation?: 'valid' | 'invalid' | 'mismatch';
  validatedAgencyId?: string;
  validatedOrigin?: string;
  history?: AIMessage[];
  clientAgencyId?: string;
} = {}) {
  const lookups: Array<[string, string]> = [];
  const validations: Array<[TenantContext, string, string, string | undefined]> = [];
  const client = { agencyId: options.clientAgencyId ?? agencyId } as ITenantDatabaseClient;
  const connectionCalls: TenantContext[] = [];
  const connectionFactory: ITenantConnectionFactory = {
    async getDatabaseClient(receivedContext) { connectionCalls.push(receivedContext); return client; },
  };
  const sessions = {
    async validate(receivedContext: TenantContext, receivedOrigin: string, token: string, purpose?: string) {
      validations.push([receivedContext, receivedOrigin, token, purpose]);
      if (options.validation === 'invalid') return { outcome: 'invalid_session' as const };
      return {
        outcome: 'valid' as const,
        payload: {
          v: 1, kid: 'test-key', aud: 'uqab:widget:chat', pur: 'session', sat: 1,
          sid: sessionId, cid: conversationId,
          aid: options.validatedAgencyId ?? agencyId,
          ori: options.validatedOrigin ?? (options.validation === 'mismatch' ? 'https://other.example' : receivedOrigin),
          iat: 1, exp: 2,
        } satisfies SessionTokenPayload,
      };
    },
  };
  const resolver = new TenantViewingPropertyContextResolver({
    sessions,
    connectionFactory,
    conversationStoreFactory: () => ({
      async getHistory(receivedAgencyId: string, receivedConversationId: string) {
        lookups.push([receivedAgencyId, receivedConversationId]);
        return options.history ?? toolHistory([evidence(greenwichId, 'Greenwich')]);
      },
    }),
  });
  return { resolver, lookups, validations, connectionCalls };
}

let passed = 0;
async function test(name: string, run: () => void | Promise<void>): Promise<void> {
  await run();
  passed++;
  process.stdout.write(`  ✓ ${name}\n`);
}

process.stdout.write('\nTenant viewing property context resolver tests\n');

await test('resolves Greenwich from a valid session and uses validated tenant and conversation IDs for history', async () => {
  const f = fixture();
  const result = await f.resolver.resolve(context, origin, 'signed-session-token');
  assert.equal(result.outcome, 'resolved');
  if (result.outcome === 'resolved') {
    assert.equal(result.property.id, greenwichId);
    assert.equal(result.sessionId, sessionId);
    assert.equal(result.conversationId, conversationId);
  }
  assert.deepEqual(f.validations, [[context, origin, 'signed-session-token', 'lead_contact']]);
  assert.deepEqual(f.lookups, [[agencyId, conversationId]]);
  assert.deepEqual(f.connectionCalls, [context]);
});

await test('rejects an invalid session without loading conversation history', async () => {
  const f = fixture({ validation: 'invalid' });
  assert.deepEqual(await f.resolver.resolve(context, origin, 'invalid-token'), { outcome: 'invalid_session' });
  assert.deepEqual(f.lookups, []);
  assert.deepEqual(f.connectionCalls, []);
});

await test('rejects a session tenant or origin mismatch before history access', async () => {
  for (const options of [
    { validatedAgencyId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' },
    { validation: 'mismatch' as const },
  ]) {
    const f = fixture(options);
    assert.deepEqual(await f.resolver.resolve(context, origin, 'signed-session-token'), { outcome: 'invalid_session' });
    assert.deepEqual(f.lookups, []);
  }
});

await test('rejects missing or unverified property evidence', async () => {
  const noCandidates = fixture({ history: toolHistory([]) });
  assert.deepEqual(await noCandidates.resolver.resolve(context, origin, 'token'), { outcome: 'property_missing' });
  const untrusted = fixture({ history: toolHistory([evidence(greenwichId, 'Greenwich')], 'browser_supplied') });
  assert.deepEqual(await untrusted.resolver.resolve(context, origin, 'token'), { outcome: 'property_missing' });
});

await test('rejects multiple verified candidates when no selector is supplied', async () => {
  const f = fixture({ history: toolHistory([evidence(greenwichId, 'Greenwich'), evidence(otherPropertyId, 'Other')]) });
  assert.deepEqual(await f.resolver.resolve(context, origin, 'token'), { outcome: 'property_ambiguous' });
});

await test('resolves a selector that matches one verified candidate', async () => {
  const f = fixture({ history: toolHistory([evidence(greenwichId, 'Greenwich'), evidence(otherPropertyId, 'Other')]) });
  const result = await f.resolver.resolve(context, origin, 'token', otherPropertyId);
  assert.equal(result.outcome, 'resolved');
  if (result.outcome === 'resolved') assert.equal(result.property.id, otherPropertyId);
});

await test('does not let an arbitrary browser selector introduce a property', async () => {
  const f = fixture();
  assert.deepEqual(
    await f.resolver.resolve(context, origin, 'token', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'),
    { outcome: 'property_untrusted' },
  );
});

await test('fails closed when the database client belongs to another tenant', async () => {
  const f = fixture({ clientAgencyId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' });
  assert.deepEqual(await f.resolver.resolve(context, origin, 'token'), { outcome: 'invalid_session' });
  assert.deepEqual(f.lookups, []);
});

process.stdout.write(`Passed ${passed} tenant viewing property context resolver tests.\n`);
