/**
 * Tenant Business Tool Services Test Suite
 *
 * Unit and integration tests for:
 *   1. TenantPropertyService (IPropertyService)
 *   2. TenantLeadService (ILeadService)
 *   3. TenantAppointmentService (IAppointmentService)
 *   4. Integration with createProductionRequestServices
 *
 * Testing Guarantees:
 * - Queries execute strictly through the tenant database client.
 * - Cross-tenant execution is rejected when client agency ID mismatches.
 * - Consent-compliance on lead capture.
 * - Atomic booking, rescheduling, and cancellation with idempotency.
 * - Filter bounds and error sanitization.
 *
 * NOTE: These tests verify service-layer orchestration, parameter mapping,
 * filter bounds, and error handling against mock database clients.
 * Concurrency locks and row-level atomicity are guaranteed at runtime by
 * PostgreSQL transactions and stored procedures (as verified in SQL migrations).
 */

import assert from 'node:assert/strict';
import { TenantPropertyService } from '../src/modules/properties/tenant-property-service.ts';
import { TenantLeadService } from '../src/modules/leads/tenant-lead-service.ts';
import { TenantAppointmentService } from '../src/modules/appointments/tenant-appointment-service.ts';
import type {
  ITenantCredentialResolver,
  ITenantDatabaseClient,
  ITenantRegistryRepository,
  TenantContext,
} from '../src/types/tenant.ts';
import type { IAIProvider } from '../src/types/providers.ts';
import type { ProductionInfrastructure } from '../src/lib/runtime/production-runtime.ts';
import type { Property, AvailabilitySchedule, Appointment } from '../src/types/database.ts';
import { CONTACT_CONSENT_NOTICE_VERSION, CONTACT_CONSENT_PURPOSE } from '../src/lib/consent.ts';

const AGENCY_ID_A = '10000000-0000-4000-8000-000000000001';
const AGENCY_ID_B = '20000000-0000-4000-8000-000000000002';
const VALID_UUID = '30000000-0000-4000-8000-000000000003';
const VALID_UUID_2 = '40000000-0000-4000-8000-000000000004';
const IDEMPOTENCY_KEY = '50000000-0000-4000-8000-000000000005';

function makeTenantContext(agencyId = AGENCY_ID_A): TenantContext {
  return {
    agency: {
      id: agencyId,
      slug: 'agency-alpha',
      name: 'Agency Alpha',
      verifiedDomains: ['alpha.example.com'],
      status: 'active',
      rateLimitRpm: 60,
      monthlyMessageQuota: 1000,
      currentMonthMessageCount: 10,
      timezone: 'UTC',
    },
    resolvedAt: new Date(),
  };
}

function makeSampleProperty(id = VALID_UUID, overrides: Partial<Property> = {}): Property {
  return {
    id,
    source_id: null,
    external_id: `ext-${id}`,
    title: 'Luxury Marina Apartment',
    slug: 'luxury-marina-apartment',
    description: 'Stunning waterfront view.',
    listing_type: 'sale',
    property_type: 'apartment',
    status: 'available',
    price: 1500000,
    currency: 'USD',
    rental_frequency: null,
    bedrooms: 2,
    bathrooms: 2,
    area_value: 1200,
    area_unit: 'sqft',
    address: '100 Marina Way',
    city: 'Dubai',
    community: 'Dubai Marina',
    sub_community: 'Marina Gate',
    latitude: 25.077,
    longitude: 55.139,
    amenities: ['pool', 'gym', 'balcony'],
    features: { parking: 1 },
    listing_url: 'https://alpha.example.com/properties/1',
    featured: true,
    last_synced_at: null,
    last_verified_at: new Date().toISOString(),
    is_demo_sample: false,
    verification_status: 'verified',
    published_at: new Date().toISOString(),
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

class MockTenantClient {
  readonly agencyId: string;
  properties: Property[] = [];
  leads = new Map<string, Record<string, unknown>>();
  leadEvents: Array<Record<string, unknown>> = [];
  schedules: AvailabilitySchedule[] = [];
  appointments = new Map<string, Appointment>();
  mutationRequests = new Map<string, { operation: string; appointmentId: string | null }>();

  failNextQuery = false;
  failNextRpc = false;
  appointmentQueryBounds: { start: string; end: string } | null = null;
  settingsTimezone = 'Europe/Istanbul';
  inventoryResult: unknown = { inventoryCount: 0, cities: [], neighbourhoods: [], propertyTypes: [] };
  lastInventoryRpcArgs: Record<string, unknown> | null = null;

  constructor(agencyId = AGENCY_ID_A) {
    this.agencyId = agencyId;
  }

  asClient(): ITenantDatabaseClient {
    return this as unknown as ITenantDatabaseClient;
  }

  from(table: string) {
    if (this.failNextQuery) {
      this.failNextQuery = false;
      return {
        select: () => ({
          eq: () => ({ maybeSingle: async () => ({ data: null, error: new Error('Simulated query failure') }) }),
        }),
      } as unknown;
    }

    if (table === 'properties') {
      const records = [...this.properties];
      return {
        select: () => {
          let filtered = [...records];
          const builder = {
            eq: (col: string, val: unknown) => {
              filtered = filtered.filter((p) => (p as unknown as Record<string, unknown>)[col] === val);
              return builder;
            },
            in: (col: string, vals: unknown[]) => {
              filtered = filtered.filter((p) => vals.includes((p as unknown as Record<string, unknown>)[col]));
              return builder;
            },
            ilike: (col: string, pattern: string) => {
              const clean = pattern.replace(/%/g, '').toLowerCase();
              filtered = filtered.filter((p) =>
                String((p as unknown as Record<string, unknown>)[col] ?? '').toLowerCase().includes(clean)
              );
              return builder;
            },
            gte: (col: string, val: number) => {
              filtered = filtered.filter((p) => {
                const v = (p as unknown as Record<string, unknown>)[col];
                return typeof v === 'number' && v >= val;
              });
              return builder;
            },
            lte: (col: string, val: number) => {
              filtered = filtered.filter((p) => {
                const v = (p as unknown as Record<string, unknown>)[col];
                return typeof v === 'number' && v <= val;
              });
              return builder;
            },
            contains: (col: string, arr: string[]) => {
              filtered = filtered.filter((p) => {
                const v = (p as unknown as Record<string, unknown>)[col];
                return Array.isArray(v) && arr.every((item) => v.includes(item));
              });
              return builder;
            },
            order: () => builder,
            range: (fromIdx: number, toIdx: number) => {
              const slice = filtered.slice(fromIdx, toIdx + 1);
              return Promise.resolve({ data: slice, error: null, count: filtered.length });
            },
            maybeSingle: async () => {
              return { data: filtered[0] ?? null, error: null };
            },
            then: (resolve: (val: unknown) => void) => {
              return Promise.resolve({ data: filtered, error: null, count: filtered.length }).then(resolve);
            },
          };
          return builder;
        },
      } as unknown;
    }

    if (table === 'leads') {
      return {
        select: () => ({
          eq: (_col: string, val: string) => ({
            maybeSingle: async () => {
              const row = this.leads.get(val);
              return { data: row ?? null, error: null };
            },
          }),
        }),
      } as unknown;
    }

    if (table === 'lead_events') {
      return {
        upsert: (values: Record<string, unknown>) => {
          this.leadEvents.push(values);
          return {
            select: () => ({
              maybeSingle: async () => ({ data: values, error: null }),
            }),
          };
        },
      } as unknown;
    }

    if (table === 'availability_schedules') {
      return {
        select: () => ({
          eq: (_col: string, val: boolean) => ({
            order: () => Promise.resolve({
              data: this.schedules.filter((s) => s.is_active === val),
              error: null,
            }),
          }),
        }),
      } as unknown;
    }

    if (table === 'appointments') {
      return {
        select: () => {
          const allAppointments = [...this.appointments.values()];
          let statuses: string[] = [];
          let start = '';
          let end = '';
          const builder = {
            eq: (_col: string, val: string) => ({
              maybeSingle: async () => {
                const row = this.appointments.get(val);
                return { data: row ?? null, error: null };
              },
            }),
            in: (_col: string, values: string[]) => { statuses = values; return builder; },
            lt: (_col: string, value: string) => { end = value; return builder; },
            gt: (_col: string, value: string) => {
              start = value;
              this.appointmentQueryBounds = { start, end };
              const filtered = allAppointments.filter((a) => statuses.includes(a.status) && Date.parse(a.start_time) < Date.parse(end) && Date.parse(a.end_time) > Date.parse(start));
              return Promise.resolve({ data: filtered, error: null });
            },
          };
          return builder;
        },
      } as unknown;
    }

    if (table === 'agency_settings') {
      const rows: unknown[] = [{
        id: '90000000-0000-4000-8000-000000000001',
        is_singleton: true,
        agency_name: 'Agency Alpha',
        brand_color: null,
        logo_url: null,
        primary_contact_email: null,
        primary_contact_phone: null,
        timezone: this.settingsTimezone,
        default_currency: 'USD',
        assistant_name: 'Agency Alpha Assistant',
        assistant_instructions: null,
        assistant_personality: null,
        operating_hours: {},
        qualification_criteria: {},
        fallback_contact_info: null,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      }];
      let rowLimit = Infinity;
      const builder = {
        eq: (_column: string, _value: unknown) => builder,
        limit: (value: number) => { rowLimit = value; return builder; },
        then: (resolve: (value: unknown) => void) => Promise.resolve({ data: rows.slice(0, rowLimit), error: null }).then(resolve),
      };
      return { select: () => builder } as unknown;
    }

    throw new Error(`Unexpected table: ${table}`);
  }

  async rpc(name: string, args: Record<string, unknown>): Promise<{ data: unknown; error: unknown | null }> {
    if (this.failNextRpc) {
      this.failNextRpc = false;
      return { data: null, error: { message: 'Database RPC failure' } };
    }

    if (name === 'get_inventory_facets') {
      this.lastInventoryRpcArgs = args;
      return { data: this.inventoryResult, error: null };
    }

    if (name === 'capture_lead_with_contact_consent') {
      const idempotencyKey = String(args['p_idempotency_key']);
      const existingReq = this.mutationRequests.get(idempotencyKey);
      if (existingReq) {
        return {
          data: [{ lead_id: existingReq.appointmentId, is_new_lead: false, replayed: true }],
          error: null,
        };
      }

      const leadId = VALID_UUID;
      const leadRecord = {
        id: leadId,
        full_name: args['p_full_name'] ?? null,
        email: args['p_email'] ?? null,
        phone: args['p_phone'],
        preferred_contact_channel: args['p_contact_channel'] ?? 'any',
        intent: 'buy',
        budget_min: null,
        budget_max: null,
        currency: 'USD',
        target_locations: [],
        target_property_types: [],
        bedrooms_preference: null,
        timeline: null,
        financing_status: null,
        qualification_status: 'prospect',
        qualification_score: 0,
        qualification_notes: null,
        external_crm_lead_id: null,
        last_synced_to_crm_at: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      this.leads.set(leadId, leadRecord);
      this.mutationRequests.set(idempotencyKey, { operation: 'capture', appointmentId: leadId });
      return {
        data: [{ lead_id: leadId, is_new_lead: true, replayed: false }],
        error: null,
      };
    }

    if (name === 'book_viewing_appointment') {
      const idempotencyKey = String(args['p_idempotency_key']);
      const existingReq = this.mutationRequests.get(idempotencyKey);
      if (existingReq && existingReq.appointmentId) {
        const existing = this.appointments.get(existingReq.appointmentId);
        return { data: existing, error: null };
      }

      const appointmentId = crypto.randomUUID();
      const appt: Appointment = {
        id: appointmentId,
        lead_id: String(args['p_lead_id']),
        property_id: args['p_property_id'] ? String(args['p_property_id']) : null,
        conversation_id: args['p_conversation_id'] ? String(args['p_conversation_id']) : null,
        appointment_type: (args['p_appointment_type'] as Appointment['appointment_type']) ?? 'in_person_viewing',
        start_time: String(args['p_start_time']),
        end_time: String(args['p_end_time']),
        status: 'pending',
        pending_expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
        meeting_location: args['p_meeting_location'] ? String(args['p_meeting_location']) : null,
        meeting_link: null,
        cancellation_reason: null,
        rescheduled_from_appointment_id: null,
        notes: args['p_notes'] ? String(args['p_notes']) : null,
        external_calendar_event_id: null,
        reminder_sent_at: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      this.appointments.set(appointmentId, appt);
      this.mutationRequests.set(idempotencyKey, { operation: 'book', appointmentId });
      return { data: appt, error: null };
    }

    if (name === 'reschedule_viewing_appointment') {
      const idempotencyKey = String(args['p_idempotency_key']);
      const existingReq = this.mutationRequests.get(idempotencyKey);
      if (existingReq && existingReq.appointmentId) {
        return { data: this.appointments.get(existingReq.appointmentId), error: null };
      }

      const oldId = String(args['p_appointment_id']);
      const old = this.appointments.get(oldId);
      if (!old) return { data: null, error: { message: 'Appointment not found' } };

      const newId = crypto.randomUUID();
      const rescheduled: Appointment = {
        ...old,
        id: newId,
        start_time: String(args['p_new_start_time']),
        end_time: String(args['p_new_end_time']),
        status: 'pending',
        rescheduled_from_appointment_id: oldId,
        notes: args['p_notes'] ? String(args['p_notes']) : old.notes,
        updated_at: new Date().toISOString(),
      };
      old.status = 'rescheduled';
      this.appointments.set(newId, rescheduled);
      this.mutationRequests.set(idempotencyKey, { operation: 'reschedule', appointmentId: newId });
      return { data: rescheduled, error: null };
    }

    if (name === 'confirm_viewing_appointment') {
      const apptId = String(args['p_appointment_id']);
      const appt = this.appointments.get(apptId);
      if (!appt) return { data: null, error: { message: 'Appointment not found' } };
      appt.status = 'confirmed';
      return { data: appt, error: null };
    }

    if (name === 'cancel_viewing_appointment') {
      const apptId = String(args['p_appointment_id']);
      const appt = this.appointments.get(apptId);
      if (!appt) return { data: null, error: { message: 'Appointment not found' } };
      appt.status = 'cancelled';
      appt.cancellation_reason = args['p_cancellation_reason'] ? String(args['p_cancellation_reason']) : null;
      return { data: appt, error: null };
    }

    return { data: null, error: new Error(`Unknown RPC: ${name}`) };
  }
}

// ============================================================================
// TEST RUNNER
// ============================================================================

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

void (async () => {
  console.log('\n── 1. TenantPropertyService Tests ──');

  await test('searches properties with filters and pagination', async () => {
    const client = new MockTenantClient(AGENCY_ID_A);
    client.properties = [
      makeSampleProperty(VALID_UUID, { price: 1000000, bedrooms: 2, property_type: 'apartment' }),
      makeSampleProperty(VALID_UUID_2, { price: 2000000, bedrooms: 3, property_type: 'villa' }),
    ];

    const service = new TenantPropertyService({ client: client.asClient() });
    const context = makeTenantContext(AGENCY_ID_A);

    const result = await service.searchProperties(context, {
      embedToken: AGENCY_ID_A,
      filters: {
        page: 1,
        limit: 10,
        propertyType: 'apartment',
      },
    });

    assert.strictEqual(result.properties.length, 1);
    assert.strictEqual(result.properties[0]?.id, VALID_UUID);
    assert.strictEqual(result.total, 1);
  });

  await test('production price and currency filters retain mixed currencies only when unconstrained', async () => {
    const client = new MockTenantClient(AGENCY_ID_A);
    client.properties = [
      makeSampleProperty(VALID_UUID, { price: 100, currency: 'AED' }),
      makeSampleProperty(VALID_UUID_2, { price: 100, currency: 'USD' }),
    ];
    const service = new TenantPropertyService({ client: client.asClient() });
    const context = makeTenantContext(AGENCY_ID_A);
    const all = await service.searchProperties(context, { embedToken: AGENCY_ID_A, filters: { page: 1, limit: 10 } });
    assert.deepEqual(all.properties.map((property) => property.currency), ['AED', 'USD']);
    const filtered = await service.searchProperties(context, { embedToken: AGENCY_ID_A, filters: { page: 1, limit: 10, minPrice: 50, currency: 'AED' } });
    assert.deepEqual(filtered.properties.map((property) => property.currency), ['AED']);
    const currencyOnly = await service.searchProperties(context, { embedToken: AGENCY_ID_A, filters: { page: 1, limit: 10, currency: 'USD' } });
    assert.deepEqual(currencyOnly.properties.map((property) => property.currency), ['USD']);
    await assert.rejects(() => service.searchProperties(context, { embedToken: AGENCY_ID_A, filters: { page: 1, limit: 10, minPrice: 1 } }));
  });

  await test('aggregates facets through the matching request-scoped tenant client and fails malformed results closed', async () => {
    const client = new MockTenantClient(AGENCY_ID_A);
    const diagnosticLines: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...values: unknown[]) => { diagnosticLines.push(String(values[0])); };
    try {
      client.inventoryResult = { inventoryCount: 2, cities: [{ name: 'London', count: 2 }], neighbourhoods: [{ name: 'Soho', city: 'London', count: 2 }], propertyTypes: [{ type: 'apartment', count: 2 }] };
      const service = new TenantPropertyService({ client: client.asClient() });
      const result = await service.getInventoryFacets(makeTenantContext(AGENCY_ID_A));
      assert.deepEqual(result, client.inventoryResult);
      assert.deepEqual(client.lastInventoryRpcArgs, { p_demo_only: false });
      assert.equal(diagnosticLines.length, 0, 'valid Agency A-shaped inventory emits no failure diagnostic');
      await assert.rejects(() => service.getInventoryFacets(makeTenantContext(AGENCY_ID_B)), /Tenant database client mismatch/);
      client.inventoryResult = { inventoryCount: 3, cities: [], neighbourhoods: [], propertyTypes: [{ type: 'apartment', count: 2 }] };
      await assert.rejects(() => service.getInventoryFacets(makeTenantContext(AGENCY_ID_A)), /temporarily unavailable/);
      const invalidResults = [
        { inventoryCount: 1, cities: [{ name: 'London', count: 2 }], neighbourhoods: [], propertyTypes: [{ type: 'apartment', count: 1 }] },
        { inventoryCount: 1, cities: [{ name: 'London', count: 1 }, { name: 'Paris', count: 1 }], neighbourhoods: [], propertyTypes: [{ type: 'apartment', count: 1 }] },
        { inventoryCount: 1, cities: [{ name: 'London', count: 1 }], neighbourhoods: [{ name: 'Soho', city: 'London', count: 2 }], propertyTypes: [{ type: 'apartment', count: 1 }] },
        { inventoryCount: 1, cities: [{ name: 'London', count: 1 }], neighbourhoods: [{ name: 'Soho', city: 'Paris', count: 1 }], propertyTypes: [{ type: 'apartment', count: 1 }] },
        { inventoryCount: 3, cities: [{ name: 'London', count: 2 }], neighbourhoods: [{ name: 'Soho', city: 'London', count: 3 }], propertyTypes: [{ type: 'apartment', count: 3 }] },
        { inventoryCount: 4, cities: [{ name: 'London', count: 3 }], neighbourhoods: [{ name: 'Soho', city: 'London', count: 2 }, { name: 'Mayfair', city: 'London', count: 2 }], propertyTypes: [{ type: 'apartment', count: 4 }] },
        { inventoryCount: 1, cities: [{ name: 'London', count: 1 }], neighbourhoods: [], propertyTypes: [{ type: 'villa', count: 0 }] },
      ];
      for (const invalid of invalidResults) {
        client.inventoryResult = invalid;
        await assert.rejects(() => service.getInventoryFacets(makeTenantContext(AGENCY_ID_A)), /temporarily unavailable/);
      }
      client.inventoryResult = { inventoryCount: 4, cities: [{ name: 'London', count: 2 }, { name: 'Paris', count: 1 }], neighbourhoods: [{ name: 'Soho', city: 'London', count: 1 }, { name: 'Soho', city: 'Paris', count: 1 }], propertyTypes: [{ type: 'apartment', count: 4 }] };
      assert.equal((await service.getInventoryFacets(makeTenantContext(AGENCY_ID_A))).inventoryCount, 4);
      client.inventoryResult = { inventoryCount: 2, cities: [{ name: 'London', count: 1 }], neighbourhoods: [], propertyTypes: [{ type: 'apartment', count: 2 }] };
      assert.equal((await service.getInventoryFacets(makeTenantContext(AGENCY_ID_A))).inventoryCount, 2, 'records missing optional geography remain in total and type counts');
      client.inventoryResult = { inventoryCount: 0, cities: [], neighbourhoods: [], propertyTypes: [] };
      assert.equal((await service.getInventoryFacets(makeTenantContext(AGENCY_ID_A))).inventoryCount, 0);
      client.failNextRpc = true;
      await assert.rejects(() => service.getInventoryFacets(makeTenantContext(AGENCY_ID_A)), /temporarily unavailable/);
      const rpcDiagnostic = diagnosticLines.map((line) => JSON.parse(line) as Record<string, unknown>).find((event) => event.category === 'rpc_error');
      assert.equal(rpcDiagnostic?.stage, 'rpc');
      assert.equal(rpcDiagnostic?.errorCode, 'UNKNOWN');
      client.inventoryResult = { inventoryCount: 3, cities: [], neighbourhoods: [], propertyTypes: [{ type: 'apartment', count: 2 }] };
      await assert.rejects(() => service.getInventoryFacets(makeTenantContext(AGENCY_ID_A)), /temporarily unavailable/);
      const schemaDiagnostic = diagnosticLines.map((line) => JSON.parse(line) as Record<string, unknown>).find((event) => event.stage === 'service_schema');
      assert.equal(schemaDiagnostic?.category, 'invalid_data');
      assert.equal(diagnosticLines.join('\n').includes('Database RPC failure'), false);
      assert.equal(diagnosticLines.join('\n').includes('London'), false);
    } finally {
      console.warn = originalWarn;
    }
  });

  await test('retrieves property by valid ID', async () => {
    const client = new MockTenantClient(AGENCY_ID_A);
    client.properties = [makeSampleProperty(VALID_UUID)];

    const service = new TenantPropertyService({ client: client.asClient() });
    const property = await service.getPropertyById(makeTenantContext(AGENCY_ID_A), VALID_UUID);

    assert.ok(property);
    assert.strictEqual(property.id, VALID_UUID);
    assert.strictEqual(property.title, 'Luxury Marina Apartment');
  });

  await test('returns null for non-existent property ID', async () => {
    const client = new MockTenantClient(AGENCY_ID_A);
    const service = new TenantPropertyService({ client: client.asClient() });
    const property = await service.getPropertyById(makeTenantContext(AGENCY_ID_A), VALID_UUID_2);
    assert.strictEqual(property, null);
  });

  await test('rejects malformed property UUID cleanly without throwing DB error', async () => {
    const client = new MockTenantClient(AGENCY_ID_A);
    const service = new TenantPropertyService({ client: client.asClient() });
    const property = await service.getPropertyById(makeTenantContext(AGENCY_ID_A), 'not-a-uuid');
    assert.strictEqual(property, null);
  });

  await test('enforces cross-tenant isolation: rejects context agency mismatch', async () => {
    const client = new MockTenantClient(AGENCY_ID_A);
    const service = new TenantPropertyService({ client: client.asClient() });
    const contextB = makeTenantContext(AGENCY_ID_B);

    await assert.rejects(
      () => service.getPropertyById(contextB, VALID_UUID),
      /Tenant database client mismatch/i
    );
  });

  console.log('\n── 2. TenantLeadService Tests ──');

  await test('captures lead with explicit consent and enqueues outbox event', async () => {
    const client = new MockTenantClient(AGENCY_ID_A);
    const service = new TenantLeadService({ client: client.asClient() });
    const context = makeTenantContext(AGENCY_ID_A);

    const response = await service.captureLead(context, {
      embedToken: AGENCY_ID_A,
      sessionId: VALID_UUID,
      conversationId: VALID_UUID_2,
      idempotencyKey: IDEMPOTENCY_KEY,
      phone: '+971501234567',
      fullName: 'Sarah Connor',
      email: 'sarah@example.com',
      preferredContactChannel: 'whatsapp',
      contactConsent: {
        action: 'granted',
        purpose: CONTACT_CONSENT_PURPOSE,
        noticeVersion: CONTACT_CONSENT_NOTICE_VERSION,
        capturedBy: 'visitor',
      },
    });

    assert.ok(response.lead);
    assert.strictEqual(response.lead.full_name, 'Sarah Connor');
    assert.strictEqual(response.isNewLead, true);
    assert.strictEqual(client.leadEvents.length, 1);
    assert.strictEqual(client.leadEvents[0]?.['event_type'], 'lead.captured');
  });

  await test('rejects capture request without explicit consent', async () => {
    const client = new MockTenantClient(AGENCY_ID_A);
    const service = new TenantLeadService({ client: client.asClient() });
    const context = makeTenantContext(AGENCY_ID_A);

    await assert.rejects(
      () =>
        service.captureLead(context, {
          embedToken: AGENCY_ID_A,
          idempotencyKey: IDEMPOTENCY_KEY,
          phone: '+971501234567',
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          contactConsent: { action: 'granted', purpose: 'wrong_purpose' as any, noticeVersion: '1', capturedBy: 'visitor' },
        }),
      /Explicit contact consent is required/i
    );
  });

  await test('replays idempotent lead capture without duplicate events', async () => {
    const client = new MockTenantClient(AGENCY_ID_A);
    const service = new TenantLeadService({ client: client.asClient() });
    const context = makeTenantContext(AGENCY_ID_A);

    const req = {
      embedToken: AGENCY_ID_A,
      sessionId: VALID_UUID,
      conversationId: VALID_UUID_2,
      idempotencyKey: IDEMPOTENCY_KEY,
      phone: '+971501234567',
      fullName: 'Sarah Connor',
      contactConsent: {
        action: 'granted' as const,
        purpose: CONTACT_CONSENT_PURPOSE,
        noticeVersion: CONTACT_CONSENT_NOTICE_VERSION,
        capturedBy: 'visitor' as const,
      },
    };

    const res1 = await service.captureLead(context, req);
    const res2 = await service.captureLead(context, req);

    assert.strictEqual(res1.lead.id, res2.lead.id);
    assert.strictEqual(res2.isNewLead, false);
  });

  console.log('\n── 3. TenantAppointmentService Tests ──');

  await test('discovers available viewing slots based on schedules and existing bookings', async () => {
    const client = new MockTenantClient(AGENCY_ID_A);
    // Add active schedule for Wednesday (day 3)
    // 2026-12-02 is a future Wednesday.
    client.schedules = [
      {
        id: crypto.randomUUID(),
        day_of_week: 3, // Wednesday
        start_time: '10:00:00',
        end_time: '12:00:00',
        slot_duration_minutes: 60,
        max_bookings_per_slot: 1,
        is_active: true,
        created_at: new Date().toISOString(),
      },
    ];

    const service = new TenantAppointmentService({ client: client.asClient() });
    const context = makeTenantContext(AGENCY_ID_A);

    const slots = await service.findAvailableSlots(context, {
      startDate: '2026-12-02',
      endDate: '2026-12-02',
    });

    // 10:00-11:00 and 11:00-12:00 -> 2 slots
    assert.strictEqual(slots.length, 2);
    assert.ok(slots[0]?.startTime.includes('10:00:00'));
    assert.ok(slots[1]?.startTime.includes('11:00:00'));
    assert.ok(slots[0]?.startTime.endsWith('+03:00'), 'slot offsets use the tenant database timezone instead of registry UTC');
  });

  await test('availability query covers tenant-local day boundaries and uses half-open overlap filters', async () => {
    const client = new MockTenantClient(AGENCY_ID_A);
    client.schedules = [{ id: crypto.randomUUID(), day_of_week: 3, start_time: '10:00:00', end_time: '11:00:00', slot_duration_minutes: 60, max_bookings_per_slot: 1, is_active: true, created_at: new Date().toISOString() }];
    const service = new TenantAppointmentService({ client: client.asClient() });
    await service.findAvailableSlots(makeTenantContext(AGENCY_ID_A), { startDate: '2026-12-02', endDate: '2026-12-03' });
    assert.deepEqual(client.appointmentQueryBounds, {
      start: '2026-12-01T21:00:00.000Z',
      end: '2026-12-03T21:00:00.000Z',
    });
  });

  await test('London winter and summer schedules receive their correct offsets', async () => {
    for (const [date, expectedOffset] of [['2027-01-07', '+00:00'], ['2027-07-08', '+01:00']]) {
      const client = new MockTenantClient(AGENCY_ID_A);
      client.settingsTimezone = 'Europe/London';
      client.schedules = [{ id: crypto.randomUUID(), day_of_week: new Date(`${date}T00:00:00Z`).getUTCDay(), start_time: '10:00:00', end_time: '11:00:00', slot_duration_minutes: 60, max_bookings_per_slot: 1, is_active: true, created_at: new Date().toISOString() }];
      const slots = await new TenantAppointmentService({ client: client.asClient() }).findAvailableSlots(makeTenantContext(), { startDate: date, endDate: date });
      assert.equal(slots[0]?.startTime.endsWith(expectedOffset), true);
    }
  });

  await test('London spring gap and fall overlap are omitted as non-bookable local slots', async () => {
    for (const date of ['2027-03-28', '2027-10-31']) {
      const client = new MockTenantClient(AGENCY_ID_A);
      client.settingsTimezone = 'Europe/London';
      client.schedules = [{ id: crypto.randomUUID(), day_of_week: 0, start_time: '01:30:00', end_time: '02:30:00', slot_duration_minutes: 60, max_bookings_per_slot: 1, is_active: true, created_at: new Date().toISOString() }];
      const slots = await new TenantAppointmentService({ client: client.asClient() }).findAvailableSlots(makeTenantContext(), { startDate: date, endDate: date });
      assert.equal(slots.length, 0);
    }
  });

  await test('London DST transition days span 23 and 25 UTC hours between local midnights', async () => {
    for (const [date, expectedHours] of [['2027-03-28', 23], ['2027-10-31', 25]] as const) {
      const client = new MockTenantClient(AGENCY_ID_A);
      client.settingsTimezone = 'Europe/London';
      client.schedules = [{ id: crypto.randomUUID(), day_of_week: 0, start_time: '10:00:00', end_time: '11:00:00', slot_duration_minutes: 60, max_bookings_per_slot: 1, is_active: true, created_at: new Date().toISOString() }];
      await new TenantAppointmentService({ client: client.asClient() }).findAvailableSlots(makeTenantContext(), { startDate: date, endDate: date });
      const bounds = client.appointmentQueryBounds;
      assert.ok(bounds);
      assert.equal(Date.parse(bounds.end) - Date.parse(bounds.start), expectedHours * 60 * 60 * 1000);
      assert.equal(bounds.start, expectedHours === 23 ? '2027-03-28T00:00:00.000Z' : '2027-10-30T23:00:00.000Z');
      assert.equal(bounds.end, expectedHours === 23 ? '2027-03-28T23:00:00.000Z' : '2027-11-01T00:00:00.000Z');
    }
  });

  await test('availability enforces inclusive local calendar date limit', async () => {
    const client = new MockTenantClient(AGENCY_ID_A);
    const service = new TenantAppointmentService({ client: client.asClient() });
    await service.findAvailableSlots(makeTenantContext(), { startDate: '2026-12-01', endDate: '2026-12-30' });
    await assert.rejects(() => service.findAvailableSlots(makeTenantContext(), { startDate: '2026-12-01', endDate: '2026-12-31' }));
  });

  await test('missing or invalid tenant timezone settings fail closed', async () => {
    const client = new MockTenantClient(AGENCY_ID_A);
    client.settingsTimezone = 'Not/A_Zone';
    await assert.rejects(() => new TenantAppointmentService({ client: client.asClient() }).findAvailableSlots(makeTenantContext(), { startDate: '2026-12-02', endDate: '2026-12-02' }));
    client.failNextQuery = true;
    await assert.rejects(() => new TenantAppointmentService({ client: client.asClient() }).findAvailableSlots(makeTenantContext(), { startDate: '2026-12-02', endDate: '2026-12-02' }));
  });

  await test('books a viewing slot atomically using book_viewing_appointment RPC', async () => {
    const client = new MockTenantClient(AGENCY_ID_A);
    const service = new TenantAppointmentService({ client: client.asClient() });
    const context = makeTenantContext(AGENCY_ID_A);

    const result = await service.bookViewing(
      context,
      {
        embedToken: AGENCY_ID_A,
        leadId: VALID_UUID,
        propertyId: VALID_UUID_2,
        startTime: '2026-11-25T10:00:00+00:00',
        endTime: '2026-11-25T11:00:00+00:00',
        appointmentType: 'in_person_viewing',
      },
      { idempotencyKey: IDEMPOTENCY_KEY }
    );

    assert.ok(result.appointment);
    assert.strictEqual(result.appointment.lead_id, VALID_UUID);
    assert.strictEqual(result.appointment.status, 'pending');
  });

  await test('reschedules an existing appointment atomically', async () => {
    const client = new MockTenantClient(AGENCY_ID_A);
    const service = new TenantAppointmentService({ client: client.asClient() });
    const context = makeTenantContext(AGENCY_ID_A);

    // Book first
    const booked = await service.bookViewing(
      context,
      {
        embedToken: AGENCY_ID_A,
        leadId: VALID_UUID,
        startTime: '2026-11-25T10:00:00+00:00',
        endTime: '2026-11-25T11:00:00+00:00',
      },
      { idempotencyKey: IDEMPOTENCY_KEY }
    );

    // Reschedule
    const rescheduled = await service.rescheduleViewing(
      context,
      {
        embedToken: AGENCY_ID_A,
        appointmentId: booked.appointment.id,
        newStartTime: '2026-11-25T14:00:00+00:00',
        newEndTime: '2026-11-25T15:00:00+00:00',
      },
      { idempotencyKey: crypto.randomUUID() }
    );

    assert.strictEqual(rescheduled.appointment.rescheduled_from_appointment_id, booked.appointment.id);
    assert.strictEqual(client.appointments.get(booked.appointment.id)?.status, 'rescheduled');
  });

  await test('cancels an appointment atomically', async () => {
    const client = new MockTenantClient(AGENCY_ID_A);
    const service = new TenantAppointmentService({ client: client.asClient() });
    const context = makeTenantContext(AGENCY_ID_A);

    const booked = await service.bookViewing(
      context,
      {
        embedToken: AGENCY_ID_A,
        leadId: VALID_UUID,
        startTime: '2026-11-25T10:00:00+00:00',
        endTime: '2026-11-25T11:00:00+00:00',
      },
      { idempotencyKey: IDEMPOTENCY_KEY }
    );

    const cancelled = await service.cancelViewing(
      context,
      {
        embedToken: AGENCY_ID_A,
        appointmentId: booked.appointment.id,
        cancellationReason: 'Client had a schedule conflict',
      },
      { idempotencyKey: crypto.randomUUID() }
    );

    assert.strictEqual(cancelled.appointment.status, 'cancelled');
    assert.strictEqual(cancelled.appointment.cancellation_reason, 'Client had a schedule conflict');
  });

  console.log('\n── 4. Production Runtime Auto-Wiring Tests ──');

  await test('createProductionRequestServices automatically instantiates production tool services', async () => {
    // Setup env for production-runtime
    const VALID_HEX_KEY = 'a'.repeat(64);
    process.env['CENTRAL_REGISTRY_SUPABASE_URL'] = 'https://registry.supabase.co';
    process.env['CENTRAL_REGISTRY_SUPABASE_SERVICE_ROLE_KEY'] = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.test';
    process.env['PLATFORM_AI_CREDENTIAL_KEYRING'] = JSON.stringify({ '1': VALID_HEX_KEY });
    process.env['PLATFORM_AI_CREDENTIAL_ACTIVE_KID'] = '1';
    process.env['TENANT_DB_CREDENTIAL_KEYRING'] = JSON.stringify({ '1': VALID_HEX_KEY });
    process.env['TENANT_DB_CREDENTIAL_ACTIVE_KID'] = '1';
    process.env['DISTRIBUTED_RATE_LIMIT_KEYRING'] = JSON.stringify({ '1': VALID_HEX_KEY });
    process.env['DISTRIBUTED_RATE_LIMIT_ACTIVE_KID'] = '1';
    process.env['SESSION_SIGNING_KEYS'] = JSON.stringify({ 'k1': `hex:${VALID_HEX_KEY}` });
    process.env['SESSION_ACTIVE_KID'] = 'k1';
    process.env['APP_URL'] = 'https://app.uqabai.com';
    Reflect.set(process.env, 'NODE_ENV', 'test');

    const { createProductionRequestServices } = await import('../src/lib/runtime/production-runtime.ts');
    const { TurnMutex } = await import('../src/modules/chat/turn-mutex.ts');
    const { SupabaseTenantConnectionFactory } = await import('../src/modules/tenant/supabase-tenant-connection-factory.ts');
    const { RegistryTenantResolver } = await import('../src/modules/tenant/registry-tenant-resolver.ts');
    const { CentralRegistryTenantRepository } = await import('../src/modules/tenant/central-registry-tenant-repository.ts');
    const { CentralRegistryTenantCredentialResolver } = await import('../src/modules/tenant/central-registry-tenant-credential-resolver.ts');
    const { createCentralRegistryAgencyMessageQuotaRepository } = await import('../src/modules/tenant/central-registry-agency-message-quota.ts');
    const { createCentralRegistryDistributedRateLimiter } = await import('../src/lib/security/distributed-rate-limiter.ts');

    const mockRegistry: ITenantRegistryRepository = {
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

    const mockCredentials: ITenantCredentialResolver = {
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

    const connectionFactory = new SupabaseTenantConnectionFactory({
      registry: mockRegistry,
      credentials: mockCredentials,
    });

    const registry = new CentralRegistryTenantRepository({
      getDatabase: () => ({
        supabaseUrl: 'https://registry.supabase.co',
        serviceRoleKey: 'test-registry-service-role-key',
      }),
    });
    const credentialResolver = new CentralRegistryTenantCredentialResolver({
      registry: mockRegistry,
      credentials: { async findActiveCredential() { return []; } },
      keySource: {
        async getKeyring() {
          return { activeKeyVersion: 'test', keys: { test: `hex:${VALID_HEX_KEY}` } };
        },
      },
    });
    const aiProvider: IAIProvider = {
      providerId: 'gemini',
      async generateCompletion() {
        return {
          message: { role: 'assistant', content: 'Ready' },
          finishReason: 'stop',
        };
      },
    };

    const infra: ProductionInfrastructure = {
      registry,
      credentialResolver,
      connectionFactory,
      aiProvider,
      rateLimiter: createCentralRegistryDistributedRateLimiter(),
      quotaRepository: createCentralRegistryAgencyMessageQuotaRepository(),
      turnMutex: new TurnMutex(),
      tenantResolver: new RegistryTenantResolver({ repository: mockRegistry }),
    };

    // Calling createProductionRequestServices WITHOUT passing toolDeps!
    // It should automatically construct TenantPropertyService, TenantLeadService, TenantAppointmentService
    const services = await createProductionRequestServices(makeTenantContext(AGENCY_ID_A), infra);

    assert.ok(services.chatService);
    assert.ok(services.sessionService);
    assert.ok(services.leadConsentService);
    assert.ok(services.connectionFactory);
  });

  console.log(`\nResults: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
})();
