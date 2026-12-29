import { z } from 'zod';
import { normalizeIso4217Currency } from './iso4217-currency.ts';
import type { ResponsePlan, StructuredChatResponse } from '../../types/chat-response.ts';

const uuid = z.string().uuid();
const distinctIds = <T extends z.ZodTypeAny>(schema: T, max: number) =>
  z.array(schema).max(max).refine((values) => new Set(values).size === values.length, 'References must be distinct');

export const responsePlanSchema = z.object({
  version: z.literal('response_plan@1'),
  speechAct: z.enum(['greet', 'acknowledge', 'clarify', 'explain_unverified', 'offer_next_step', 'present_results']),
  clarification: z.enum(['listing_intent', 'city', 'budget_currency', 'property_choice', 'viewing_time', 'contact_consent', 'general']).optional(),
  acknowledgement: z.enum(['requirements', 'thanks', 'request', 'buying', 'renting']).optional(),
  unavailableSubject: z.enum(['property_details', 'inventory', 'comparison', 'availability', 'booking', 'agency_information']).optional(),
  nextStep: z.enum(['search_properties', 'try_different_filters', 'choose_property', 'request_viewing_times', 'request_viewing', 'contact_agency', 'clarify_requirements']).optional(),
  propertyIds: distinctIds(uuid, 20).optional(),
  comparisonPropertyIds: distinctIds(uuid, 4).min(2).optional(),
  inventoryFacets: z.boolean().optional(),
  viewingSlotIds: distinctIds(uuid, 20).optional(),
  bookingStatus: z.boolean().optional(),
  agencyInformation: z.boolean().optional(),
}).strict().superRefine((plan, ctx) => {
  const hasReferences = Boolean(plan.propertyIds || plan.comparisonPropertyIds || plan.inventoryFacets || plan.viewingSlotIds || plan.bookingStatus || plan.agencyInformation);
  const viewingRequestOffer = plan.speechAct === 'offer_next_step' && plan.nextStep === 'request_viewing';
  if ((plan.speechAct === 'present_results' && !hasReferences) ||
      (plan.speechAct !== 'present_results' && hasReferences && !(viewingRequestOffer && plan.propertyIds && plan.propertyIds.length === 1))) {
    ctx.addIssue({ code: 'custom', path: ['speechAct'], message: 'Response references must be present results or one property grounding a viewing request offer' });
  }
  if (plan.speechAct === 'clarify' && plan.clarification === undefined) {
    ctx.addIssue({ code: 'custom', path: ['clarification'], message: 'clarify requires an approved clarification key' });
  }
  if (plan.speechAct === 'acknowledge' && plan.acknowledgement === undefined) {
    ctx.addIssue({ code: 'custom', path: ['acknowledgement'], message: 'acknowledge requires an approved acknowledgement key' });
  }
  if (plan.speechAct === 'explain_unverified' && plan.unavailableSubject === undefined) {
    ctx.addIssue({ code: 'custom', path: ['unavailableSubject'], message: 'explain_unverified requires an approved subject' });
  }
  if (plan.speechAct === 'offer_next_step' && plan.nextStep === undefined) {
    ctx.addIssue({ code: 'custom', path: ['nextStep'], message: 'offer_next_step requires an approved next step' });
  }
  if (plan.speechAct !== 'clarify' && plan.clarification !== undefined) ctx.addIssue({ code: 'custom', path: ['clarification'], message: 'clarification is only valid with clarify' });
  if (plan.speechAct !== 'acknowledge' && plan.acknowledgement !== undefined) ctx.addIssue({ code: 'custom', path: ['acknowledgement'], message: 'acknowledgement is only valid with acknowledge' });
  if (plan.speechAct !== 'explain_unverified' && plan.unavailableSubject !== undefined) ctx.addIssue({ code: 'custom', path: ['unavailableSubject'], message: 'unavailableSubject is only valid with explain_unverified' });
  if (plan.speechAct !== 'offer_next_step' && plan.nextStep !== undefined) ctx.addIssue({ code: 'custom', path: ['nextStep'], message: 'nextStep is only valid with offer_next_step' });
  if (plan.propertyIds !== undefined && plan.propertyIds.length === 0) ctx.addIssue({ code: 'custom', path: ['propertyIds'], message: 'propertyIds must not be empty' });
  if (viewingRequestOffer && (!plan.propertyIds || plan.propertyIds.length !== 1)) {
    ctx.addIssue({ code: 'custom', path: ['propertyIds'], message: 'A viewing request offer must identify exactly one verified property' });
  }
  if (plan.viewingSlotIds !== undefined && plan.viewingSlotIds.length === 0) ctx.addIssue({ code: 'custom', path: ['viewingSlotIds'], message: 'viewingSlotIds must not be empty' });
});

export const verifiedPropertyEvidenceSchema = z.object({
  id: uuid,
  title: z.string().trim().min(1).max(250),
  description: z.string().max(5000).nullable(),
  listingType: z.enum(['sale', 'rent']),
  propertyType: z.enum(['apartment', 'villa', 'townhouse', 'penthouse', 'duplex', 'land', 'commercial', 'office', 'other']),
  status: z.enum(['available', 'under_offer', 'reserved', 'sold', 'rented', 'off_market']),
  isDemoSample: z.boolean(),
  price: z.number().finite().nonnegative().nullable(),
  currency: z.string().refine((value) => normalizeIso4217Currency(value) === value).nullable(),
  rentalFrequency: z.enum(['yearly', 'monthly', 'weekly', 'daily']).nullable(),
  bedrooms: z.number().finite().nonnegative().nullable(),
  bathrooms: z.number().finite().nonnegative().nullable(),
  areaValue: z.number().finite().nonnegative().nullable(),
  areaUnit: z.enum(['sqft', 'sqm']).nullable(),
  city: z.string().trim().min(1).max(150).nullable(),
  community: z.string().trim().min(1).max(150).nullable(),
  subCommunity: z.string().trim().min(1).max(150).nullable(),
  address: z.string().trim().min(1).max(300).nullable(),
  amenities: z.array(z.string().trim().min(1).max(100)).max(30),
  listingUrl: z.string().url().nullable(),
  lastVerifiedAt: z.string().datetime({ offset: true }).nullable(),
  freshness: z.literal('unknown'),
  evidence: z.object({
    source: z.literal('agency_catalog'),
    agencyId: z.string().min(1),
    retrievedAt: z.string().datetime({ offset: true }),
  }).strict(),
}).strict().refine((value) => (value.price === null) === (value.currency === null), 'Price and currency must be paired')
  .refine((value) => (value.areaValue === null) === (value.areaUnit === null), 'Area and unit must be paired');

export const inventoryFacetsSchema = z.object({
  inventoryCount: z.number().int().nonnegative().safe(),
  cities: z.array(z.object({ name: z.string().trim().min(1), count: z.number().int().nonnegative().safe() }).strict()),
  neighbourhoods: z.array(z.object({ name: z.string().trim().min(1), city: z.string().trim().min(1), count: z.number().int().nonnegative().safe() }).strict()),
  propertyTypes: z.array(z.object({ type: z.enum(['apartment', 'villa', 'townhouse', 'penthouse', 'duplex', 'land', 'commercial', 'office', 'other']), count: z.number().int().positive().safe() }).strict()),
}).strict().superRefine((facets, ctx) => {
  if (facets.propertyTypes.reduce((sum, item) => sum + item.count, 0) !== facets.inventoryCount) {
    ctx.addIssue({ code: 'custom', path: ['propertyTypes'], message: 'Property type totals must equal inventoryCount' });
  }
  if (facets.cities.some((item) => item.count > facets.inventoryCount) || facets.cities.reduce((sum, item) => sum + item.count, 0) > facets.inventoryCount) {
    ctx.addIssue({ code: 'custom', path: ['cities'], message: 'City counts must not exceed inventoryCount' });
  }
  const cities = new Map(facets.cities.map((item) => [item.name.toLocaleLowerCase(), item.count]));
  const neighborhoodTotals = new Map<string, number>();
  for (const item of facets.neighbourhoods) {
    const cityKey = item.city.toLocaleLowerCase();
    const cityCount = cities.get(cityKey);
    if (cityCount === undefined || item.count > cityCount || item.count > facets.inventoryCount) {
      ctx.addIssue({ code: 'custom', path: ['neighbourhoods'], message: 'Neighbourhood counts must fit a referenced city and inventory total' });
    }
    neighborhoodTotals.set(cityKey, (neighborhoodTotals.get(cityKey) ?? 0) + item.count);
  }
  for (const [cityKey, total] of neighborhoodTotals) {
    const cityCount = cities.get(cityKey);
    if (cityCount !== undefined && total > cityCount) {
      ctx.addIssue({ code: 'custom', path: ['neighbourhoods'], message: 'Neighbourhood totals must not exceed their city count' });
    }
  }
});

const comparisonSchema = z.object({
  properties: z.array(z.object({
    id: uuid, title: z.string().min(1), status: z.enum(['available', 'under_offer', 'reserved', 'sold', 'rented', 'off_market']),
    isDemoSample: z.boolean(), listingType: z.enum(['sale', 'rent']), price: z.number().finite().nonnegative().nullable(),
    currency: z.string().refine((value) => normalizeIso4217Currency(value) === value).nullable(), rentalFrequency: z.enum(['yearly', 'monthly', 'weekly', 'daily']).nullable(),
    bedrooms: z.number().finite().nonnegative().nullable(), bathrooms: z.number().finite().nonnegative().nullable(),
    areaValue: z.number().finite().nonnegative().nullable(), areaUnit: z.enum(['sqft', 'sqm']).nullable(), freshness: z.literal('unknown'),
  }).strict().refine((property) => (property.price === null) === (property.currency === null), 'Comparison prices and currencies must be paired')
    .refine((property) => (property.areaValue === null) === (property.areaUnit === null), 'Comparison area and unit must be paired')).min(2).max(4),
  differences: z.array(z.object({
    propertyAId: uuid, propertyBId: uuid, field: z.enum(['price', 'bedrooms', 'bathrooms', 'area']),
    difference: z.number().finite().nullable(), unit: z.string().nullable(),
    unavailableReason: z.enum(['missing_value', 'currency_mismatch', 'price_basis_mismatch', 'area_unit_mismatch']).optional(),
  }).strict()).max(24),
}).strict().superRefine((comparison, ctx) => {
  const byId = new Map(comparison.properties.map((property, index) => [property.id, { property, index }]));
  if (byId.size !== comparison.properties.length) {
    ctx.addIssue({ code: 'custom', path: ['properties'], message: 'Comparison property IDs must be unique' });
  }
  const seen = new Set<string>();
  for (const [index, difference] of comparison.differences.entries()) {
    const a = byId.get(difference.propertyAId);
    const b = byId.get(difference.propertyBId);
    if (!a || !b || a.index >= b.index) {
      ctx.addIssue({ code: 'custom', path: ['differences', index], message: 'Difference references must identify an ordered property pair' });
      continue;
    }
    const key = `${difference.propertyAId}:${difference.propertyBId}:${difference.field}`;
    if (seen.has(key)) ctx.addIssue({ code: 'custom', path: ['differences', index], message: 'Duplicate property difference' });
    seen.add(key);

    const av = difference.field === 'price' ? a.property.price : difference.field === 'bedrooms' ? a.property.bedrooms : difference.field === 'bathrooms' ? a.property.bathrooms : a.property.areaValue;
    const bv = difference.field === 'price' ? b.property.price : difference.field === 'bedrooms' ? b.property.bedrooms : difference.field === 'bathrooms' ? b.property.bathrooms : b.property.areaValue;
    let unavailableReason: string | undefined;
    let expectedUnit: string | null;
    if (difference.field === 'price') {
      expectedUnit = a.property.currency === b.property.currency ? a.property.currency : null;
      if (av === null || bv === null) unavailableReason = 'missing_value';
      else if (a.property.listingType !== b.property.listingType || a.property.rentalFrequency !== b.property.rentalFrequency || (a.property.listingType === 'rent' && (!a.property.rentalFrequency || !b.property.rentalFrequency))) unavailableReason = 'price_basis_mismatch';
      else if (a.property.currency !== b.property.currency) unavailableReason = 'currency_mismatch';
    } else if (difference.field === 'area') {
      expectedUnit = a.property.areaUnit === b.property.areaUnit ? a.property.areaUnit : null;
      if (av === null || bv === null) unavailableReason = 'missing_value';
      else if (a.property.areaUnit !== b.property.areaUnit) unavailableReason = 'area_unit_mismatch';
    } else {
      expectedUnit = difference.field === 'bedrooms' ? 'bedrooms' : 'bathrooms';
      if (av === null || bv === null) unavailableReason = 'missing_value';
    }
    if (difference.unit !== expectedUnit || difference.unavailableReason !== unavailableReason ||
        (unavailableReason ? difference.difference !== null : difference.difference !== (av as number) - (bv as number))) {
      ctx.addIssue({ code: 'custom', path: ['differences', index], message: 'Differences must match deterministic comparable evidence and currency safeguards' });
    }
  }
});

const viewingSlotSchema = z.object({
  id: uuid, propertyId: uuid.nullable(), startTime: z.string().datetime({ offset: true }),
  endTime: z.string().datetime({ offset: true }), timeZone: z.string().min(1).max(100),
}).strict().refine((slot) => Date.parse(slot.endTime) > Date.parse(slot.startTime));

const operatingHoursSchema = z.record(z.string().min(1).max(30), z.object({
  start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), end: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
}).strict().refine((hours) => hours.end > hours.start).nullable());

export const structuredChatResponseSchema = z.object({
  version: z.literal('chat_response@1'),
  blocks: z.array(z.discriminatedUnion('type', [
    z.object({ type: z.literal('quick_replies'), promptKey: z.enum(['buyer_property_type']) }).strict(),
    z.object({ type: z.literal('property_cards'), properties: z.array(verifiedPropertyEvidenceSchema).max(20), partial: z.boolean() }).strict(),
    z.object({ type: z.literal('inventory_facets'), facets: inventoryFacetsSchema, snapshotAt: z.string().datetime({ offset: true }) }).strict(),
    z.object({ type: z.literal('property_comparison'), comparison: comparisonSchema }).strict(),
    z.object({ type: z.literal('viewing_slots'), slots: z.array(viewingSlotSchema).max(20) }).strict(),
    z.object({ type: z.literal('booking_status'), status: z.enum(['confirmed', 'pending', 'failed', 'unavailable', 'rescheduled', 'cancelled']), slot: viewingSlotSchema.optional() }).strict(),
    z.object({ type: z.literal('agency_information'), agencyName: z.string().trim().min(1).max(200), timezone: z.string().min(1).max(100), defaultCurrency: z.string().refine((value) => normalizeIso4217Currency(value) === value), operatingHours: operatingHoursSchema }).strict(),
  ])).max(8),
}).strict();

const propertySummarySchema = z.object({
  id: uuid, isDemoSample: z.boolean(), title: z.string().min(1).max(250), price: z.number().finite().nonnegative(),
  currency: z.string().refine((value) => normalizeIso4217Currency(value) === value), bedrooms: z.number().int().nonnegative().nullable(),
  bathrooms: z.number().int().nonnegative().nullable(), city: z.string().min(1), community: z.string().nullable(),
  propertyType: z.enum(['apartment', 'villa', 'townhouse', 'penthouse', 'duplex', 'land', 'commercial', 'office', 'other']),
  listingType: z.enum(['sale', 'rent']), rentalFrequency: z.enum(['yearly', 'monthly', 'weekly', 'daily']).nullable().optional(),
  primaryImageUrl: z.string().url().nullable(), listingUrl: z.string().url(),
}).strict();

const chatResponseShape = {
  sessionId: uuid,
  message: z.string().trim().min(1).max(4000),
  structuredResponse: structuredChatResponseSchema,
  suggestedProperties: z.array(propertySummarySchema).max(20).optional(),
  propertyComparison: comparisonSchema.optional(),
  suggestedViewingSlots: z.array(viewingSlotSchema).max(20).optional(),
  appointmentPrompt: z.boolean().optional(),
  leadCaptured: z.boolean().optional(),
  appointmentConfirmed: z.boolean().optional(),
  appointmentConfirmationSource: z.enum(['appointment_service', 'local_demo']).optional(),
  legacyResponse: z.boolean().optional(),
};

export const apiChatResponseSchema = z.object(chatResponseShape).strict().superRefine((response, ctx) => {
  const booking = response.structuredResponse.blocks.find((block) => block.type === 'booking_status');
  const hasViewingSlots = response.structuredResponse.blocks.some((block) => block.type === 'viewing_slots' && block.slots.length > 0);
  if (response.appointmentPrompt !== undefined && response.appointmentPrompt !== hasViewingSlots) {
    ctx.addIssue({ code: 'custom', path: ['appointmentPrompt'], message: 'Appointment prompt must match validated viewing-slot evidence' });
  }
  if (response.appointmentConfirmed === true && (!booking || booking.type !== 'booking_status' || booking.status !== 'confirmed')) {
    ctx.addIssue({ code: 'custom', path: ['appointmentConfirmed'], message: 'Appointment confirmation must match a confirmed booking block' });
  }
  if (response.propertyComparison && !response.structuredResponse.blocks.some((block) => block.type === 'property_comparison')) {
    ctx.addIssue({ code: 'custom', path: ['propertyComparison'], message: 'Comparison projection must match a structured block' });
  }
  if (response.suggestedViewingSlots && !response.structuredResponse.blocks.some((block) => block.type === 'viewing_slots')) {
    ctx.addIssue({ code: 'custom', path: ['suggestedViewingSlots'], message: 'Viewing slots must match a structured block' });
  }
});

/** Persisted legacy responses remain readable, but only responses with structuredResponse are trusted as current factual blocks. */
export const persistedChatResponseSchema = z.object({ ...chatResponseShape, structuredResponse: structuredChatResponseSchema.optional() }).strict();

export const restoredChatMessageSchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string().max(32_000),
  structuredResponse: structuredChatResponseSchema.optional(),
  legacyResponse: z.boolean().optional(),
}).strict().superRefine((message, ctx) => {
  if (message.role === 'user' && (message.structuredResponse !== undefined || message.legacyResponse !== undefined)) {
    ctx.addIssue({ code: 'custom', path: ['role'], message: 'User messages cannot carry assistant response metadata' });
  }
  if (message.role === 'assistant' && Boolean(message.structuredResponse) === (message.legacyResponse === true)) {
    ctx.addIssue({ code: 'custom', path: ['structuredResponse'], message: 'Assistant messages must be either validated structured responses or marked legacy' });
  }
});

export function safeApiChatResponse(sessionId: string): import('../../types/api.ts').ChatResponse {
  return {
    sessionId,
    message: 'I could not verify that information right now. Please ask me to check the agency catalog again.',
    structuredResponse: { version: 'chat_response@1', blocks: [] },
  };
}

export function validateResponsePlan(value: unknown): ResponsePlan | null {
  const parsed = responsePlanSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function validateStructuredChatResponse(value: unknown, agencyId?: string): StructuredChatResponse | null {
  const parsed = structuredChatResponseSchema.safeParse(value);
  if (!parsed.success) return null;
  if (agencyId && parsed.data.blocks.some((block) => block.type === 'property_cards' && block.properties.some((property) => property.evidence.agencyId !== agencyId))) return null;
  return parsed.data;
}
