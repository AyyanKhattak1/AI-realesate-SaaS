import type { ListingType, PropertyType } from './database.ts';

export const CONVERSATION_PREFERENCES_SCHEMA_VERSION = 'conversation_preferences@1' as const;
export const MAX_PREFERENCE_EVIDENCE_QUOTE_LENGTH = 300;

export const CONVERSATION_PREFERENCE_FIELDS = [
  'listingType',
  'propertyTypes',
  'city',
  'community',
  'budget',
  'minBedrooms',
  'maxBedrooms',
  'minBathrooms',
  'amenities',
] as const;

export type ConversationPreferenceFieldKey = (typeof CONVERSATION_PREFERENCE_FIELDS)[number];

export interface ConversationPreferenceProvenance {
  source: 'visitor_message';
  strength: 'hard';
  evidenceQuote: string;
  updatedAt: string;
}

export type ConversationPreferenceFieldState<T> =
  | { state: 'unset' }
  | { state: 'set'; value: T; provenance: ConversationPreferenceProvenance }
  | { state: 'cleared'; provenance: ConversationPreferenceProvenance };

export interface ConversationBudgetPreference {
  minPrice?: number;
  maxPrice?: number;
  currency: string;
}

export interface ConversationPreferencesFields {
  listingType: ConversationPreferenceFieldState<ListingType>;
  propertyTypes: ConversationPreferenceFieldState<PropertyType[]>;
  city: ConversationPreferenceFieldState<string>;
  community: ConversationPreferenceFieldState<string>;
  budget: ConversationPreferenceFieldState<ConversationBudgetPreference>;
  minBedrooms: ConversationPreferenceFieldState<number>;
  maxBedrooms: ConversationPreferenceFieldState<number>;
  minBathrooms: ConversationPreferenceFieldState<number>;
  amenities: ConversationPreferenceFieldState<string[]>;
}

export interface ConversationPreferencesSnapshot {
  version: typeof CONVERSATION_PREFERENCES_SCHEMA_VERSION;
  agencyId: string;
  conversationId: string;
  updatedAt: string | null;
  fields: ConversationPreferencesFields;
}

export interface ConversationPreferenceConflict {
  field: ConversationPreferenceFieldKey | 'currency';
  storedValue: unknown;
  requestedValue: unknown;
  reason: string;
}
