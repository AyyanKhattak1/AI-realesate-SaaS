import type { InventoryFacetsResult, PropertySummary, ViewingSlotSummary } from './api.ts';
import type { PropertyComparison, VerifiedPropertyEvidence } from './property-evidence.ts';

export const CHAT_RESPONSE_SCHEMA_VERSION = 'chat_response@1' as const;
export const RESPONSE_PLAN_SCHEMA_VERSION = 'response_plan@1' as const;

export type ResponsePlanSpeechAct =
  | 'greet'
  | 'acknowledge'
  | 'clarify'
  | 'explain_unverified'
  | 'offer_next_step'
  | 'present_results';

export type ResponsePlanClarification =
  | 'listing_intent'
  | 'city'
  | 'budget_currency'
  | 'property_choice'
  | 'viewing_time'
  | 'contact_consent'
  | 'general';

export type ResponsePlanNextStep =
  | 'search_properties'
  | 'try_different_filters'
  | 'choose_property'
  | 'request_viewing_times'
  | 'request_viewing'
  | 'contact_agency'
  | 'clarify_requirements';

export type ResponsePlanSubject =
  | 'property_details'
  | 'inventory'
  | 'comparison'
  | 'availability'
  | 'booking'
  | 'agency_information';

/** Model-selected references and intent only. This type deliberately has no display strings or fact values. */
export interface ResponsePlan {
  version: typeof RESPONSE_PLAN_SCHEMA_VERSION;
  speechAct: ResponsePlanSpeechAct;
  clarification?: ResponsePlanClarification;
  acknowledgement?: 'requirements' | 'thanks' | 'request' | 'buying' | 'renting';
  unavailableSubject?: ResponsePlanSubject;
  nextStep?: ResponsePlanNextStep;
  propertyIds?: string[];
  comparisonPropertyIds?: string[];
  inventoryFacets?: boolean;
  viewingSlotIds?: string[];
  bookingStatus?: boolean;
  agencyInformation?: boolean;
}

export type StructuredChatResponseBlock =
  | { type: 'quick_replies'; promptKey: 'buyer_property_type' }
  | { type: 'property_cards'; properties: VerifiedPropertyEvidence[]; partial: boolean }
  | { type: 'inventory_facets'; facets: InventoryFacetsResult; snapshotAt: string }
  | { type: 'property_comparison'; comparison: PropertyComparison }
  | { type: 'viewing_slots'; slots: ViewingSlotSummary[] }
  | { type: 'booking_status'; status: 'confirmed' | 'pending' | 'failed' | 'unavailable' | 'rescheduled' | 'cancelled'; slot?: ViewingSlotSummary }
  | { type: 'agency_information'; agencyName: string; timezone: string; defaultCurrency: string; operatingHours: Record<string, { start: string; end: string } | null> };

export interface StructuredChatResponse {
  version: typeof CHAT_RESPONSE_SCHEMA_VERSION;
  blocks: StructuredChatResponseBlock[];
}

/** Compatibility projection for existing clients; new clients render structuredResponse. */
export interface LegacyChatResponseProjection {
  suggestedProperties?: PropertySummary[];
  propertyComparison?: PropertyComparison;
  suggestedViewingSlots?: ViewingSlotSummary[];
  appointmentPrompt?: boolean;
  appointmentConfirmed?: boolean;
  appointmentConfirmationSource?: 'appointment_service' | 'local_demo';
}
