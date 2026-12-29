/**
 * UqabAI Real Estate AI Assistant - AI Tool Registry
 *
 * Defines the set of approved tools the AI engine may invoke.
 * Each tool has:
 *   1. A schema (Zod) for strict input validation before execution.
 *   2. A typed result contract for output validation.
 *   3. A definition block (name, description, JSON-schema parameters)
 *      that is forwarded to the AI provider so the model knows what
 *      tools are available and how to call them.
 *
 * INVARIANTS:
 * - Unknown tool names are always rejected.
 * - Inputs are always validated before the tool executor is called.
 * - Tool results carry source/provenance so the engine can distinguish
 *   verified information from unverified or missing data.
 * - Tools call existing service interfaces only — they never touch a DB directly.
 * - Unavailable services return a controlled ToolUnavailableResult rather than
 *   pretending success.
 */

import { z } from 'zod';
import { ISO_4217_LIST_ONE_CODES, normalizeIso4217Currency } from '../../lib/validation/iso4217-currency.ts';
import {
  appointmentTypeSchema,
  isoTimestampWithOffsetSchema,
  leadIntentSchema,
  listingTypeSchema,
  propertyTypeSchema,
} from '../../lib/validation/api.ts';
import {
  CONVERSATION_PREFERENCE_FIELDS,
  type ConversationPreferenceConflict,
} from '../../types/preferences.ts';
import type { AIToolDefinition } from '../../types/providers';
import { responsePlanSchema } from '../../lib/validation/chat-response.ts';
import type { ResponsePlan } from '../../types/chat-response.ts';
import {
  updateConversationPreferencesInputSchema,
  type UpdateConversationPreferencesInput,
} from './conversation-preferences.ts';
export {
  updateConversationPreferencesInputSchema,
  type UpdateConversationPreferencesInput,
};
export type { ResponsePlan };

// ============================================================================
// TOOL RESULT TYPES
// ============================================================================

/** Provenance tag on every property result */
export type PropertyResultSource =
  | 'agency_catalog'
  | 'property_comparison'
  | 'appointment_availability'
  | 'not_found'
  | 'service_unavailable'
  | 'conversation_qualification'
  | 'conversation_preferences';

export interface ToolSuccessResult<T = unknown> {
  success: true;
  data: T;
  /** Source of the data — allows engine to distinguish verified vs unavailable */
  source: PropertyResultSource | 'service';
}

export interface ToolErrorResult {
  success: false;
  /** User-facing error description (no internal stack traces or DB details) */
  error: string;
  /** Structured error code for programmatic handling */
  code:
    | 'INVALID_ARGUMENTS'
    | 'NOT_FOUND'
    | 'SERVICE_UNAVAILABLE'
    | 'BOOKING_FAILED'
    | 'LEAD_CAPTURE_FAILED'
    | 'VALIDATION_ERROR'
    | 'PREFERENCE_CONFLICT'
    | 'DUPLICATE_CALL';
  details?: {
    conflicts?: ConversationPreferenceConflict[];
    [key: string]: unknown;
  };
}

export interface ToolUnavailableResult {
  success: false;
  error: string;
  code: 'SERVICE_UNAVAILABLE';
}

export type ToolResult<T = unknown> = ToolSuccessResult<T> | ToolErrorResult;

// ============================================================================
// TOOL INPUT SCHEMAS (Zod)
// ============================================================================

export const searchPropertiesInputSchema = z.object({
  listingType: listingTypeSchema.optional(),
  propertyType: z.union([propertyTypeSchema, z.array(propertyTypeSchema)]).optional(),
  city: z.string().trim().min(1).max(100).optional(),
  community: z.string().trim().min(1).max(100).optional(),
  minPrice: z.number().min(0).optional(),
  maxPrice: z.number().min(0).optional(),
  currency: z.string().transform((value) => normalizeIso4217Currency(value)).pipe(z.string()).optional(),
  minBedrooms: z.number().int().min(0).max(20).optional(),
  maxBedrooms: z.number().int().min(0).max(20).optional(),
  minBathrooms: z.number().finite().min(0).max(20).optional(),
  amenities: z.array(z.string().trim().min(1)).max(20).optional(),
  searchQuery: z.string().trim().max(200).optional(),
  page: z.number().int().min(1).default(1),
  limit: z.number().int().min(1).max(20).default(5),
}).strict().refine((data) => data.minPrice === undefined || data.maxPrice === undefined || data.minPrice <= data.maxPrice, {
  message: 'minPrice must not exceed maxPrice', path: ['maxPrice'],
}).refine((data) => (data.minPrice === undefined && data.maxPrice === undefined) || data.currency !== undefined, {
  message: 'A valid currency is required when a price bound is supplied', path: ['currency'],
}).refine((data) => data.minBedrooms === undefined || data.maxBedrooms === undefined || data.minBedrooms <= data.maxBedrooms, {
  message: 'minBedrooms must not exceed maxBedrooms', path: ['maxBedrooms'],
});
export type SearchPropertiesInput = z.infer<typeof searchPropertiesInputSchema>;

export const getPropertyDetailsInputSchema = z.object({
  propertyId: z.string().uuid('propertyId must be a valid UUID'),
});
export type GetPropertyDetailsInput = z.infer<typeof getPropertyDetailsInputSchema>;

export const comparePropertiesInputSchema = z.object({
  propertyIds: z.array(z.string().uuid()).min(2).max(4),
}).refine((input) => new Set(input.propertyIds).size === input.propertyIds.length, {
  message: 'Property IDs must be distinct',
});
export type ComparePropertiesInput = z.infer<typeof comparePropertiesInputSchema>;

export const qualifyLeadInputSchema = z.object({
  intent: leadIntentSchema.optional(),
  budgetMin: z.number().min(0).optional(),
  budgetMax: z.number().min(0).optional(),
  currency: z.string().transform((value) => normalizeIso4217Currency(value)).pipe(z.string()).optional(),
  targetLocations: z.array(z.string().trim()).max(10).optional(),
  targetPropertyTypes: z.array(propertyTypeSchema).max(5).optional(),
  bedroomsPreference: z.number().int().min(0).max(20).optional(),
  timeline: z.string().trim().max(100).optional(),
  notes: z.string().trim().max(500).optional(),
}).refine((data) => Object.values(data).some((value) => value !== undefined), {
  message: 'At least one qualification field is required',
}).refine((data) => data.budgetMin === undefined || data.budgetMax === undefined || data.budgetMin <= data.budgetMax, {
  message: 'budgetMin must not exceed budgetMax',
  path: ['budgetMax'],
}).refine((data) => (data.budgetMin === undefined && data.budgetMax === undefined) || data.currency !== undefined, {
  message: 'A valid currency is required when a budget amount is supplied', path: ['currency'],
});
export type QualifyLeadInput = z.infer<typeof qualifyLeadInputSchema>;

export const findViewingSlotsInputSchema = z.object({
  propertyId: z.string().uuid().optional(),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
}).refine((data) => {
  const validDate = (value: string): number | null => {
    const [year, month, day] = value.split('-').map(Number);
    const stamp = Date.UTC(year, month - 1, day);
    const parsed = new Date(stamp);
    return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day
      ? stamp
      : null;
  };
  const start = validDate(data.startDate);
  const end = validDate(data.endDate);
  return start !== null && end !== null && end >= start && end - start <= 31 * 86400000;
}, { message: 'Date range must be valid and no longer than 31 days' });
export type FindViewingSlotsInput = z.infer<typeof findViewingSlotsInputSchema>;

export const bookViewingInputSchema = z.object({
  slotId: z.string().uuid('slotId must come from verified availability results'),
  appointmentType: appointmentTypeSchema.default('in_person_viewing'),
  meetingLocation: z.string().trim().max(500).optional(),
  notes: z.string().trim().max(500).optional(),
});
export type BookViewingInput = z.infer<typeof bookViewingInputSchema>;

export const rescheduleViewingInputSchema = z.object({
  appointmentId: z.string().uuid('appointmentId must be a valid UUID'),
  newStartTime: isoTimestampWithOffsetSchema,
  newEndTime: isoTimestampWithOffsetSchema,
  notes: z.string().trim().max(500).optional(),
}).refine(
  (data) => new Date(data.newEndTime).getTime() > new Date(data.newStartTime).getTime(),
  { message: 'newEndTime must be strictly after newStartTime', path: ['newEndTime'] }
);
export type RescheduleViewingInput = z.infer<typeof rescheduleViewingInputSchema>;

export const cancelViewingInputSchema = z.object({
  appointmentId: z.string().uuid('appointmentId must be a valid UUID'),
  reason: z.string().trim().max(500).optional(),
});
export type CancelViewingInput = z.infer<typeof cancelViewingInputSchema>;

export const getInventoryFacetsInputSchema = z.object({}).strict();
export type GetInventoryFacetsInput = z.infer<typeof getInventoryFacetsInputSchema>;

// ============================================================================
// TOOL NAMES (typed literals)
// ============================================================================

export const TOOL_NAMES = {
  SEARCH_PROPERTIES: 'search_properties',
  GET_INVENTORY_FACETS: 'get_inventory_facets',
  GET_PROPERTY_DETAILS: 'get_property_details',
  COMPARE_PROPERTIES: 'compare_properties',
  UPDATE_CONVERSATION_PREFERENCES: 'update_conversation_preferences',
  QUALIFY_LEAD: 'qualify_lead',
  FIND_VIEWING_SLOTS: 'find_viewing_slots',
  BOOK_VIEWING: 'book_viewing',
  RESCHEDULE_VIEWING: 'reschedule_viewing',
  CANCEL_VIEWING: 'cancel_viewing',
  FINALIZE_RESPONSE: 'finalize_response',
} as const;

export type ToolName = (typeof TOOL_NAMES)[keyof typeof TOOL_NAMES];

const RESPONSE_PLAN_SPEECH_ACTS = new Set([
  'greet', 'acknowledge', 'clarify', 'explain_unverified', 'offer_next_step', 'present_results',
]);
const RESPONSE_PLAN_CONVERSATIONAL_FIELDS = ['clarification', 'acknowledgement', 'unavailableSubject', 'nextStep'] as const;

/** Removes only contradictory conversational fields from a valid finalize_response discriminator. */
export function normalizeFinalizeResponseInput(rawArgs: Record<string, unknown>): Record<string, unknown> {
  const speechAct = rawArgs.speechAct;
  if (typeof speechAct !== 'string' || !RESPONSE_PLAN_SPEECH_ACTS.has(speechAct)) return rawArgs;

  const permittedFieldBySpeechAct: Partial<Record<string, typeof RESPONSE_PLAN_CONVERSATIONAL_FIELDS[number]>> = {
    acknowledge: 'acknowledgement',
    clarify: 'clarification',
    explain_unverified: 'unavailableSubject',
    offer_next_step: 'nextStep',
  };
  const permittedField = permittedFieldBySpeechAct[speechAct];
  const normalized: Record<string, unknown> = { ...rawArgs };
  for (const field of RESPONSE_PLAN_CONVERSATIONAL_FIELDS) {
    if (field !== permittedField) delete normalized[field];
  }
  if (speechAct !== 'present_results') {
    const viewingOffer = speechAct === 'offer_next_step' && rawArgs.nextStep === 'request_viewing';
    for (const field of ['comparisonPropertyIds', 'inventoryFacets', 'viewingSlotIds', 'bookingStatus', 'agencyInformation']) {
      delete normalized[field];
    }
    if (!viewingOffer) delete normalized.propertyIds;
  }
  return normalized;
}

/**
 * Mutation tools that modify state or execute external business side effects.
 * Operations on these tools must be protected with uncertain-outcome and retry guards.
 */
export const MUTATION_TOOLS = new Set<string>([
  TOOL_NAMES.BOOK_VIEWING,
  TOOL_NAMES.RESCHEDULE_VIEWING,
  TOOL_NAMES.CANCEL_VIEWING,
  TOOL_NAMES.QUALIFY_LEAD,
]);

// ============================================================================
// TOOL DEFINITIONS (sent to the AI provider as available tools)
// ============================================================================

const TOOL_DEFINITIONS: AIToolDefinition[] = [
  {
    name: TOOL_NAMES.SEARCH_PROPERTIES,
    description:
      'Searches the agency\'s property catalog using structured filters. ' +
      'Call when the visitor requests property results or the available preferences support a meaningful search. If the visitor has only supplied a property type during progressive qualification, normally ask one useful missing criterion first, unless they explicitly request results or the available context is sufficient. Do not apply a universal required-filter threshold. ' +
      'Property listings and factual property details must come from trusted inventory tools; never invent them.',
    parameters: {
      type: 'object',
      description: 'Filters to narrow the property search',
      properties: {
        listingType: { type: 'string', enum: ['sale', 'rent'], description: 'Whether to search for sale or rental properties' },
        propertyType: {
          anyOf: [
            { type: 'string', enum: ['apartment', 'villa', 'townhouse', 'penthouse', 'duplex', 'land', 'commercial', 'office', 'other'] },
            { type: 'array', items: { type: 'string', enum: ['apartment', 'villa', 'townhouse', 'penthouse', 'duplex', 'land', 'commercial', 'office', 'other'] } },
          ],
          description: 'One or more property types to filter by',
        },
        city: { type: 'string', description: 'City to search in' },
        community: { type: 'string', description: 'Community or neighbourhood' },
        minPrice: { type: 'number', description: 'Minimum price (inclusive); requires currency' },
        maxPrice: { type: 'number', description: 'Maximum price (inclusive); requires currency' },
        currency: { type: 'string', enum: [...ISO_4217_LIST_ONE_CODES], description: 'ISO 4217 currency for monetary bounds; required with minPrice or maxPrice' },
        minBedrooms: { type: 'number', description: 'Minimum bedroom count' },
        maxBedrooms: { type: 'number', description: 'Maximum bedroom count' },
        minBathrooms: { type: 'number', description: 'Minimum bathroom count' },
        amenities: { type: 'array', items: { type: 'string' }, description: 'Required amenities' },
        searchQuery: { type: 'string', description: 'Free-text keyword search' },
        page: { type: 'number', description: 'Page number (1-based)' },
        limit: { type: 'number', description: 'Results per page (max 20)' },
      },
      required: [],
    },
  },
  {
    name: TOOL_NAMES.GET_INVENTORY_FACETS,
    description: 'For an actual property-search request, discovers cities, neighbourhoods, and property types with eligible inventory when that information is needed to guide or filter the search. Do not call for ordinary conversation or broad buying/renting intent alone. Counts are a snapshot, not individual listing evidence.',
    parameters: { type: 'object', description: 'No arguments. Uses the already-resolved agency catalog.', properties: {}, required: [] },
  },
  {
    name: TOOL_NAMES.GET_PROPERTY_DETAILS,
    description:
      'Retrieves full details for a specific property by its ID. ' +
      'Use this when a user asks for more information about a property the search returned.',
    parameters: {
      type: 'object',
      description: 'Property identifier',
      properties: {
        propertyId: { type: 'string', description: 'UUID of the property' },
      },
      required: ['propertyId'],
    },
  },
  {
    name: TOOL_NAMES.COMPARE_PROPERTIES,
    description: 'Compares properties already retrieved in this conversation. Use the exact structured differences returned; missing or incompatible values are unavailable.',
    parameters: {
      type: 'object',
      properties: { propertyIds: { type: 'array', minItems: '2', maxItems: '4', items: { type: 'string', format: 'uuid' } } },
      required: ['propertyIds'],
    },
  },
  {
    name: TOOL_NAMES.UPDATE_CONVERSATION_PREFERENCES,
    description:
      'Atomically sets or clears typed visitor search preferences in the conversation state. ' +
      'Call only when a visitor supplies, changes, replaces, or clears an actual search constraint; broad buying/renting intent alone is not a preference update. When a preference changes as part of a search, call before search_properties. ' +
      'Requires an exact verbatim substring quote (max 300 characters) from the current visitor message.',
    parameters: {
      type: 'object',
      description: 'Field-level preference updates backed by a verbatim quote from the current visitor message',
      properties: {
        set: {
          type: 'object',
          description: 'Preference fields to set or replace (amenities and unsupported size, furnishing, sub-community, or max-bathroom filters are not saved preferences)',
          properties: {
            listingType: { type: 'string', enum: ['sale', 'rent'], description: 'Persist listingType only when the visitor explicitly asks to search, find, or show listings with a sale or rental constraint. For example, “Show me apartments for rent” or “Find properties for sale” establishes a search constraint. Broad conversational statements such as “I want to rent an apartment” or “I\'m looking to buy” express intent only and must not independently trigger preference persistence.' },
            propertyTypes: {
              type: 'array',
              items: {
                type: 'string',
                enum: ['apartment', 'villa', 'townhouse', 'penthouse', 'duplex', 'land', 'commercial', 'office', 'other'],
              },
              description: 'Preferred property types',
            },
            city: { type: 'string', description: 'Preferred city' },
            community: { type: 'string', description: 'Preferred community or neighbourhood' },
            budget: {
              type: 'object',
              description: 'Budget bounds and ISO 4217 currency; setting budget replaces the budget preference atomically',
              properties: {
                minPrice: { type: 'number', description: 'Minimum budget price (non-negative)' },
                maxPrice: { type: 'number', description: 'Maximum budget price (non-negative)' },
                currency: {
                  type: 'string',
                  enum: [...ISO_4217_LIST_ONE_CODES],
                  description: 'ISO 4217 currency code for the budget',
                },
              },
              required: ['currency'],
            },
            minBedrooms: { type: 'number', description: 'Minimum bedroom count (integer 0-20)' },
            maxBedrooms: { type: 'number', description: 'Maximum bedroom count (integer 0-20)' },
            minBathrooms: { type: 'number', description: 'Minimum bathroom count (0-20)' },
            amenities: { type: 'array', items: { type: 'string' }, description: 'Required amenities' },
          },
        },
        clear: {
          type: 'array',
          items: {
            type: 'string',
            enum: [...CONVERSATION_PREFERENCE_FIELDS],
          },
          description: 'Preference fields to explicitly clear',
        },
        evidenceQuote: {
          type: 'string',
          description: 'Exact verbatim trimmed substring (1-300 characters) from the current visitor message supporting this update',
        },
      },
      required: ['evidenceQuote'],
    },
  },
  {
    name: TOOL_NAMES.QUALIFY_LEAD,
    description:
      'Records or updates meaningful lead qualification details, such as budget, target areas, and timeline. Do not call for buying/renting intent alone; use only when the visitor supplied additional qualification information or explicitly asked to begin qualification. ' +
      'Use update_conversation_preferences separately to maintain confirmed search constraints.',
    parameters: {
      type: 'object',
      description: 'Lead qualification data collected from the conversation',
      properties: {
        intent: { type: 'string', enum: ['buy', 'rent', 'sell', 'valuation', 'general'], description: 'Prospect\'s primary intent' },
        budgetMin: { type: 'number', description: 'Minimum budget; requires currency' },
        budgetMax: { type: 'number', description: 'Maximum budget; requires currency' },
        currency: { type: 'string', enum: [...ISO_4217_LIST_ONE_CODES], description: 'ISO 4217 currency required with budgetMin or budgetMax' },
        targetLocations: { type: 'array', items: { type: 'string' }, description: 'Preferred areas or cities' },
        targetPropertyTypes: { type: 'array', items: { type: 'string' }, description: 'Desired property types' },
        bedroomsPreference: { type: 'number', description: 'Preferred bedroom count' },
        timeline: { type: 'string', description: 'When the prospect is looking to move' },
        notes: { type: 'string', description: 'Any additional qualification notes' },
      },
      required: [],
    },
  },
  {
    name: TOOL_NAMES.FINALIZE_RESPONSE,
    description:
      'Finalize the visitor response using exactly one approved speechAct and only fields permitted for that speechAct. ' +
      'Never combine acknowledgement and nextStep: use offer_next_step with nextStep to acknowledge and suggest an action, omitting acknowledgement. ' +
      'Use clarify with clarification, explain_unverified with unavailableSubject, and present_results only with valid evidence references returned by tools. ' +
      'Do not include empty, null, or irrelevant optional fields. Never put factual values, prose, or property data in this plan. Call this once after all requested service tools return.',
    parameters: {
      type: 'object',
      description: 'Versioned response intent and server-resolved evidence references only.',
      properties: {
        version: { type: 'string', enum: ['response_plan@1'] },
        speechAct: { type: 'string', description: 'Choose exactly one. Only include fields permitted for that act.', enum: ['greet', 'acknowledge', 'clarify', 'explain_unverified', 'offer_next_step', 'present_results'] },
        clarification: { type: 'string', description: 'Required only for clarify; omit for every other speechAct.', enum: ['listing_intent', 'city', 'budget_currency', 'property_choice', 'viewing_time', 'contact_consent', 'general'] },
        acknowledgement: { type: 'string', description: 'Required only for acknowledge; use buying or renting to recognize that stated property intent, requirements for shared preferences, thanks for gratitude, or request for a generic request. Omit for every other speechAct.', enum: ['requirements', 'thanks', 'request', 'buying', 'renting'] },
        unavailableSubject: { type: 'string', description: 'Required only for explain_unverified; omit for every other speechAct.', enum: ['property_details', 'inventory', 'comparison', 'availability', 'booking', 'agency_information'] },
        nextStep: { type: 'string', description: 'Required only for offer_next_step; omit for every other speechAct.', enum: ['search_properties', 'try_different_filters', 'choose_property', 'request_viewing_times', 'request_viewing', 'contact_agency', 'clarify_requirements'] },
        propertyIds: { type: 'array', description: 'For present_results, use only verified evidence IDs. For request_viewing, exactly one property ID is required.', maxItems: 20, items: { type: 'string', format: 'uuid' } },
        comparisonPropertyIds: { type: 'array', minItems: 2, maxItems: 4, items: { type: 'string', format: 'uuid' } },
        inventoryFacets: { type: 'boolean' },
        viewingSlotIds: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string', format: 'uuid' } },
        bookingStatus: { type: 'boolean' },
        agencyInformation: { type: 'boolean' },
      },
      required: ['version', 'speechAct'],
    },
  },
  {
    name: TOOL_NAMES.FIND_VIEWING_SLOTS,
    description:
      'Returns only appointment times verified conflict-free by the agency appointment service. ' +
      'Never infer availability from operating hours or recurring schedules.',
    parameters: {
      type: 'object',
      description: 'Date range and optional verified property to check',
      properties: {
        propertyId: { type: 'string', description: 'UUID of the selected catalog property' },
        startDate: { type: 'string', description: 'First requested date, YYYY-MM-DD' },
        endDate: { type: 'string', description: 'Last requested date, YYYY-MM-DD' },
      },
      required: ['startDate', 'endDate'],
    },
  },
  {
    name: TOOL_NAMES.BOOK_VIEWING,
    description:
      'Books a property viewing appointment for a qualified lead. ' +
      'Only call after the visitor explicitly selects a slot returned by find_viewing_slots. ' +
      'Do NOT confirm the booking to the user until this tool returns success.',
    parameters: {
      type: 'object',
      description: 'Visitor-selected verified slot',
      properties: {
        slotId: { type: 'string', description: 'Slot UUID returned by find_viewing_slots' },
        appointmentType: { type: 'string', enum: ['in_person_viewing', 'virtual_viewing', 'agent_consultation', 'valuation_visit'] },
        meetingLocation: { type: 'string', description: 'Physical address or meeting link' },
        notes: { type: 'string', description: 'Any additional notes' },
      },
      required: ['slotId'],
    },
  },
  {
    name: TOOL_NAMES.RESCHEDULE_VIEWING,
    description:
      'Reschedules an existing viewing appointment to a new time slot. ' +
      'Requires the existing appointment ID and the new start/end times. ' +
      'Do NOT confirm the reschedule to the user until this tool returns success.',
    parameters: {
      type: 'object',
      description: 'Reschedule request',
      properties: {
        appointmentId: { type: 'string', description: 'UUID of the appointment to reschedule' },
        newStartTime: { type: 'string', description: 'New ISO 8601 datetime with explicit UTC offset' },
        newEndTime: { type: 'string', description: 'New ISO 8601 datetime with explicit UTC offset' },
        notes: { type: 'string', description: 'Reason for rescheduling' },
      },
      required: ['appointmentId', 'newStartTime', 'newEndTime'],
    },
  },
  {
    name: TOOL_NAMES.CANCEL_VIEWING,
    description:
      'Cancels an existing viewing appointment. ' +
      'Requires the appointment ID. ' +
      'Do NOT confirm the cancellation to the user until this tool returns success.',
    parameters: {
      type: 'object',
      description: 'Cancellation request',
      properties: {
        appointmentId: { type: 'string', description: 'UUID of the appointment to cancel' },
        reason: { type: 'string', description: 'Optional reason for cancellation' },
      },
      required: ['appointmentId'],
    },
  },
];

// ============================================================================
// TOOL REGISTRY
// ============================================================================

/**
 * The typed tool registry.
 * Use `getToolDefinitions()` to retrieve definitions for the AI provider.
 * Use `validateToolInput()` to validate a model-provided argument object.
 * Use `isKnownTool()` to reject unknown tool names before execution.
 */
export class ToolRegistry {
  private readonly definitionsMap: Map<ToolName, AIToolDefinition>;

  constructor() {
    this.definitionsMap = new Map(
      TOOL_DEFINITIONS.map((def) => [def.name as ToolName, def])
    );
  }

  /** Returns all tool definitions to be sent to the AI provider. */
  getToolDefinitions(): AIToolDefinition[] {
    return [...this.definitionsMap.values()];
  }

  /** Returns true if the given name is a registered tool name. */
  isKnownTool(name: string): name is ToolName {
    return this.definitionsMap.has(name as ToolName);
  }

  /**
   * Validates the raw argument object for a given tool name using the
   * corresponding Zod schema. Returns a typed parse result.
   *
   * @throws Never — errors are returned in the result.
   */
  validateToolInput(
    toolName: string,
    rawArgs: Record<string, unknown>
  ): { success: true; data: unknown } | { success: false; error: string } {
    if (!this.isKnownTool(toolName)) {
      return {
        success: false,
        error: `Unknown tool: '${toolName}'. Only approved tools may be called.`,
      };
    }

    const schema = TOOL_INPUT_SCHEMAS[toolName];
    if (!schema) {
      return { success: false, error: `No input schema registered for tool '${toolName}'.` };
    }

    const result = schema.safeParse(rawArgs);
    if (!result.success) {
      const messages = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
      return { success: false, error: `Invalid arguments for '${toolName}': ${messages}` };
    }

    return { success: true, data: result.data };
  }
}

/** Map from tool name to its Zod schema — used internally by the registry */
const TOOL_INPUT_SCHEMAS: Record<ToolName, z.ZodTypeAny> = {
  [TOOL_NAMES.SEARCH_PROPERTIES]: searchPropertiesInputSchema,
  [TOOL_NAMES.GET_INVENTORY_FACETS]: getInventoryFacetsInputSchema,
  [TOOL_NAMES.GET_PROPERTY_DETAILS]: getPropertyDetailsInputSchema,
  [TOOL_NAMES.COMPARE_PROPERTIES]: comparePropertiesInputSchema,
  [TOOL_NAMES.UPDATE_CONVERSATION_PREFERENCES]: updateConversationPreferencesInputSchema,
  [TOOL_NAMES.QUALIFY_LEAD]: qualifyLeadInputSchema,
  [TOOL_NAMES.FIND_VIEWING_SLOTS]: findViewingSlotsInputSchema,
  [TOOL_NAMES.BOOK_VIEWING]: bookViewingInputSchema,
  [TOOL_NAMES.RESCHEDULE_VIEWING]: rescheduleViewingInputSchema,
  [TOOL_NAMES.CANCEL_VIEWING]: cancelViewingInputSchema,
  [TOOL_NAMES.FINALIZE_RESPONSE]: responsePlanSchema,
};

/** Singleton registry instance */
export const toolRegistry = new ToolRegistry();

