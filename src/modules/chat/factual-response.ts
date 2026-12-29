import type { AgencySettings } from '../../types/database.ts';
import type { ResponsePlan, StructuredChatResponse, StructuredChatResponseBlock } from '../../types/chat-response.ts';
import { inventoryFacetsSchema, validateResponsePlan, validateStructuredChatResponse } from '../../lib/validation/chat-response.ts';
import { comparePropertyEvidence } from './property-evidence.ts';
import type { ConversationContext } from './conversation-context.ts';

export interface ResolvedFactualResponse {
  message: string;
  structuredResponse: StructuredChatResponse;
}

function inventorySnapshot(context: ConversationContext): { facets: NonNullable<ReturnType<typeof inventoryFacetsSchema.parse>>; snapshotAt: string } | null {
  const messages = context.getActiveTurnMessages();
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== 'tool' || message.name !== 'get_inventory_facets') continue;
    try {
      const result = JSON.parse(message.content) as { success?: unknown; source?: unknown; data?: unknown };
      if (result.success !== true || result.source !== 'agency_catalog' || !result.data || typeof result.data !== 'object') continue;
      const data = result.data as Record<string, unknown>;
      const facets = inventoryFacetsSchema.safeParse({
        inventoryCount: data.inventoryCount,
        cities: data.cities,
        neighbourhoods: data.neighbourhoods,
        propertyTypes: data.propertyTypes,
      });
      const snapshotAt = data.snapshotAt;
      if (!facets.success || typeof snapshotAt !== 'string' || !Number.isFinite(Date.parse(snapshotAt))) continue;
      return { facets: facets.data, snapshotAt: new Date(snapshotAt).toISOString() };
    } catch {
      // Malformed facet results cannot authorize a visitor-facing fact block.
    }
  }
  return null;
}

function latestSearchUnavailable(context: ConversationContext): boolean {
  const messages = context.getActiveTurnMessages();
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== 'tool' || message.name !== 'search_properties') continue;
    try {
      const result = JSON.parse(message.content) as { success?: unknown; code?: unknown };
      return result.success === false && result.code === 'SERVICE_UNAVAILABLE';
    } catch {
      return false;
    }
  }
  return false;
}

function failedSearchListingType(context: ConversationContext): 'sale' | 'rent' | undefined {
  const messages = context.getActiveTurnMessages();
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== 'assistant' || !message.toolCalls) continue;
    const searchCall = [...message.toolCalls].reverse().find((call) => call.name === 'search_properties');
    if (!searchCall) continue;
    const listingType = searchCall.arguments.listingType;
    if (listingType === 'sale' || listingType === 'rent') return listingType;
    break;
  }
  const preference = context.getLatestConversationPreferences().fields.listingType;
  return preference.state === 'set' ? preference.value : undefined;
}

function unavailableSearchResponse(context: ConversationContext): ResolvedFactualResponse {
  const listingType = failedSearchListingType(context);
  const requestedListings = listingType === 'rent'
    ? 'rental listings'
    : listingType === 'sale'
      ? 'properties for sale'
      : 'current listings';
  const structuredResponse = { version: 'chat_response@1' as const, blocks: [] };
  return {
    message: `I couldn’t verify ${requestedListings} for your search, so I can’t confirm any matches. If you’d like, share another search criterion and I can try again.`,
    structuredResponse,
  };
}

function hasVerifiedPropertyDetails(context: ConversationContext, propertyIds: readonly string[] | undefined): boolean {
  if (!propertyIds?.length) return false;
  const requested = new Set(propertyIds);
  for (const message of context.getMessages()) {
    if (message.role !== 'tool' || message.name !== 'get_property_details') continue;
    try {
      const result = JSON.parse(message.content) as {
        success?: unknown;
        source?: unknown;
        data?: { property?: { id?: unknown } };
      };
      const id = result.data?.property?.id;
      if (result.success === true && result.source === 'agency_catalog' && typeof id === 'string' && requested.has(id)) {
        return context.getVerifiedPropertyEvidence([id]).length === 1;
      }
    } catch {
      // Malformed detail results cannot make a response unrelated to search.
    }
  }
  return false;
}

function planRespondsToUnavailableInventorySearch(
  plan: ResponsePlan,
  context: ConversationContext,
): boolean {
  if (plan.speechAct === 'explain_unverified') return plan.unavailableSubject === 'inventory';
  if (plan.speechAct === 'offer_next_step') {
    return plan.nextStep === 'search_properties' || plan.nextStep === 'try_different_filters';
  }
  if (plan.speechAct === 'present_results') {
    return Boolean(plan.propertyIds?.length) && !hasVerifiedPropertyDetails(context, plan.propertyIds);
  }
  return false;
}

function renderSpeechAct(plan: ResponsePlan, viewingPropertyTitle?: string): string {
  switch (plan.speechAct) {
    case 'greet':
      return 'Hello! How can I help with your property search today?';
    case 'acknowledge':
      if (plan.acknowledgement === 'thanks') return 'You’re welcome. Let me help with the next step.';
      if (plan.acknowledgement === 'request') return 'I understand your request.';
      if (plan.acknowledgement === 'buying') return 'Absolutely, I’d be happy to help you find a property to buy! What kind of property are you looking for?';
      if (plan.acknowledgement === 'renting') return 'Absolutely, I’d be happy to help you find a property to rent.';
      return 'Thanks for sharing what you’re looking for.';
    case 'clarify':
      switch (plan.clarification) {
        case 'listing_intent': return 'Are you looking to buy or rent?';
        case 'city': return 'Which city would you prefer?';
        case 'budget_currency': return 'What currency should I use for your budget?';
        case 'property_choice': return 'Which of the listed properties would you like to know more about?';
        case 'viewing_time': return 'Which verified viewing time would you prefer?';
        case 'contact_consent': return 'Would you like to use the optional contact form?';
        default: return 'Could you tell me a little more about what you need?';
      }
    case 'explain_unverified':
      switch (plan.unavailableSubject) {
        case 'property_details': return 'I couldn’t verify those property details from the catalog.';
        case 'inventory': return 'I couldn’t verify the current inventory information.';
        case 'comparison': return 'I couldn’t verify a comparison from the available property records.';
        case 'availability': return 'I couldn’t verify current viewing times.';
        case 'booking': return 'The appointment service did not confirm a booking.';
        default: return 'I couldn’t verify that agency information.';
      }
    case 'offer_next_step':
      switch (plan.nextStep) {
        case 'search_properties': return 'I can search the agency catalog for matching properties.';
        case 'try_different_filters': return 'You can try different search filters.';
        case 'choose_property': return 'Choose a verified listing and I can help with its details.';
        case 'request_viewing_times': return 'Choose a listing if you would like me to check viewing times.';
        case 'request_viewing': return `I couldn’t verify current viewing times. Would you like me to send a viewing request for ${viewingPropertyTitle}?`;
        case 'contact_agency': return 'You can contact the agency directly for further help.';
        default: return 'Tell me a little more about what you’re looking for.';
      }
    case 'present_results':
      return 'Here is the information I could verify from the available records.';
  }
}

function currentTurnExpressesBroadBuyingIntent(context: ConversationContext): boolean {
  const messages = context.getActiveTurnMessages();
  const currentUserMessage = [...messages].reverse().find((message) => message.role === 'user')?.content ?? '';
  return /\b(?:i(?:'m| am) looking to buy|i want to buy|i(?:'m| am) interested in buying)\b/i.test(currentUserMessage) &&
    !/\b(?:find|show|search for|look for)\b/i.test(currentUserMessage);
}

/** Validates a model response plan, resolves all references from server-owned state, and builds output without model-supplied facts. */
export function resolveFactualResponsePlan(params: {
  rawPlan: unknown;
  context: ConversationContext;
  agencyId: string;
  agencySettings: AgencySettings;
  availabilityEnabled?: boolean;
  onReject?: (diagnostic: { code: string; stage: string; verifiedPropertyEvidenceAvailable: boolean; referencedPropertyResolved: boolean }) => void;
}): ResolvedFactualResponse | null {
  let referencedPropertyResolved = false;
  const reject = (code: string, stage: string, propertyIds?: readonly string[]) => {
    params.onReject?.({ code, stage, verifiedPropertyEvidenceAvailable: params.context.getVerifiedPropertyEvidence([]).length > 0,
      referencedPropertyResolved: propertyIds ? params.context.getVerifiedPropertyEvidence(propertyIds).length === propertyIds.length : referencedPropertyResolved });
    return null;
  };
  const plan = validateResponsePlan(params.rawPlan);
  if (!plan) return null;

  // A failed catalog call must not become a false result claim or a generic
  // fallback. Keep this scoped to an unavailable search result in the active
  // turn; successful empty searches retain their existing response behavior.
  if (latestSearchUnavailable(params.context) && planRespondsToUnavailableInventorySearch(plan, params.context)) {
    return unavailableSearchResponse(params.context);
  }

  // The fixed demo runtime has no verified appointment service. Do not let a
  // model-selected speech act promise that a lookup can be performed.
  if (params.availabilityEnabled === false && (
    plan.viewingSlotIds !== undefined ||
    (plan.speechAct === 'clarify' && plan.clarification === 'viewing_time') ||
    (plan.speechAct === 'offer_next_step' && plan.nextStep === 'request_viewing_times')
  )) return reject('availability_disabled', 'availability_gate');

  const hasReferences = Boolean(
    plan.propertyIds || plan.comparisonPropertyIds || plan.inventoryFacets || plan.viewingSlotIds || plan.bookingStatus || plan.agencyInformation
  );
  const viewingRequestOffer = plan.speechAct === 'offer_next_step' && plan.nextStep === 'request_viewing';
  const otherReferences = Boolean(plan.comparisonPropertyIds || plan.inventoryFacets || plan.viewingSlotIds || plan.bookingStatus || plan.agencyInformation);
  if ((plan.speechAct === 'present_results' && !hasReferences) ||
      (plan.speechAct !== 'present_results' && hasReferences &&
       !(viewingRequestOffer && plan.propertyIds?.length === 1 && !otherReferences))) return reject('reference_shape_invalid', 'plan_shape', plan.propertyIds);

  const blocks: StructuredChatResponseBlock[] = [];
  if (plan.propertyIds) {
    // Property references may point to listings returned in earlier persisted
    // turns. ConversationContext validates their provenance and tenant before
    // returning them; IDs from the plan alone never authorize a property.
    const properties = params.context.getVerifiedPropertyEvidence(plan.propertyIds);
    if (properties.length !== plan.propertyIds.length) return reject('property_reference_unresolved', 'property_resolution', plan.propertyIds);
    referencedPropertyResolved = true;
    if (properties.some((property) => property.evidence.agencyId !== params.agencyId)) return reject('property_tenant_mismatch', 'property_resolution', plan.propertyIds);
    blocks.push({ type: 'property_cards', properties, partial: true });
  }

  const viewingProperty = plan.speechAct === 'offer_next_step' && plan.nextStep === 'request_viewing'
    ? params.context.getVerifiedPropertyEvidence(plan.propertyIds ?? [])
    : [];
  if (plan.nextStep === 'request_viewing' && viewingProperty.length !== 1) return reject('viewing_property_not_unique', 'viewing_property_resolution', plan.propertyIds);

  if (plan.inventoryFacets) {
    const snapshot = inventorySnapshot(params.context);
    if (!snapshot) return null;
    blocks.push({ type: 'inventory_facets', facets: snapshot.facets, snapshotAt: snapshot.snapshotAt });
  }

  if (plan.comparisonPropertyIds) {
    const properties = params.context.getVerifiedPropertyEvidence(plan.comparisonPropertyIds);
    if (properties.length !== plan.comparisonPropertyIds.length || properties.some((property) => property.evidence.agencyId !== params.agencyId)) return null;
    blocks.push({ type: 'property_comparison', comparison: comparePropertyEvidence(properties) });
  }

  if (plan.viewingSlotIds) {
    const slots = plan.viewingSlotIds.map((id) => params.context.getCurrentTurnVerifiedViewingSlot(id));
    if (slots.some((slot) => slot === null)) return null;
    blocks.push({ type: 'viewing_slots', slots: slots.map((slot) => ({
      id: slot!.id, propertyId: slot!.propertyId, startTime: slot!.startTime, endTime: slot!.endTime, timeZone: slot!.timeZone,
    })) });
  }

  if (plan.bookingStatus) {
    const outcome = params.context.getCurrentTurnBookingOutcome();
    if (!outcome) return null;
    const slot = outcome.slotId ? params.context.getCurrentTurnVerifiedViewingSlot(outcome.slotId) : null;
    blocks.push({
      type: 'booking_status', status: outcome.status,
      ...(slot ? { slot: { id: slot.id, propertyId: slot.propertyId, startTime: slot.startTime, endTime: slot.endTime, timeZone: slot.timeZone } } : {}),
    });
  }

  if (plan.agencyInformation) {
    blocks.push({
      type: 'agency_information',
      agencyName: params.agencySettings.agency_name,
      timezone: params.agencySettings.timezone,
      defaultCurrency: params.agencySettings.default_currency,
      operatingHours: params.agencySettings.operating_hours,
    });
  }

  if (plan.speechAct === 'acknowledge' && plan.acknowledgement === 'buying' && currentTurnExpressesBroadBuyingIntent(params.context)) {
    blocks.push({ type: 'quick_replies', promptKey: 'buyer_property_type' });
  }

  if (blocks.length > 8) return null;
  const structuredResponse = validateStructuredChatResponse({ version: 'chat_response@1', blocks }, params.agencyId);
  if (!structuredResponse) return null;
  return { message: renderSpeechAct(plan, viewingProperty[0]?.title), structuredResponse };
}

export function safeFactualResponse(message = 'I couldn’t verify that information right now. Please try again or ask me to check the agency catalog.'): ResolvedFactualResponse {
  return { message, structuredResponse: { version: 'chat_response@1', blocks: [] } };
}

export function safeResponsePreservingBooking(context: ConversationContext): ResolvedFactualResponse {
  const outcome = context.getCurrentTurnBookingOutcome();
  if (!outcome) return safeFactualResponse();
  const verifiedSlot = outcome.slotId ? context.getCurrentTurnVerifiedViewingSlot(outcome.slotId) : null;
  const block: StructuredChatResponseBlock = {
    type: 'booking_status', status: outcome.status,
    ...(verifiedSlot ? { slot: { id: verifiedSlot.id, propertyId: verifiedSlot.propertyId, startTime: verifiedSlot.startTime, endTime: verifiedSlot.endTime, timeZone: verifiedSlot.timeZone } } : {}),
  };
  const message = outcome.status === 'confirmed'
    ? 'The appointment service confirmed your booking.'
    : outcome.status === 'rescheduled'
      ? 'The appointment service confirmed the change to your viewing.'
      : outcome.status === 'cancelled'
        ? 'The appointment service confirmed the viewing cancellation.'
    : outcome.status === 'pending'
      ? 'Your booking is pending confirmation from the appointment service.'
      : outcome.status === 'failed'
        ? 'The appointment service did not complete the booking.'
        : 'The appointment service could not verify the booking.';
  const structuredResponse = validateStructuredChatResponse({ version: 'chat_response@1', blocks: [block] });
  return structuredResponse ? { message, structuredResponse } : safeFactualResponse();
}
