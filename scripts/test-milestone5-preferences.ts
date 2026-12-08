import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  AIEngine,
  ChatService,
  ConversationContext,
  InMemoryConversationStore,
  InMemoryIdempotencyManager,
  TOOL_NAMES,
  ToolExecutor,
  ToolRegistry,
  TurnMutex,
  agencyInstructionConfigFromSettings,
  applyConversationPreferenceUpdate,
  buildSystemInstructions,
  createDefaultAgencySettings,
  createEmptyConversationPreferencesSnapshot,
  mergePreferencesWithSearchFilters,
  reconstructLatestConversationPreferences,
  updateConversationPreferencesInputSchema,
  type ToolExecutorServices,
} from '../src/modules/chat/index.ts';
import { MockAIProvider } from '../src/providers/ai/mock-provider.ts';
import { TenantPropertyService } from '../src/modules/properties/tenant-property-service.ts';
import { DemoPropertyService } from '../src/modules/demo/demo-property-service.ts';
import { SupabaseTenantConversationStore } from '../src/modules/tenant/supabase-tenant-conversation-store.ts';
import { DEMO_AGENCY_ID, DEMO_AGENCY_EMBED_TOKEN } from '../src/modules/demo/demo-agency-identity.ts';
import { createDemoRuntime } from '../src/modules/demo/demo-runtime.ts';
import { createSessionToken } from '../src/lib/security/session.ts';
import { CONVERSATION_PREFERENCES_SCHEMA_VERSION } from '../src/types/preferences.ts';
import type { PropertySearchRequest } from '../src/types/api.ts';
import type { AgencySettings, Property } from '../src/types/database.ts';
import type { LeadQualificationRequest, LeadQualificationResponse } from '../src/types/leads.ts';
import type { ITenantDatabaseClient, TenantContext } from '../src/types/tenant.ts';

let passed = 0;
async function test(name: string, run: () => void | Promise<void>): Promise<void> {
  await run();
  passed++;
  console.log(`  PASS  ${name}`);
}

const AGENCY_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const AGENCY_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CONV_A = '11111111-1111-4111-8111-111111111111';
const CONV_B = '22222222-2222-4222-8222-222222222222';
const SESS_A = '33333333-3333-4333-8333-333333333333';

function enqueuePlan(provider: MockAIProvider, plan: Record<string, unknown>): void {
  provider.enqueue({ content: '', finishReason: 'tool_calls', toolCalls: [{
    id: randomUUID(), name: TOOL_NAMES.FINALIZE_RESPONSE,
    arguments: { version: 'response_plan@1', ...plan },
  }] });
}

function makeContext(agencyId = AGENCY_A): TenantContext {
  return {
    agency: {
      id: agencyId,
      slug: 'agency-a',
      name: 'Agency A Realty',
      verifiedDomains: ['agency-a.example'],
      status: 'active',
      rateLimitRpm: 60,
      monthlyMessageQuota: 1000,
      currentMonthMessageCount: 0,
      timezone: 'Europe/London',
    },
    resolvedAt: new Date('2026-11-26T12:00:00.000Z'),
  };
}

function makeSampleProperty(patch: Partial<Property> = {}): Property {
  return {
    id: '99999999-9999-4999-8999-999999999999',
    source_id: null,
    external_id: 'DEMO-M5-1',
    title: 'DEMO SAMPLE - Kensington Apartment',
    slug: 'demo-kensington-apt',
    description: 'Two bedroom flat with balcony and gym access.',
    listing_type: 'sale',
    property_type: 'apartment',
    status: 'available',
    price: 950000,
    currency: 'GBP',
    rental_frequency: null,
    bedrooms: 2,
    bathrooms: 2.5,
    area_value: 1100,
    area_unit: 'sqft',
    address: '10 High Street',
    city: 'London',
    community: 'Kensington',
    sub_community: null,
    latitude: null,
    longitude: null,
    amenities: ['gym', 'concierge'],
    features: {},
    listing_url: 'https://agency-a.example/listings/1',
    is_demo_sample: true,
    featured: true,
    last_synced_at: null,
    last_verified_at: null,
    verification_status: 'unknown',
    published_at: '2026-11-01T00:00:00.000Z',
    created_at: '2026-11-01T00:00:00.000Z',
    updated_at: '2026-11-01T00:00:00.000Z',
    ...patch,
  };
}

function makeServices(overrides: {
  searchProperties?: (ctx: TenantContext, req: PropertySearchRequest) => Promise<Property[]>;
  qualifyLead?: (ctx: TenantContext, req: LeadQualificationRequest) => Promise<LeadQualificationResponse>;
  qualificationMode?: 'lead_service' | 'conversation_history';
} = {}): ToolExecutorServices {
  return {
    qualificationMode: overrides.qualificationMode ?? 'conversation_history',
    propertyService: {
      searchProperties: async (ctx, req) => {
        const props = overrides.searchProperties
          ? await overrides.searchProperties(ctx, req)
          : [makeSampleProperty()];
        return {
          properties: props,
          total: props.length,
          page: req.filters.page,
          limit: req.filters.limit,
          totalPages: props.length > 0 ? 1 : 0,
        };
      },
      getPropertyById: async () => makeSampleProperty(),
    },
    leadService: {
      qualifyLead: overrides.qualifyLead ?? (async (_ctx, req) => ({
        leadId: '44444444-4444-4444-8444-444444444444',
        qualificationStatus: 'qualified',
        isNewLead: true,
        savedCriteria: req,
      })),
      captureLead: async () => { throw new Error('not used'); },
      getLeadById: async () => null,
    },
    appointmentService: {
      findAvailableSlots: async () => [],
      bookViewing: async () => { throw new Error('not used'); },
      rescheduleViewing: async () => { throw new Error('not used'); },
      getActiveSchedules: async () => [],
      getAppointmentById: async () => null,
    },
  };
}

console.log('\n=== MILESTONE 5: TYPED CONVERSATION PREFERENCES ===');

await test('1. Schema rejects unsupported size, furnishing, sub-community, maxBathrooms, and untrusted metadata', () => {
  const quote = 'I want a place in London';
  assert.equal(updateConversationPreferencesInputSchema.safeParse({ set: { city: 'London', size: 1200 }, evidenceQuote: quote }).success, false);
  assert.equal(updateConversationPreferencesInputSchema.safeParse({ set: { city: 'London', minArea: 1000 }, evidenceQuote: quote }).success, false);
  assert.equal(updateConversationPreferencesInputSchema.safeParse({ set: { city: 'London', furnishing: 'furnished' }, evidenceQuote: quote }).success, false);
  assert.equal(updateConversationPreferencesInputSchema.safeParse({ set: { city: 'London', subCommunity: 'South Kensington' }, evidenceQuote: quote }).success, false);
  assert.equal(updateConversationPreferencesInputSchema.safeParse({ set: { city: 'London', maxBathrooms: 3 }, evidenceQuote: quote }).success, false);
  assert.equal(updateConversationPreferencesInputSchema.safeParse({ set: { city: 'London' }, source: 'model', evidenceQuote: quote }).success, false);
  assert.equal(updateConversationPreferencesInputSchema.safeParse({ set: { city: 'London' }, strength: 'soft', evidenceQuote: quote }).success, false);
  assert.equal(updateConversationPreferencesInputSchema.safeParse({ set: { city: 'London' }, agencyId: AGENCY_B, evidenceQuote: quote }).success, false);
  assert.equal(updateConversationPreferencesInputSchema.safeParse({ set: { city: 'London' }, conversationId: CONV_B, evidenceQuote: quote }).success, false);
  assert.equal(updateConversationPreferencesInputSchema.safeParse({ set: { city: null }, evidenceQuote: quote }).success, false);
});

await test('2. Schema rejects invalid values, empty updates, duplicate clears, set+clear conflict, and bad ranges', () => {
  const quote = 'Valid quote from user';
  assert.equal(updateConversationPreferencesInputSchema.safeParse({ evidenceQuote: quote }).success, false);
  assert.equal(updateConversationPreferencesInputSchema.safeParse({ set: {}, evidenceQuote: quote }).success, false);
  assert.equal(updateConversationPreferencesInputSchema.safeParse({ clear: [], evidenceQuote: quote }).success, false);
  assert.equal(updateConversationPreferencesInputSchema.safeParse({ clear: ['city', 'city'], evidenceQuote: quote }).success, false);
  assert.equal(updateConversationPreferencesInputSchema.safeParse({ set: { city: 'Dubai' }, clear: ['city'], evidenceQuote: quote }).success, false);
  assert.equal(updateConversationPreferencesInputSchema.safeParse({ set: { minBedrooms: 3, maxBedrooms: 2 }, evidenceQuote: quote }).success, false);
  assert.equal(updateConversationPreferencesInputSchema.safeParse({ set: { minBedrooms: 2.5 }, evidenceQuote: quote }).success, false);
  assert.equal(updateConversationPreferencesInputSchema.safeParse({ set: { minBathrooms: -1 }, evidenceQuote: quote }).success, false);
  assert.equal(updateConversationPreferencesInputSchema.safeParse({ set: { budget: { currency: 'ZZZ', maxPrice: 100 } }, evidenceQuote: quote }).success, false);
  assert.equal(updateConversationPreferencesInputSchema.safeParse({ set: { budget: { currency: 'GBP' } }, evidenceQuote: quote }).success, false);
  assert.equal(updateConversationPreferencesInputSchema.safeParse({ set: { budget: { minPrice: 500, maxPrice: 400, currency: 'GBP' } }, evidenceQuote: quote }).success, false);
  assert.equal(updateConversationPreferencesInputSchema.safeParse({ set: { minBathrooms: 1.5 }, evidenceQuote: quote }).success, true);
});

await test('3. Evidence quote verification requires exact trimmed substring <= 300 chars from current visitor message', () => {
  const base = createEmptyConversationPreferencesSnapshot(AGENCY_A, CONV_A);
  const msg = 'I am looking to buy a 2 bedroom flat in London with 1.5 bathrooms.';

  // Empty, whitespace, over 300 chars, paraphrase, wrong case, missing currentUserMessage
  assert.equal(
    applyConversationPreferenceUpdate({ previousSnapshot: base, rawInput: { set: { city: 'London' }, evidenceQuote: '   ' }, currentUserMessage: msg, agencyId: AGENCY_A, conversationId: CONV_A }).success,
    false
  );
  const longMsg = 'a'.repeat(305);
  assert.equal(
    applyConversationPreferenceUpdate({ previousSnapshot: base, rawInput: { set: { city: 'London' }, evidenceQuote: 'a'.repeat(301) }, currentUserMessage: longMsg, agencyId: AGENCY_A, conversationId: CONV_A }).success,
    false
  );
  assert.equal(
    applyConversationPreferenceUpdate({ previousSnapshot: base, rawInput: { set: { city: 'London' }, evidenceQuote: '2 bed flat in london' }, currentUserMessage: msg, agencyId: AGENCY_A, conversationId: CONV_A }).success,
    false
  );
  assert.equal(
    applyConversationPreferenceUpdate({ previousSnapshot: base, rawInput: { set: { city: 'London' }, evidenceQuote: 'London' }, currentUserMessage: undefined, agencyId: AGENCY_A, conversationId: CONV_A }).success,
    false
  );

  // Valid trimmed quote up to 300 chars succeeds with server-generated provenance
  const valid = applyConversationPreferenceUpdate({
    previousSnapshot: base,
    rawInput: { set: { listingType: 'sale', city: 'London', minBathrooms: 1.5 }, evidenceQuote: '  buy a 2 bedroom flat in London with 1.5 bathrooms  ' },
    currentUserMessage: msg,
    agencyId: AGENCY_A,
    conversationId: CONV_A,
    now: '2026-11-26T12:00:00.000Z',
  });
  assert.equal(valid.success, true);
  if (valid.success) {
    assert.equal(valid.snapshot.version, CONVERSATION_PREFERENCES_SCHEMA_VERSION);
    assert.equal(valid.snapshot.fields.city.state, 'set');
    if (valid.snapshot.fields.city.state === 'set') {
      assert.equal(valid.snapshot.fields.city.provenance.source, 'visitor_message');
      assert.equal(valid.snapshot.fields.city.provenance.strength, 'hard');
      assert.equal(valid.snapshot.fields.city.provenance.evidenceQuote, 'buy a 2 bedroom flat in London with 1.5 bathrooms');
    }
    assert.equal(valid.snapshot.fields.community.state, 'unset');
  }
});

await test('4. Set, clear, unset, omitted fields, atomic multi-field rejection, and previous snapshot preservation', () => {
  const s0 = createEmptyConversationPreferencesSnapshot(AGENCY_A, CONV_A);
  const r1 = applyConversationPreferenceUpdate({
    previousSnapshot: s0,
    rawInput: {
      set: {
        listingType: 'sale',
        city: 'London',
        maxBedrooms: 3,
        amenities: ['Pool', 'pool', ' Gym '],
        budget: { minPrice: 400000, maxPrice: 800000, currency: 'gbp' },
      },
      evidenceQuote: 'flat in London max 3 bedrooms',
    },
    currentUserMessage: 'Show me a flat in London max 3 bedrooms up to 800k',
    agencyId: AGENCY_A,
    conversationId: CONV_A,
  });
  assert.equal(r1.success, true);
  if (!r1.success) return;
  const s1 = r1.snapshot;
  assert.equal(s1.fields.amenities.state, 'set');
  if (s1.fields.amenities.state === 'set') {
    assert.deepEqual(s1.fields.amenities.value, ['Pool', 'Gym']);
  }
  assert.equal(s1.fields.budget.state, 'set');
  if (s1.fields.budget.state === 'set') {
    assert.equal(s1.fields.budget.value.currency, 'GBP');
  }

  // Invalid multi-field update: changing city + setting minBedrooms: 5 > existing maxBedrooms: 3
  // MUST reject atomically without changing city!
  const invalidMulti = applyConversationPreferenceUpdate({
    previousSnapshot: s1,
    rawInput: { set: { city: 'Dubai', minBedrooms: 5 }, evidenceQuote: 'Dubai with 5 bedrooms' },
    currentUserMessage: 'Try Dubai with 5 bedrooms',
    agencyId: AGENCY_A,
    conversationId: CONV_A,
  });
  assert.equal(invalidMulti.success, false);
  assert.equal(s1.fields.city.state === 'set' && s1.fields.city.value === 'London', true);

  // Valid field replacement + clear preserves unrelated fields (listingType, maxBedrooms, budget)
  const r2 = applyConversationPreferenceUpdate({
    previousSnapshot: s1,
    rawInput: {
      set: { city: 'Manchester' },
      clear: ['amenities', 'community'],
      evidenceQuote: 'Manchester instead and never mind amenities or community',
    },
    currentUserMessage: 'Actually Manchester instead and never mind amenities or community',
    agencyId: AGENCY_A,
    conversationId: CONV_A,
  });
  assert.equal(r2.success, true);
  if (!r2.success) return;
  const s2 = r2.snapshot;
  assert.equal(s2.fields.city.state === 'set' && s2.fields.city.value === 'Manchester', true);
  assert.equal(s2.fields.amenities.state, 'cleared');
  assert.equal(s2.fields.community.state, 'cleared');
  assert.equal(s2.fields.listingType.state === 'set' && s2.fields.listingType.value === 'sale', true);
  assert.equal(s2.fields.maxBedrooms.state === 'set' && s2.fields.maxBedrooms.value === 3, true);
  assert.equal(s2.fields.minBathrooms.state, 'unset');
});

await test('5. History reconstruction skips failed, malformed, wrong-version, and cross-tenant snapshots', () => {
  const validSnapshot = applyConversationPreferenceUpdate({
    previousSnapshot: createEmptyConversationPreferencesSnapshot(AGENCY_A, CONV_A),
    rawInput: { set: { city: 'London', minBathrooms: 2 }, evidenceQuote: 'London 2 baths' },
    currentUserMessage: 'London 2 baths',
    agencyId: AGENCY_A,
    conversationId: CONV_A,
  });
  assert.equal(validSnapshot.success, true);
  if (!validSnapshot.success) return;

  const ctx = new ConversationContext(AGENCY_A, CONV_A);
  ctx.loadHistory([
    { role: 'user', content: 'London 2 baths' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: TOOL_NAMES.UPDATE_CONVERSATION_PREFERENCES, arguments: {} }] },
    {
      role: 'tool',
      toolCallId: 'c1',
      name: TOOL_NAMES.UPDATE_CONVERSATION_PREFERENCES,
      content: JSON.stringify({ success: true, source: 'conversation_preferences', data: { snapshot: validSnapshot.snapshot } }),
    },
    { role: 'assistant', content: 'Updated.' },
    { role: 'user', content: 'Make it invalid' },
    {
      role: 'assistant',
      content: '',
      toolCalls: [
        { id: 'c2', name: TOOL_NAMES.UPDATE_CONVERSATION_PREFERENCES, arguments: {} },
        { id: 'c3', name: TOOL_NAMES.UPDATE_CONVERSATION_PREFERENCES, arguments: {} },
        { id: 'c4', name: TOOL_NAMES.UPDATE_CONVERSATION_PREFERENCES, arguments: {} },
        { id: 'c5', name: TOOL_NAMES.UPDATE_CONVERSATION_PREFERENCES, arguments: {} },
      ],
    },
    { role: 'tool', toolCallId: 'c2', name: TOOL_NAMES.UPDATE_CONVERSATION_PREFERENCES, content: JSON.stringify({ success: false, error: 'bad quote', code: 'VALIDATION_ERROR' }) },
    { role: 'tool', toolCallId: 'c3', name: TOOL_NAMES.UPDATE_CONVERSATION_PREFERENCES, content: '{malformed json' },
    {
      role: 'tool',
      toolCallId: 'c4',
      name: TOOL_NAMES.UPDATE_CONVERSATION_PREFERENCES,
      content: JSON.stringify({
        success: true,
        source: 'conversation_preferences',
        data: { snapshot: { ...validSnapshot.snapshot, agencyId: AGENCY_B } },
      }),
    },
    {
      role: 'tool',
      toolCallId: 'c5',
      name: TOOL_NAMES.UPDATE_CONVERSATION_PREFERENCES,
      content: JSON.stringify({
        success: true,
        source: 'conversation_preferences',
        data: { snapshot: { ...validSnapshot.snapshot, version: 'conversation_preferences@99' } },
      }),
    },
    { role: 'assistant', content: 'Please clarify.' },
  ]);

  const reconstructed = ctx.getLatestConversationPreferences();
  assert.equal(reconstructed.fields.city.state === 'set' && reconstructed.fields.city.value === 'London', true);
  assert.equal(reconstructed.fields.minBathrooms.state === 'set' && reconstructed.fields.minBathrooms.value === 2, true);

  // Verify window eviction preserves baseline snapshot across > maxMessages
  const trimmedCtx = new ConversationContext(AGENCY_A, CONV_A, { maxMessages: 4 });
  trimmedCtx.loadHistory([
    { role: 'user', content: 'London 2 baths' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: TOOL_NAMES.UPDATE_CONVERSATION_PREFERENCES, arguments: {} }] },
    {
      role: 'tool',
      toolCallId: 'c1',
      name: TOOL_NAMES.UPDATE_CONVERSATION_PREFERENCES,
      content: JSON.stringify({ success: true, source: 'conversation_preferences', data: { snapshot: validSnapshot.snapshot } }),
    },
    { role: 'assistant', content: 'Noted.' },
    { role: 'user', content: 'Turn 2' },
    { role: 'assistant', content: 'Reply 2' },
    { role: 'user', content: 'Turn 3' },
    { role: 'assistant', content: 'Reply 3' },
  ]);
  trimmedCtx.addUserMessage('Turn 4');
  const afterTrim = trimmedCtx.getLatestConversationPreferences();
  assert.equal(afterTrim.fields.city.state === 'set' && afterTrim.fields.city.value === 'London', true);
  assert.equal(reconstructLatestConversationPreferences([], AGENCY_A, CONV_A).fields.city.state, 'unset');
});

await test('6. Search merging, conflict detection, no silent override, and currency reconciliation with Milestone 3', async () => {
  const ctx = new ConversationContext(AGENCY_A, CONV_A);
  const prefRes = applyConversationPreferenceUpdate({
    previousSnapshot: ctx.getLatestConversationPreferences(),
    rawInput: {
      set: {
        listingType: 'sale',
        propertyTypes: ['apartment', 'penthouse'],
        city: 'London',
        community: 'Kensington',
        budget: { minPrice: 500000, maxPrice: 1200000, currency: 'GBP' },
        minBedrooms: 2,
        maxBedrooms: 4,
        minBathrooms: 2,
        amenities: ['gym'],
      },
      evidenceQuote: 'London Kensington 2-4 bed apartment or penthouse 500k-1.2M GBP 2+ bath gym',
    },
    currentUserMessage: 'Buy London Kensington 2-4 bed apartment or penthouse 500k-1.2M GBP 2+ bath gym',
    agencyId: AGENCY_A,
    conversationId: CONV_A,
  });
  assert.equal(prefRes.success, true);
  if (!prefRes.success) return;

  // Inherited defaults when search args are minimal + compatible narrowing + amenity union
  const mergedOk = mergePreferencesWithSearchFilters({
    preferences: prefRes.snapshot,
    qualifiedCriteria: {},
    searchArgs: { propertyType: 'apartment', minBedrooms: 3, maxPrice: 1000000, currency: 'GBP', amenities: ['concierge'], page: 1, limit: 5 },
  });
  assert.equal(mergedOk.ok, true);
  if (mergedOk.ok) {
    assert.equal(mergedOk.filters.listingType, 'sale');
    assert.equal(mergedOk.filters.propertyType, 'apartment');
    assert.equal(mergedOk.filters.city, 'London');
    assert.equal(mergedOk.filters.community, 'Kensington');
    assert.equal(mergedOk.filters.minPrice, 500000);
    assert.equal(mergedOk.filters.maxPrice, 1000000);
    assert.equal(mergedOk.filters.currency, 'GBP');
    assert.equal(mergedOk.filters.minBedrooms, 3);
    assert.equal(mergedOk.filters.maxBedrooms, 4);
    assert.equal(mergedOk.filters.minBathrooms, 2);
    assert.deepEqual(mergedOk.filters.amenities, ['gym', 'concierge']);
  }

  // Incompatible search filters trigger PREFERENCE_CONFLICT and never search
  const incompatibleCases: Array<{ label: string; args: Record<string, unknown>; expectedFields: string[] }> = [
    { label: 'listingType', args: { listingType: 'rent' }, expectedFields: ['listingType'] },
    { label: 'propertyType broaden', args: { propertyType: ['apartment', 'villa'] }, expectedFields: ['propertyTypes'] },
    { label: 'city', args: { city: 'Dubai' }, expectedFields: ['city'] },
    { label: 'community', args: { community: 'Chelsea' }, expectedFields: ['community'] },
    { label: 'minBedrooms lower', args: { minBedrooms: 1 }, expectedFields: ['minBedrooms'] },
    { label: 'maxBedrooms higher', args: { maxBedrooms: 5 }, expectedFields: ['maxBedrooms'] },
    { label: 'minBathrooms lower', args: { minBathrooms: 1 }, expectedFields: ['minBathrooms'] },
    { label: 'budget minPrice lower', args: { minPrice: 300000, currency: 'GBP' }, expectedFields: ['budget'] },
    { label: 'budget maxPrice higher', args: { maxPrice: 1500000, currency: 'GBP' }, expectedFields: ['budget'] },
    { label: 'search currency mismatch', args: { maxPrice: 900000, currency: 'AED' }, expectedFields: ['budget'] },
    { label: 'un-currencied bounds with active prefBudget', args: { minPrice: 600000 }, expectedFields: ['budget'] },
  ];
  for (const item of incompatibleCases) {
    let searchCalled = false;
    const executor = new ToolExecutor(makeServices({
      searchProperties: async () => { searchCalled = true; return []; },
    }));
    ctx.loadHistory([
      { role: 'user', content: 'Buy London Kensington 2-4 bed apartment or penthouse 500k-1.2M GBP 2+ bath gym' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'p1', name: TOOL_NAMES.UPDATE_CONVERSATION_PREFERENCES, arguments: {} }] },
      { role: 'tool', toolCallId: 'p1', name: TOOL_NAMES.UPDATE_CONVERSATION_PREFERENCES, content: JSON.stringify({ success: true, source: 'conversation_preferences', data: { snapshot: prefRes.snapshot } }) },
      { role: 'assistant', content: 'Saved.' },
    ]);
    const res = await executor.execute(TOOL_NAMES.SEARCH_PROPERTIES, { page: 1, limit: 5, ...item.args }, makeContext(AGENCY_A), undefined, {
      sessionId: SESS_A,
      conversationId: CONV_A,
      conversationContext: ctx,
      currentUserMessage: 'Search now',
    });
    assert.equal(res.success, false, `${item.label} should reject`);
    assert.equal(searchCalled, false, `${item.label} must not execute search`);
    if (!res.success) {
      assert.equal(res.code, 'PREFERENCE_CONFLICT', `${item.label} code`);
      for (const expectedField of item.expectedFields) {
        assert.equal(res.details?.conflicts?.some((c) => c.field === expectedField), true, `${item.label} conflict field ${expectedField}`);
      }
    }
  }

  // Cross-source currency conflict: qualified budget AED vs conversation preference budget GBP -> fail closed
  const crossSourceConflict = mergePreferencesWithSearchFilters({
    preferences: prefRes.snapshot,
    qualifiedCriteria: { budgetMax: 2000000, currency: 'AED' },
    searchArgs: { page: 1, limit: 5 },
  });
  assert.equal(crossSourceConflict.ok, false);
  if (!crossSourceConflict.ok) {
    assert.equal(crossSourceConflict.code, 'PREFERENCE_CONFLICT');
    assert.equal(crossSourceConflict.conflicts.some((c) => c.field === 'currency'), true);
  }

  // Same currency across both sources -> conversation budget supplies its own bounds and currency (NOT qualified bounds!)
  const sameCurrency = mergePreferencesWithSearchFilters({
    preferences: prefRes.snapshot,
    qualifiedCriteria: { budgetMin: 100000, budgetMax: 250000, currency: 'GBP' },
    searchArgs: { page: 1, limit: 5 },
  });
  assert.equal(sameCurrency.ok, true);
  if (sameCurrency.ok) {
    assert.equal(sameCurrency.filters.minPrice, 500000);
    assert.equal(sameCurrency.filters.maxPrice, 1200000);
    assert.equal(sameCurrency.filters.currency, 'GBP');
  }
});

await test('7. No implicit search on update + update followed by search in same tool sequence', async () => {
  let searchCount = 0;
  let observedFilters: PropertySearchRequest['filters'] | undefined;
  const provider = new MockAIProvider();

  // Turn 1: Preference update ONLY (must not trigger search_properties)
  provider.enqueue({
    content: '',
    finishReason: 'tool_calls',
    toolCalls: [{
      id: 'tc-pref-1',
      name: TOOL_NAMES.UPDATE_CONVERSATION_PREFERENCES,
      arguments: { set: { city: 'Dubai', listingType: 'sale' }, evidenceQuote: 'buy in Dubai' },
    }],
  });
  enqueuePlan(provider, { speechAct: 'acknowledge', acknowledgement: 'requirements' });

  // Turn 2: Visitor switches city and budget in one message; model emits update + search in SAME batch
  provider.enqueue({
    content: '',
    finishReason: 'tool_calls',
    toolCalls: [
      {
        id: 'tc-pref-2',
        name: TOOL_NAMES.UPDATE_CONVERSATION_PREFERENCES,
        arguments: {
          set: { city: 'London', minBathrooms: 2, budget: { maxPrice: 1000000, currency: 'GBP' } },
          evidenceQuote: 'actually London with 2 bathrooms under 1M GBP',
        },
      },
      {
        id: 'tc-search-2',
        name: TOOL_NAMES.SEARCH_PROPERTIES,
        arguments: { page: 1, limit: 5 },
      },
    ],
  });
  enqueuePlan(provider, { speechAct: 'present_results', propertyIds: ['99999999-9999-4999-8999-999999999999'] });

  const engine = new AIEngine(provider, makeServices({
    searchProperties: async (_ctx, req) => {
      searchCount++;
      observedFilters = req.filters;
      return [makeSampleProperty()];
    },
  }));

  const store = new InMemoryConversationStore();
  const chatService = new ChatService({
    aiEngine: engine,
    conversationStore: store,
    turnMutex: new TurnMutex(),
    idempotencyManager: new InMemoryIdempotencyManager(),
    defaultAgencySettings: createDefaultAgencySettings(makeContext(AGENCY_A)),
    requireAgencySettings: false,
  });

  const resp1 = await chatService.processChat(
    makeContext(AGENCY_A),
    { embedToken: 'tok', sessionId: SESS_A, message: 'I want to buy in Dubai' },
    { conversationId: CONV_A, idempotencyKey: randomUUID() }
  );
  assert.equal(searchCount, 0);
  assert.equal(resp1.suggestedProperties, undefined);

  const resp2 = await chatService.processChat(
    makeContext(AGENCY_A),
    { embedToken: 'tok', sessionId: SESS_A, message: 'Search: actually London with 2 bathrooms under 1M GBP' },
    { conversationId: CONV_A, idempotencyKey: randomUUID() }
  );
  assert.equal(searchCount, 1);
  assert.equal(observedFilters?.listingType, 'sale');
  assert.equal(observedFilters?.city, 'London');
  assert.equal(observedFilters?.minBathrooms, 2);
  assert.equal(observedFilters?.maxPrice, 1000000);
  assert.equal(observedFilters?.currency, 'GBP');
  assert.equal(resp2.suggestedProperties?.length, 1);
  provider.assertAllConsumed();
});

await test('8. AIEngine uses deterministic clarification after a preference conflict', async () => {
  const provider = new MockAIProvider();
  const ctx = new ConversationContext(AGENCY_A, CONV_A);
  const r = applyConversationPreferenceUpdate({
    previousSnapshot: createEmptyConversationPreferencesSnapshot(AGENCY_A, CONV_A),
    rawInput: { set: { city: 'Dubai' }, evidenceQuote: 'Dubai' },
    currentUserMessage: 'Dubai',
    agencyId: AGENCY_A,
    conversationId: CONV_A,
  });
  assert.equal(r.success, true);
  if (!r.success) return;

  ctx.loadHistory([
    { role: 'user', content: 'Dubai' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'p0', name: TOOL_NAMES.UPDATE_CONVERSATION_PREFERENCES, arguments: {} }] },
    { role: 'tool', toolCallId: 'p0', name: TOOL_NAMES.UPDATE_CONVERSATION_PREFERENCES, content: JSON.stringify({ success: true, source: 'conversation_preferences', data: { snapshot: r.snapshot } }) },
    { role: 'assistant', content: 'Saved Dubai.' },
  ]);

  provider.enqueue({
    content: '',
    finishReason: 'tool_calls',
    toolCalls: [{ id: 's1', name: TOOL_NAMES.SEARCH_PROPERTIES, arguments: { city: 'Abu Dhabi' } }],
  });
  enqueuePlan(provider, { speechAct: 'clarify', clarification: 'general' });

  const engine = new AIEngine(provider, makeServices());
  const response = await engine.processRequest(
    {
      conversationId: CONV_A,
      userMessage: 'Check Abu Dhabi',
      agencySettings: createDefaultAgencySettings(makeContext(AGENCY_A)),
      conversationContext: ctx,
    },
    makeContext(AGENCY_A)
  );
  assert.equal(response.message, 'Could you tell me a little more about what you need?');
});

await test('9. minBathrooms exists in model-facing search schema and reaches both TenantPropertyService and DemoPropertyService', async () => {
  const registry = new ToolRegistry();
  const searchDef = registry.getToolDefinitions().find((d) => d.name === TOOL_NAMES.SEARCH_PROPERTIES)!;
  assert.equal(Boolean(searchDef.parameters.properties.minBathrooms), true);
  assert.equal(searchDef.parameters.properties.maxBathrooms, undefined);
  assert.equal(registry.validateToolInput(TOOL_NAMES.SEARCH_PROPERTIES, { minBathrooms: 2.5 }).success, true);
  assert.equal(registry.validateToolInput(TOOL_NAMES.SEARCH_PROPERTIES, { maxBathrooms: 2 }).success, false);
  assert.equal(registry.validateToolInput(TOOL_NAMES.SEARCH_PROPERTIES, { size: 1200 }).success, false);
  assert.equal(registry.validateToolInput(TOOL_NAMES.SEARCH_PROPERTIES, { furnishing: 'furnished' }).success, false);
  assert.equal(registry.validateToolInput(TOOL_NAMES.SEARCH_PROPERTIES, { subCommunity: 'Mayfair' }).success, false);

  // TenantPropertyService minBathrooms forwarding
  const tenantGteCalls: Array<[string, unknown]> = [];
  const tenantClient = {
    agencyId: AGENCY_A,
    from: () => {
      const builder = {
        select: () => builder,
        eq: () => builder,
        in: () => builder,
        ilike: () => builder,
        gte: (col: string, val: unknown) => { tenantGteCalls.push([col, val]); return builder; },
        lte: () => builder,
        contains: () => builder,
        order: () => builder,
        range: async () => ({ data: [makeSampleProperty()], error: null, count: 1 }),
      };
      return builder;
    },
    rpc: async () => ({ data: null, error: null }),
  } as unknown as ITenantDatabaseClient;
  const tenantPropSvc = new TenantPropertyService({ client: tenantClient });
  await tenantPropSvc.searchProperties(makeContext(AGENCY_A), {
    embedToken: AGENCY_A,
    filters: { minBathrooms: 2.5, page: 1, limit: 5 },
  });
  assert.deepEqual(tenantGteCalls, [['bathrooms', 2.5]]);

  // DemoPropertyService minBathrooms filtering
  const demoPropSvc = new DemoPropertyService(
    { supabaseUrl: 'https://demo.supabase.co', serviceRoleKey: 'sb_secret_test' },
    async () => Response.json(
      [
        makeSampleProperty({ id: '10000000-0000-4000-8000-000000000001', bathrooms: 1.5, is_demo_sample: true }),
        makeSampleProperty({ id: '10000000-0000-4000-8000-000000000002', bathrooms: 2.5, is_demo_sample: true }),
        makeSampleProperty({ id: '10000000-0000-4000-8000-000000000003', bathrooms: null, is_demo_sample: true }),
      ],
      { headers: { 'content-range': '0-2/3' } }
    )
  );
  const demoResult = await demoPropSvc.searchProperties(makeContext(DEMO_AGENCY_ID), {
    embedToken: DEMO_AGENCY_EMBED_TOKEN,
    filters: { minBathrooms: 2.5, page: 1, limit: 10 },
  });
  assert.equal(demoResult.properties.length, 1);
  assert.equal(demoResult.properties[0]?.id, '10000000-0000-4000-8000-000000000002');
});

await test('10. qualify_lead and update_conversation_preferences remain independent', async () => {
  let qualifyCalls = 0;
  const provider = new MockAIProvider();
  provider.enqueue({
    content: '',
    finishReason: 'tool_calls',
    toolCalls: [{
      id: 'tc-pref',
      name: TOOL_NAMES.UPDATE_CONVERSATION_PREFERENCES,
      arguments: { set: { city: 'London' }, evidenceQuote: 'London' },
    }],
  });
  enqueuePlan(provider, { speechAct: 'acknowledge', acknowledgement: 'requirements' });

  const ctx = new ConversationContext(AGENCY_A, CONV_A);
  const engine = new AIEngine(provider, makeServices({
    qualificationMode: 'lead_service',
    qualifyLead: async (_ctx, req) => {
      qualifyCalls++;
      return { leadId: '44444444-4444-4444-8444-444444444444', qualificationStatus: 'qualified', isNewLead: true, savedCriteria: req };
    },
  }));
  await engine.processRequest(
    { conversationId: CONV_A, userMessage: 'I want London', agencySettings: createDefaultAgencySettings(makeContext(AGENCY_A)), conversationContext: ctx },
    makeContext(AGENCY_A)
  );
  assert.equal(qualifyCalls, 0);
  assert.equal(ctx.getLatestQualifiedLeadId(), null);

  // Executing qualify_lead does NOT alter ConversationPreferencesSnapshot
  const executor = new ToolExecutor(makeServices());
  await executor.execute(
    TOOL_NAMES.QUALIFY_LEAD,
    { intent: 'rent', targetLocations: ['Dubai'] },
    makeContext(AGENCY_A),
    undefined,
    { sessionId: SESS_A, conversationId: CONV_A, conversationContext: ctx, currentUserMessage: 'Actually rent in Dubai' }
  );
  const snap = ctx.getLatestConversationPreferences();
  assert.equal(snap.fields.city.state === 'set' && snap.fields.city.value === 'London', true);
  assert.equal(snap.fields.listingType.state, 'unset');
});

await test('11. Production/demo parity via SupabaseTenantConversationStore and createDemoRuntime', async () => {
  // Production store round-trip for preference snapshot
  const turns = new Map<string, Record<string, unknown>>();
  const messages: Array<Record<string, unknown>> = [];
  const prodDb = {
    agencyId: AGENCY_A,
    from: (table: string) => {
      const filters: Record<string, string> = {};
      const res = () => {
        if (table === 'conversation_turns') {
          const rows = [...turns.values()].filter((r) => Object.entries(filters).every(([k, v]) => r[k] === v));
          return { data: rows[0] ?? null, error: null };
        }
        if (table === 'messages') {
          const rows = messages.filter((r) => Object.entries(filters).every(([k, v]) => r[k] === v));
          return { data: rows, error: null };
        }
        return { data: null, error: null };
      };
      const q = {
        select: () => q,
        eq: (c: string, v: string) => { filters[c] = v; return q; },
        order: () => q,
        limit: () => q,
        maybeSingle: async () => res(),
        then: (resolve: (v: unknown) => unknown) => Promise.resolve(res()).then(resolve),
      };
      return q;
    },
    rpc: async (name: string, args: Record<string, unknown>) => {
      if (name === 'reserve_conversation_turn_v2') {
        const key = `${args.p_conversation_id}:${args.p_idempotency_key}`;
        const row = {
          id: randomUUID(),
          conversation_id: args.p_conversation_id,
          idempotency_key: args.p_idempotency_key,
          request_fingerprint: args.p_request_fingerprint,
          status: 'in_flight',
          response: null,
          recovery_reason: null,
          reserved_at: '2026-11-26T12:00:00.000Z',
          completed_at: null,
        };
        turns.set(key, row);
        return { data: { reservation_claimed: true, turn: row }, error: null };
      }
      if (name === 'complete_conversation_turn') {
        const key = `${args.p_conversation_id}:${args.p_idempotency_key}`;
        const row = turns.get(key)!;
        row.status = 'completed';
        row.response = args.p_response;
        row.completed_at = '2026-11-26T12:00:01.000Z';
        const payloadMsgs = args.p_messages as Array<Record<string, unknown>>;
        payloadMsgs.forEach((m, index) => {
          messages.push({
            id: `70000000-0000-4000-8000-${String(messages.length + 1).padStart(12, '0')}`,
            conversation_id: args.p_conversation_id,
            role: m.role,
            content: m.content,
            tool_calls: m.toolCalls ?? null,
            tool_call_id: m.toolCallId ?? null,
            metadata: m.metadata ?? {},
            created_at: '2026-11-26T12:00:01.000Z',
            turn_id: row.id,
            turn_ordinal: index,
          });
        });
        return { data: row, error: null };
      }
      return { data: null, error: null };
    },
  } as unknown as ITenantDatabaseClient;

  const prodStore = new SupabaseTenantConversationStore(prodDb);
  const prodProvider = new MockAIProvider()
    .enqueue({
      content: '',
      finishReason: 'tool_calls',
      toolCalls: [{ id: 'pt-1', name: TOOL_NAMES.UPDATE_CONVERSATION_PREFERENCES, arguments: { set: { city: 'London', minBathrooms: 2 }, evidenceQuote: 'London with 2 baths' } }],
    })
    .enqueue({ content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'pt-final-1', name: TOOL_NAMES.FINALIZE_RESPONSE, arguments: { version: 'response_plan@1', speechAct: 'acknowledge', acknowledgement: 'requirements' } }] })
    .enqueue({
      content: '',
      finishReason: 'tool_calls',
      toolCalls: [{ id: 'pt-2', name: TOOL_NAMES.SEARCH_PROPERTIES, arguments: { page: 1, limit: 5 } }],
    })
    .enqueue({ content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'pt-final-2', name: TOOL_NAMES.FINALIZE_RESPONSE, arguments: { version: 'response_plan@1', speechAct: 'present_results', propertyIds: ['99999999-9999-4999-8999-999999999999'] } }] });

  let prodObserved: PropertySearchRequest['filters'] | undefined;
  const prodChat = new ChatService({
    aiEngine: new AIEngine(prodProvider, makeServices({
      searchProperties: async (_ctx, req) => { prodObserved = req.filters; return [makeSampleProperty()]; },
    })),
    conversationStore: prodStore,
    turnMutex: new TurnMutex(),
    idempotencyManager: new InMemoryIdempotencyManager(),
    defaultAgencySettings: createDefaultAgencySettings(makeContext(AGENCY_A)),
    requireAgencySettings: false,
  });

  await prodChat.processChat(
    makeContext(AGENCY_A),
    { embedToken: 'tok', sessionId: SESS_A, message: 'London with 2 baths' },
    { conversationId: CONV_A, idempotencyKey: randomUUID() }
  );
  await prodChat.processChat(
    makeContext(AGENCY_A),
    { embedToken: 'tok', sessionId: SESS_A, message: 'Show matching homes' },
    { conversationId: CONV_A, idempotencyKey: randomUUID() }
  );
  assert.equal(prodObserved?.city, 'London');
  assert.equal(prodObserved?.minBathrooms, 2);

  // Demo runtime parity via handleChat
  const demoSettings: AgencySettings = {
    ...createDefaultAgencySettings(makeContext(DEMO_AGENCY_ID)),
    agency_name: 'UqabAI Demo Agency',
    default_currency: 'GBP',
    timezone: 'Europe/London',
  };
  const signingConfig = { activeKid: 'k1', keys: { k1: `utf8:${'d'.repeat(32)}` } };
  const fixedNow = Date.parse('2026-11-26T12:00:00.000Z');
  const demoToken = createSessionToken({
    sid: SESS_A,
    cid: CONV_A,
    aid: DEMO_AGENCY_ID,
    ori: 'https://demo.uqabai.example',
    now: fixedNow,
  }, signingConfig);

  const demoProvider = new MockAIProvider()
    .enqueue({
      content: '',
      finishReason: 'tool_calls',
      toolCalls: [
        { id: 'dt-1', name: TOOL_NAMES.UPDATE_CONVERSATION_PREFERENCES, arguments: { set: { city: 'London', minBathrooms: 2.5 }, evidenceQuote: 'London 2.5 bathrooms' } },
        { id: 'dt-2', name: TOOL_NAMES.SEARCH_PROPERTIES, arguments: { page: 1, limit: 5 } },
      ],
    })
    .enqueue({ content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'dt-final', name: TOOL_NAMES.FINALIZE_RESPONSE, arguments: { version: 'response_plan@1', speechAct: 'present_results', propertyIds: ['90000000-0000-4000-8000-000000000002'] } }] });

  const demoRuntime = createDemoRuntime({
    databaseConfig: { supabaseUrl: 'https://demo.supabase.co', serviceRoleKey: 'sb_secret_test' },
    appUrl: 'https://demo.uqabai.example',
    signingConfig,
    provider: demoProvider,
    conversationStore: new InMemoryConversationStore(),
    getAgencySettings: async () => demoSettings,
    fetcher: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/rest/v1/properties') {
        return Response.json([
          makeSampleProperty({ id: '90000000-0000-4000-8000-000000000001', bathrooms: 1.5, is_demo_sample: true }),
          makeSampleProperty({ id: '90000000-0000-4000-8000-000000000002', bathrooms: 2.5, is_demo_sample: true }),
        ], { headers: { 'content-range': '0-1/2' } });
      }
      throw new Error(`Unexpected demo fetch ${url.pathname}`);
    },
    now: () => fixedNow,
    nodeEnv: 'test',
  });

  const demoHttpResp = await demoRuntime.handleChat(new Request('https://demo.uqabai.example/api/demo/chat', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'https://demo.uqabai.example',
      'x-session-token': demoToken,
      'idempotency-key': randomUUID(),
    },
    body: JSON.stringify({
      embedToken: DEMO_AGENCY_EMBED_TOKEN,
      message: 'Find homes in London 2.5 bathrooms',
    }),
  }));
  assert.equal(demoHttpResp.status, 200);
  const demoJson = (await demoHttpResp.json()) as { success: boolean; data?: { suggestedProperties?: Array<{ id: string }> } };
  assert.equal(demoJson.success, true);
  assert.equal(demoJson.data?.suggestedProperties?.length, 1);
  assert.equal(demoJson.data?.suggestedProperties?.[0]?.id, '90000000-0000-4000-8000-000000000002');
});

await test('12. System instructions include Milestone 5 typed preference & conflict rules', () => {
  const instructions = buildSystemInstructions(agencyInstructionConfigFromSettings(createDefaultAgencySettings(makeContext(AGENCY_A))));
  assert.equal(instructions.includes('TYPED CONVERSATION PREFERENCES'), true);
  assert.equal(instructions.includes('update_conversation_preferences'), true);
  assert.equal(instructions.includes('evidenceQuote'), true);
});

console.log(`\nMilestone 5 Typed Conversation Preferences tests passed: ${passed}/${passed}\n`);
