import { z } from 'zod';
import { listingTypeSchema, propertyTypeSchema } from '../../lib/validation/api.ts';
import { normalizeIso4217Currency } from '../../lib/validation/iso4217-currency.ts';
import type { PropertySearchFilters } from '../../types/api.ts';
import type { PropertyType } from '../../types/database.ts';
import type { LeadQualificationCriteria } from '../../types/leads.ts';
import {
  CONVERSATION_PREFERENCES_SCHEMA_VERSION,
  CONVERSATION_PREFERENCE_FIELDS,
  MAX_PREFERENCE_EVIDENCE_QUOTE_LENGTH,
  type ConversationBudgetPreference,
  type ConversationPreferenceConflict,
  type ConversationPreferenceFieldKey,
  type ConversationPreferenceFieldState,
  type ConversationPreferenceProvenance,
  type ConversationPreferencesSnapshot,
} from '../../types/preferences.ts';
import type { AIMessage } from '../../types/providers.ts';

const ISO_TIMESTAMP_CHECK = (value: string): boolean => Number.isFinite(Date.parse(value));

const isoCurrencySchema = z
  .string()
  .transform((value) => normalizeIso4217Currency(value))
  .pipe(z.string());

export const conversationPreferenceFieldKeySchema = z.enum(CONVERSATION_PREFERENCE_FIELDS);

export const conversationBudgetPreferenceSchema = z
  .object({
    minPrice: z.number().finite().min(0).optional(),
    maxPrice: z.number().finite().min(0).optional(),
    currency: isoCurrencySchema,
  })
  .strict()
  .refine((b) => b.minPrice !== undefined || b.maxPrice !== undefined, {
    message: 'budget requires at least one of minPrice or maxPrice',
  })
  .refine((b) => b.minPrice === undefined || b.maxPrice === undefined || b.minPrice <= b.maxPrice, {
    message: 'budget.minPrice must not exceed budget.maxPrice',
    path: ['maxPrice'],
  });

const preferenceSetInputSchema = z
  .object({
    listingType: listingTypeSchema.optional(),
    propertyTypes: z.array(propertyTypeSchema).min(1).max(9).optional(),
    city: z.string().trim().min(1).max(100).optional(),
    community: z.string().trim().min(1).max(100).optional(),
    budget: conversationBudgetPreferenceSchema.optional(),
    minBedrooms: z.number().int().min(0).max(20).optional(),
    maxBedrooms: z.number().int().min(0).max(20).optional(),
    minBathrooms: z.number().finite().min(0).max(20).optional(),
    amenities: z.array(z.string().trim().min(1).max(60)).min(1).max(20).optional(),
  })
  .strict();

export const updateConversationPreferencesInputSchema = z
  .object({
    set: preferenceSetInputSchema.optional(),
    clear: z
      .array(conversationPreferenceFieldKeySchema)
      .min(1)
      .max(CONVERSATION_PREFERENCE_FIELDS.length)
      .refine((keys) => new Set(keys).size === keys.length, {
        message: 'clear must not contain duplicate preference field names',
      })
      .optional(),
    evidenceQuote: z
      .string()
      .trim()
      .min(1, 'evidenceQuote must be a non-empty verbatim quote from the current visitor message')
      .max(
        MAX_PREFERENCE_EVIDENCE_QUOTE_LENGTH,
        `evidenceQuote must not exceed ${MAX_PREFERENCE_EVIDENCE_QUOTE_LENGTH} characters`
      ),
  })
  .strict()
  .superRefine((data, ctx) => {
    const setKeys = data.set
      ? (Object.keys(data.set) as ConversationPreferenceFieldKey[]).filter((k) => data.set![k] !== undefined)
      : [];
    const clearKeys = data.clear ?? [];

    if (setKeys.length === 0 && clearKeys.length === 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'At least one field in set or clear is required',
      });
      return;
    }

    const clearSet = new Set(clearKeys);
    for (const key of setKeys) {
      if (clearSet.has(key)) {
        ctx.addIssue({
          code: 'custom',
          message: `Cannot both set and clear '${key}' in the same update`,
          path: ['clear'],
        });
      }
    }

    if (
      data.set?.minBedrooms !== undefined &&
      data.set?.maxBedrooms !== undefined &&
      data.set.minBedrooms > data.set.maxBedrooms
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'minBedrooms must not exceed maxBedrooms',
        path: ['set', 'maxBedrooms'],
      });
    }
  });

export type UpdateConversationPreferencesInput = z.infer<typeof updateConversationPreferencesInputSchema>;

const provenanceSchema = z
  .object({
    source: z.literal('visitor_message'),
    strength: z.literal('hard'),
    evidenceQuote: z.string().trim().min(1).max(MAX_PREFERENCE_EVIDENCE_QUOTE_LENGTH),
    updatedAt: z.string().refine(ISO_TIMESTAMP_CHECK, 'updatedAt must be a valid timestamp'),
  })
  .strict();

function makeFieldStateSchema<T extends z.ZodTypeAny>(valueSchema: T) {
  return z.discriminatedUnion('state', [
    z.object({ state: z.literal('unset') }).strict(),
    z.object({ state: z.literal('set'), value: valueSchema, provenance: provenanceSchema }).strict(),
    z.object({ state: z.literal('cleared'), provenance: provenanceSchema }).strict(),
  ]);
}

export const conversationPreferencesSnapshotSchema = z
  .object({
    version: z.literal(CONVERSATION_PREFERENCES_SCHEMA_VERSION),
    agencyId: z.string().trim().min(1),
    conversationId: z.string().trim().min(1),
    updatedAt: z.string().refine(ISO_TIMESTAMP_CHECK).nullable(),
    fields: z
      .object({
        listingType: makeFieldStateSchema(listingTypeSchema),
        propertyTypes: makeFieldStateSchema(z.array(propertyTypeSchema).min(1).max(9)),
        city: makeFieldStateSchema(z.string().trim().min(1).max(100)),
        community: makeFieldStateSchema(z.string().trim().min(1).max(100)),
        budget: makeFieldStateSchema(conversationBudgetPreferenceSchema),
        minBedrooms: makeFieldStateSchema(z.number().int().min(0).max(20)),
        maxBedrooms: makeFieldStateSchema(z.number().int().min(0).max(20)),
        minBathrooms: makeFieldStateSchema(z.number().finite().min(0).max(20)),
        amenities: makeFieldStateSchema(z.array(z.string().trim().min(1).max(60)).min(1).max(20)),
      })
      .strict(),
  })
  .strict()
  .superRefine((snapshot, ctx) => {
    const minBed = snapshot.fields.minBedrooms;
    const maxBed = snapshot.fields.maxBedrooms;
    if (minBed.state === 'set' && maxBed.state === 'set' && minBed.value > maxBed.value) {
      ctx.addIssue({
        code: 'custom',
        message: 'Snapshot minBedrooms must not exceed maxBedrooms',
        path: ['fields', 'maxBedrooms'],
      });
    }
  });

export function createEmptyConversationPreferencesSnapshot(
  agencyId: string,
  conversationId: string
): ConversationPreferencesSnapshot {
  return {
    version: CONVERSATION_PREFERENCES_SCHEMA_VERSION,
    agencyId,
    conversationId,
    updatedAt: null,
    fields: {
      listingType: { state: 'unset' },
      propertyTypes: { state: 'unset' },
      city: { state: 'unset' },
      community: { state: 'unset' },
      budget: { state: 'unset' },
      minBedrooms: { state: 'unset' },
      maxBedrooms: { state: 'unset' },
      minBathrooms: { state: 'unset' },
      amenities: { state: 'unset' },
    },
  };
}

export function cloneConversationPreferencesSnapshot(
  snapshot: ConversationPreferencesSnapshot
): ConversationPreferencesSnapshot {
  return JSON.parse(JSON.stringify(snapshot)) as ConversationPreferencesSnapshot;
}

export function normalizeComparablePreferenceText(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLocaleLowerCase();
}

function deduplicatePropertyTypes(values: readonly PropertyType[]): PropertyType[] {
  return [...new Set(values)];
}

function deduplicateAmenities(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    const key = normalizeComparablePreferenceText(trimmed);
    if (!trimmed || seen.has(key)) continue;
    seen.add(key);
    normalized.push(trimmed);
  }
  return normalized;
}

function normalizeBudget(budget: ConversationBudgetPreference): ConversationBudgetPreference {
  const result: ConversationBudgetPreference = { currency: budget.currency };
  if (budget.minPrice !== undefined) result.minPrice = budget.minPrice;
  if (budget.maxPrice !== undefined) result.maxPrice = budget.maxPrice;
  return result;
}

export function verifyPreferenceEvidenceQuote(
  evidenceQuote: unknown,
  currentUserMessage: unknown
): { valid: true; quote: string } | { valid: false; reason: string } {
  if (typeof evidenceQuote !== 'string') {
    return { valid: false, reason: 'An evidenceQuote string from the current visitor message is required.' };
  }
  const trimmedQuote = evidenceQuote.trim();
  if (trimmedQuote.length === 0) {
    return { valid: false, reason: 'evidenceQuote must not be empty.' };
  }
  if (trimmedQuote.length > MAX_PREFERENCE_EVIDENCE_QUOTE_LENGTH) {
    return {
      valid: false,
      reason: `evidenceQuote must not exceed ${MAX_PREFERENCE_EVIDENCE_QUOTE_LENGTH} characters.`,
    };
  }
  if (typeof currentUserMessage !== 'string' || currentUserMessage.trim().length === 0) {
    return {
      valid: false,
      reason: 'Current visitor message is unavailable for evidence verification.',
    };
  }
  if (!currentUserMessage.includes(trimmedQuote)) {
    return {
      valid: false,
      reason: 'evidenceQuote must be an exact verbatim substring of the current visitor message.',
    };
  }
  return { valid: true, quote: trimmedQuote };
}

export function applyConversationPreferenceUpdate(params: {
  previousSnapshot: ConversationPreferencesSnapshot;
  rawInput: unknown;
  currentUserMessage: unknown;
  agencyId: string;
  conversationId: string;
  now?: string;
}):
  | {
      success: true;
      snapshot: ConversationPreferencesSnapshot;
      updatedFields: ConversationPreferenceFieldKey[];
      clearedFields: ConversationPreferenceFieldKey[];
    }
  | {
      success: false;
      error: string;
      code: 'VALIDATION_ERROR' | 'INVALID_ARGUMENTS';
    } {
  const { previousSnapshot, rawInput, currentUserMessage, agencyId, conversationId } = params;
  if (previousSnapshot.agencyId !== agencyId || previousSnapshot.conversationId !== conversationId) {
    return {
      success: false,
      error: 'Conversation preference ownership mismatch.',
      code: 'VALIDATION_ERROR',
    };
  }

  const parsedInput = updateConversationPreferencesInputSchema.safeParse(rawInput);
  if (!parsedInput.success) {
    const details = parsedInput.error.issues.map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`).join('; ');
    return {
      success: false,
      error: `Invalid preference update: ${details}`,
      code: 'INVALID_ARGUMENTS',
    };
  }

  const input = parsedInput.data;
  const evidenceCheck = verifyPreferenceEvidenceQuote(input.evidenceQuote, currentUserMessage);
  if (!evidenceCheck.valid) {
    return {
      success: false,
      error: evidenceCheck.reason,
      code: 'VALIDATION_ERROR',
    };
  }

  // Listing type and property type are persisted as search constraints, not
  // inferred from a bare conversational statement of buying/renting intent.
  // Other concrete fields in the same update remain independently eligible.
  const message = typeof currentUserMessage === 'string' ? currentUserMessage : '';
  const explicitSearchRequest = /\b(?:search|find|show)\b[\s\S]{0,100}\b(?:properties|listings|homes?|apartments?|villas?|townhouses?|penthouses?|duplex(?:es)?|land|commercial|offices?)\b/i.test(message);
  const broadIntentOnly = /\b(?:i(?:['’]m|\s+am)\s+looking\s+to\s+buy|i\s+want\s+to\s+buy|i(?:['’]m|\s+am)\s+interested\s+in\s+buying|i\s+want\s+to\s+rent|i(?:['’]m|\s+am)\s+looking\s+to\s+rent|i(?:['’]m|\s+am)\s+interested\s+in\s+renting)\b/i.test(message) && !explicitSearchRequest;
  const concretePropertyTypeTerms: Partial<Record<NonNullable<NonNullable<typeof input.set>['propertyTypes']>[number], RegExp>> = {
    villa: /\bvillas?\b/i,
    townhouse: /\btownhouses?\b/i,
    penthouse: /\bpenthouses?\b/i,
    duplex: /\bduplex(?:es)?\b/i,
    land: /\bland\b/i,
    commercial: /\bcommercial\b/i,
    office: /\boffices?\b/i,
  };
  const concreteBroadIntentTypes = input.set?.propertyTypes?.filter((type) => concretePropertyTypeTerms[type]?.test(message));
  const setData = input.set && broadIntentOnly
    ? { ...input.set, listingType: undefined, propertyTypes: concreteBroadIntentTypes?.length ? concreteBroadIntentTypes : undefined }
    : input.set;
  const clearData = broadIntentOnly
    ? input.clear?.filter((field) => field !== 'listingType' && field !== 'propertyTypes')
    : input.clear;
  const hasSetPreference = Boolean(setData && Object.values(setData).some((value) => value !== undefined));
  if (!hasSetPreference && (clearData?.length ?? 0) === 0) {
    return { success: true, snapshot: cloneConversationPreferencesSnapshot(previousSnapshot), updatedFields: [], clearedFields: [] };
  }

  const updatedAt = params.now && ISO_TIMESTAMP_CHECK(params.now)
    ? new Date(params.now).toISOString()
    : new Date().toISOString();

  const provenance: ConversationPreferenceProvenance = {
    source: 'visitor_message',
    strength: 'hard',
    evidenceQuote: evidenceCheck.quote,
    updatedAt,
  };

  const next = cloneConversationPreferencesSnapshot(previousSnapshot);
  next.updatedAt = updatedAt;

  const clearedFields: ConversationPreferenceFieldKey[] = [];
  for (const field of clearData ?? []) {
    const clearedState = { state: 'cleared' as const, provenance: { ...provenance } };
    switch (field) {
      case 'listingType': next.fields.listingType = clearedState; break;
      case 'propertyTypes': next.fields.propertyTypes = clearedState; break;
      case 'city': next.fields.city = clearedState; break;
      case 'community': next.fields.community = clearedState; break;
      case 'budget': next.fields.budget = clearedState; break;
      case 'minBedrooms': next.fields.minBedrooms = clearedState; break;
      case 'maxBedrooms': next.fields.maxBedrooms = clearedState; break;
      case 'minBathrooms': next.fields.minBathrooms = clearedState; break;
      case 'amenities': next.fields.amenities = clearedState; break;
    }
    clearedFields.push(field);
  }

  const updatedFields: ConversationPreferenceFieldKey[] = [];
  if (setData) {
    if (setData.listingType !== undefined) {
      next.fields.listingType = { state: 'set', value: setData.listingType, provenance: { ...provenance } };
      updatedFields.push('listingType');
    }
    if (setData.propertyTypes !== undefined) {
      const normalizedTypes = deduplicatePropertyTypes(setData.propertyTypes);
      next.fields.propertyTypes = { state: 'set', value: normalizedTypes, provenance: { ...provenance } };
      updatedFields.push('propertyTypes');
    }
    if (setData.city !== undefined) {
      next.fields.city = { state: 'set', value: setData.city, provenance: { ...provenance } };
      updatedFields.push('city');
    }
    if (setData.community !== undefined) {
      next.fields.community = { state: 'set', value: setData.community, provenance: { ...provenance } };
      updatedFields.push('community');
    }
    if (setData.budget !== undefined) {
      next.fields.budget = {
        state: 'set',
        value: normalizeBudget(setData.budget),
        provenance: { ...provenance },
      };
      updatedFields.push('budget');
    }
    if (setData.minBedrooms !== undefined) {
      next.fields.minBedrooms = { state: 'set', value: setData.minBedrooms, provenance: { ...provenance } };
      updatedFields.push('minBedrooms');
    }
    if (setData.maxBedrooms !== undefined) {
      next.fields.maxBedrooms = { state: 'set', value: setData.maxBedrooms, provenance: { ...provenance } };
      updatedFields.push('maxBedrooms');
    }
    if (setData.minBathrooms !== undefined) {
      next.fields.minBathrooms = { state: 'set', value: setData.minBathrooms, provenance: { ...provenance } };
      updatedFields.push('minBathrooms');
    }
    if (setData.amenities !== undefined) {
      const normalizedAmenities = deduplicateAmenities(setData.amenities);
      next.fields.amenities = { state: 'set', value: normalizedAmenities, provenance: { ...provenance } };
      updatedFields.push('amenities');
    }
  }

  const snapshotValidation = conversationPreferencesSnapshotSchema.safeParse(next);
  if (!snapshotValidation.success) {
    const details = snapshotValidation.error.issues.map((issue) => issue.message).join('; ');
    return {
      success: false,
      error: `Preference update rejected because resulting preferences are inconsistent: ${details}`,
      code: 'VALIDATION_ERROR',
    };
  }

  return {
    success: true,
    snapshot: cloneConversationPreferencesSnapshot(snapshotValidation.data),
    updatedFields,
    clearedFields,
  };
}

export function validateConversationPreferencesSnapshot(
  rawSnapshot: unknown,
  expectedAgencyId: string,
  expectedConversationId: string
): ConversationPreferencesSnapshot | null {
  const parsed = conversationPreferencesSnapshotSchema.safeParse(rawSnapshot);
  if (!parsed.success) return null;
  if (
    parsed.data.agencyId !== expectedAgencyId ||
    parsed.data.conversationId !== expectedConversationId
  ) {
    return null;
  }
  return cloneConversationPreferencesSnapshot(parsed.data);
}

export function extractValidPreferencesSnapshotFromToolMessage(
  message: AIMessage,
  expectedAgencyId: string,
  expectedConversationId: string
): ConversationPreferencesSnapshot | null {
  if (message.role !== 'tool' || message.name !== 'update_conversation_preferences') {
    return null;
  }
  try {
    const parsed = JSON.parse(message.content) as {
      success?: unknown;
      source?: unknown;
      data?: { snapshot?: unknown };
    };
    if (
      parsed.success !== true ||
      parsed.source !== 'conversation_preferences' ||
      !parsed.data ||
      typeof parsed.data !== 'object'
    ) {
      return null;
    }
    return validateConversationPreferencesSnapshot(
      parsed.data.snapshot,
      expectedAgencyId,
      expectedConversationId
    );
  } catch {
    return null;
  }
}

export function reconstructLatestConversationPreferences(
  messages: readonly AIMessage[],
  agencyId: string,
  conversationId: string
): ConversationPreferencesSnapshot {
  for (let index = messages.length - 1; index >= 0; index--) {
    const snapshot = extractValidPreferencesSnapshotFromToolMessage(
      messages[index],
      agencyId,
      conversationId
    );
    if (snapshot) return snapshot;
  }
  return createEmptyConversationPreferencesSnapshot(agencyId, conversationId);
}

function setFieldValue<T>(field: ConversationPreferenceFieldState<T>): T | undefined {
  return field.state === 'set' ? field.value : undefined;
}

export interface SearchFilterInput {
  listingType?: PropertySearchFilters['listingType'];
  propertyType?: PropertySearchFilters['propertyType'];
  city?: string;
  community?: string;
  minPrice?: number;
  maxPrice?: number;
  currency?: string;
  minBedrooms?: number;
  maxBedrooms?: number;
  minBathrooms?: number;
  amenities?: string[];
  searchQuery?: string;
  page?: number;
  limit?: number;
}

export function mergePreferencesWithSearchFilters(params: {
  preferences: ConversationPreferencesSnapshot;
  qualifiedCriteria: LeadQualificationCriteria;
  searchArgs: SearchFilterInput;
}):
  | { ok: true; filters: PropertySearchFilters }
  | {
      ok: false;
      code: 'PREFERENCE_CONFLICT' | 'VALIDATION_ERROR';
      error: string;
      conflicts: ConversationPreferenceConflict[];
    } {
  const { preferences, qualifiedCriteria, searchArgs } = params;
  const { fields } = preferences;
  const conflicts: ConversationPreferenceConflict[] = [];

  // 1. listingType
  const storedListingType = setFieldValue(fields.listingType);
  let effectiveListingType = searchArgs.listingType;
  if (storedListingType !== undefined) {
    if (searchArgs.listingType !== undefined && searchArgs.listingType !== storedListingType) {
      conflicts.push({
        field: 'listingType',
        storedValue: storedListingType,
        requestedValue: searchArgs.listingType,
        reason: `Stored preference requires '${storedListingType}', which conflicts with requested '${searchArgs.listingType}'.`,
      });
    } else {
      effectiveListingType = storedListingType;
    }
  }

  // 2. propertyTypes
  const storedPropertyTypes = setFieldValue(fields.propertyTypes);
  const rawArgTypes = searchArgs.propertyType === undefined
    ? undefined
    : deduplicatePropertyTypes(Array.isArray(searchArgs.propertyType) ? searchArgs.propertyType : [searchArgs.propertyType]);
  let effectivePropertyType: PropertySearchFilters['propertyType'];
  if (storedPropertyTypes !== undefined) {
    const allowedSet = new Set(storedPropertyTypes);
    if (rawArgTypes !== undefined) {
      if (rawArgTypes.length === 0 || rawArgTypes.some((type) => !allowedSet.has(type))) {
        conflicts.push({
          field: 'propertyTypes',
          storedValue: storedPropertyTypes,
          requestedValue: rawArgTypes,
          reason: 'Requested propertyType conflicts with stored propertyTypes preference.',
        });
      } else {
        effectivePropertyType = rawArgTypes.length === 1 ? rawArgTypes[0] : rawArgTypes;
      }
    } else {
      effectivePropertyType = storedPropertyTypes.length === 1 ? storedPropertyTypes[0] : storedPropertyTypes;
    }
  } else if (rawArgTypes !== undefined && rawArgTypes.length > 0) {
    effectivePropertyType = rawArgTypes.length === 1 ? rawArgTypes[0] : rawArgTypes;
  }

  // 3. city
  const storedCity = setFieldValue(fields.city);
  let effectiveCity = searchArgs.city;
  if (storedCity !== undefined) {
    if (
      searchArgs.city !== undefined &&
      normalizeComparablePreferenceText(searchArgs.city) !== normalizeComparablePreferenceText(storedCity)
    ) {
      conflicts.push({
        field: 'city',
        storedValue: storedCity,
        requestedValue: searchArgs.city,
        reason: `Stored city preference is '${storedCity}', which conflicts with '${searchArgs.city}'.`,
      });
    } else {
      effectiveCity = storedCity;
    }
  }

  // 4. community
  const storedCommunity = setFieldValue(fields.community);
  let effectiveCommunity = searchArgs.community;
  if (storedCommunity !== undefined) {
    if (
      searchArgs.community !== undefined &&
      normalizeComparablePreferenceText(searchArgs.community) !== normalizeComparablePreferenceText(storedCommunity)
    ) {
      conflicts.push({
        field: 'community',
        storedValue: storedCommunity,
        requestedValue: searchArgs.community,
        reason: `Stored community preference is '${storedCommunity}', which conflicts with '${searchArgs.community}'.`,
      });
    } else {
      effectiveCommunity = storedCommunity;
    }
  }

  // 5. minBedrooms & maxBedrooms
  const storedMinBed = setFieldValue(fields.minBedrooms);
  const storedMaxBed = setFieldValue(fields.maxBedrooms);
  const argMinBed = searchArgs.minBedrooms;
  const argMaxBed = searchArgs.maxBedrooms;

  if (storedMinBed !== undefined && argMinBed !== undefined && argMinBed < storedMinBed) {
    conflicts.push({
      field: 'minBedrooms',
      storedValue: storedMinBed,
      requestedValue: argMinBed,
      reason: `Requested minBedrooms (${argMinBed}) relaxes stored minimum (${storedMinBed}); update the preference before searching.`,
    });
  }
  if (storedMaxBed !== undefined && argMaxBed !== undefined && argMaxBed > storedMaxBed) {
    conflicts.push({
      field: 'maxBedrooms',
      storedValue: storedMaxBed,
      requestedValue: argMaxBed,
      reason: `Requested maxBedrooms (${argMaxBed}) relaxes stored maximum (${storedMaxBed}); update the preference before searching.`,
    });
  }

  const effectiveMinBed =
    storedMinBed !== undefined && argMinBed !== undefined
      ? Math.max(storedMinBed, argMinBed)
      : (storedMinBed ?? argMinBed);
  const effectiveMaxBed =
    storedMaxBed !== undefined && argMaxBed !== undefined
      ? Math.min(storedMaxBed, argMaxBed)
      : (storedMaxBed ?? argMaxBed);

  if (effectiveMinBed !== undefined && effectiveMaxBed !== undefined && effectiveMinBed > effectiveMaxBed) {
    if (argMinBed !== undefined && storedMaxBed !== undefined && argMinBed > storedMaxBed) {
      conflicts.push({
        field: 'minBedrooms',
        storedValue: storedMaxBed,
        requestedValue: argMinBed,
        reason: `Requested minBedrooms (${argMinBed}) exceeds stored maxBedrooms (${storedMaxBed}).`,
      });
    } else if (argMaxBed !== undefined && storedMinBed !== undefined && argMaxBed < storedMinBed) {
      conflicts.push({
        field: 'maxBedrooms',
        storedValue: storedMinBed,
        requestedValue: argMaxBed,
        reason: `Requested maxBedrooms (${argMaxBed}) is below stored minBedrooms (${storedMinBed}).`,
      });
    } else {
      conflicts.push({
        field: 'minBedrooms',
        storedValue: storedMinBed ?? storedMaxBed,
        requestedValue: argMinBed ?? argMaxBed,
        reason: 'Bedroom range conflicts with stored bedroom preferences.',
      });
    }
  }

  // 6. minBathrooms
  const storedMinBath = setFieldValue(fields.minBathrooms);
  const argMinBath = searchArgs.minBathrooms;
  if (storedMinBath !== undefined && argMinBath !== undefined && argMinBath < storedMinBath) {
    conflicts.push({
      field: 'minBathrooms',
      storedValue: storedMinBath,
      requestedValue: argMinBath,
      reason: `Requested minBathrooms (${argMinBath}) relaxes stored minimum (${storedMinBath}); update the preference before searching.`,
    });
  }
  const effectiveMinBath =
    storedMinBath !== undefined && argMinBath !== undefined
      ? Math.max(storedMinBath, argMinBath)
      : (storedMinBath ?? argMinBath);

  // Amenities are conjunctive constraints; combine both lists without duplicates.
  const storedAmenities = setFieldValue(fields.amenities);
  const effectiveAmenities = deduplicateAmenities([...(storedAmenities ?? []), ...(searchArgs.amenities ?? [])]);

  // 7. budget + Milestone 3 qualified currency reconciliation
  const prefBudget = setFieldValue(fields.budget);
  const qualifiedCurrency =
    qualifiedCriteria.budgetMin !== undefined || qualifiedCriteria.budgetMax !== undefined
      ? normalizeIso4217Currency(qualifiedCriteria.currency) ?? undefined
      : undefined;

  const argHasBounds = searchArgs.minPrice !== undefined || searchArgs.maxPrice !== undefined;
  const argHasMonetary = argHasBounds || searchArgs.currency !== undefined;
  const normalizedArgCurrency = searchArgs.currency !== undefined
    ? normalizeIso4217Currency(searchArgs.currency) ?? undefined
    : undefined;

  let effectiveMinPrice: number | undefined;
  let effectiveMaxPrice: number | undefined;
  let effectiveCurrency: string | undefined;

  if (prefBudget !== undefined) {
    let budgetCurrencyBlocked = false;
    if (qualifiedCurrency !== undefined && qualifiedCurrency !== prefBudget.currency) {
      budgetCurrencyBlocked = true;
      conflicts.push({
        field: 'currency',
        storedValue: prefBudget.currency,
        requestedValue: qualifiedCurrency,
        reason: `Stored conversation budget currency (${prefBudget.currency}) conflicts with qualified lead budget currency (${qualifiedCurrency}).`,
      });
    }

    if (searchArgs.currency !== undefined && normalizedArgCurrency !== prefBudget.currency) {
      budgetCurrencyBlocked = true;
      conflicts.push({
        field: 'budget',
        storedValue: prefBudget.currency,
        requestedValue: searchArgs.currency,
        reason: `Search currency (${searchArgs.currency}) conflicts with stored conversation budget currency (${prefBudget.currency}).`,
      });
    }

    if (argHasBounds && searchArgs.currency === undefined) {
      budgetCurrencyBlocked = true;
      conflicts.push({
        field: 'budget',
        storedValue: prefBudget.currency,
        requestedValue: { minPrice: searchArgs.minPrice, maxPrice: searchArgs.maxPrice },
        reason: 'Price bounds in search arguments must specify a matching currency rather than combining un-currencied bounds with stored budget currency.',
      });
    }

    if (!budgetCurrencyBlocked) {
      const prefMin = prefBudget.minPrice;
      const prefMax = prefBudget.maxPrice;
      const argMin = searchArgs.minPrice;
      const argMax = searchArgs.maxPrice;

      // Compatible request bounds are intersected with the saved hard budget.
      if (prefMin !== undefined && argMin !== undefined && argMin < prefMin) {
        conflicts.push({
          field: 'budget',
          storedValue: prefBudget,
          requestedValue: { minPrice: argMin, currency: normalizedArgCurrency },
          reason: `Requested minPrice (${argMin}) relaxes the stored budget minimum (${prefMin}); update the preference before searching.`,
        });
      }
      if (prefMax !== undefined && argMax !== undefined && argMax > prefMax) {
        conflicts.push({
          field: 'budget',
          storedValue: prefBudget,
          requestedValue: { maxPrice: argMax, currency: normalizedArgCurrency },
          reason: `Requested maxPrice (${argMax}) relaxes the stored budget maximum (${prefMax}); update the preference before searching.`,
        });
      }
      effectiveMinPrice =
        prefMin !== undefined && argMin !== undefined ? Math.max(prefMin, argMin) : (prefMin ?? argMin);
      effectiveMaxPrice =
        prefMax !== undefined && argMax !== undefined ? Math.min(prefMax, argMax) : (prefMax ?? argMax);

      if (effectiveMinPrice !== undefined && effectiveMaxPrice !== undefined && effectiveMinPrice > effectiveMaxPrice) {
        conflicts.push({
          field: 'budget',
          storedValue: prefBudget,
          requestedValue: { minPrice: argMin, maxPrice: argMax, currency: normalizedArgCurrency },
          reason: 'Requested price range is incompatible with stored conversation budget.',
        });
      }

      effectiveCurrency = prefBudget.currency;
    }
  } else {
    // Milestone 3 preserved behavior: no conversation budget preference exists.
    if (argHasMonetary && qualifiedCurrency && searchArgs.currency && normalizedArgCurrency !== qualifiedCurrency) {
      if (conflicts.length === 0) {
        return {
          ok: false,
          code: 'VALIDATION_ERROR',
          error: 'This search currency conflicts with the qualified budget. Please update the budget currency first.',
          conflicts: [
            {
              field: 'currency',
              storedValue: qualifiedCurrency,
              requestedValue: searchArgs.currency,
              reason: 'This search currency conflicts with the qualified budget. Please update the budget currency first.',
            },
          ],
        };
      }
      conflicts.push({
        field: 'currency',
        storedValue: qualifiedCurrency,
        requestedValue: searchArgs.currency,
        reason: 'This search currency conflicts with the qualified budget. Please update the budget currency first.',
      });
    }
    effectiveMinPrice = searchArgs.minPrice;
    effectiveMaxPrice = searchArgs.maxPrice;
    effectiveCurrency = argHasMonetary ? qualifiedCurrency ?? normalizedArgCurrency ?? searchArgs.currency : searchArgs.currency;
  }

  if (conflicts.length > 0) {
    const conflictSummary = conflicts.map((c) => `${c.field}: ${c.reason}`).join(' ');
    return {
      ok: false,
      code: 'PREFERENCE_CONFLICT',
      error: `Search filters conflict with stored conversation preferences. Call update_conversation_preferences first if the visitor changed their requirements, or ask the visitor to clarify. ${conflictSummary}`,
      conflicts,
    };
  }

  return {
    ok: true,
    filters: {
      listingType: effectiveListingType,
      propertyType: effectivePropertyType,
      city: effectiveCity,
      community: effectiveCommunity,
      minPrice: effectiveMinPrice,
      maxPrice: effectiveMaxPrice,
      currency: effectiveCurrency,
      minBedrooms: effectiveMinBed,
      maxBedrooms: effectiveMaxBed,
      minBathrooms: effectiveMinBath,
      amenities: effectiveAmenities.length ? effectiveAmenities : undefined,
      searchQuery: searchArgs.searchQuery,
      page: searchArgs.page ?? 1,
      limit: searchArgs.limit ?? 5,
    },
  };
}
