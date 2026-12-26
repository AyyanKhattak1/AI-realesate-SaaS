/**
 * UqabAI Real Estate AI Assistant - API Validation Schemas
 * 
 * Implements strict runtime validation with Zod for all API input payloads.
 * Enforces explicit UTC timezone offsets on booking timestamps.
 */

import { z } from 'zod';
import { normalizeIso4217Currency } from './iso4217-currency.ts';

// ============================================================================
// TIMESTAMP VALIDATION (STRICT ISO 8601 WITH EXPLICIT UTC OFFSET)
// ============================================================================

/**
 * Strict ISO 8601 regex requiring an explicit UTC offset:
 * Examples accepted:
 *   - "2026-11-05T10:00:00Z"
 *   - "2026-11-05T10:00:00.000Z"
 *   - "2026-11-05T10:00:00+03:00"
 *   - "2026-11-05T10:00:00-05:00"
 * Examples rejected:
 *   - "2026-11-05 10:00:00" (no T, no offset)
 *   - "2026-11-05T10:00:00" (naive, missing explicit offset)
 *   - "2026-11-05T10:00:00+25:00" (invalid offset hour)
 *   - "2026-11-05T24:00:00Z" (hour 24 is not a valid clock hour)
 */
export const ISO_8601_EXPLICIT_OFFSET_REGEX =
  /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):\d{2}:\d{2}(\.\d{1,6})?(Z|[+-](?:0\d|1\d|2[0-3]):[0-5]\d)$/;

/**
 * Validates that year, month, and day in a timestamp string represent a real
 * calendar date. JavaScript's Date.parse() silently overflows invalid dates
 * (e.g. Feb 30 → Mar 2), so we reconstruct the date with Date.UTC() and
 * compare the resulting year/month/day against the parsed input values.
 */
function isValidCalendarDate(val: string): boolean {
  // Extract numeric date/time components from the ISO string directly.
  const match = val.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/);
  if (!match) return false;

  const y = parseInt(match[1], 10);
  const m = parseInt(match[2], 10); // 1-based
  const d = parseInt(match[3], 10);
  const h = parseInt(match[4], 10);
  const min = parseInt(match[5], 10);
  const s = parseInt(match[6], 10);

  // Minute and second bounds (hour is already constrained by regex to 00-23)
  if (min > 59 || s > 59) return false;

  // Reconstruct using Date.UTC and compare back. If the engine overflowed
  // (e.g. Feb 30 → Mar 2), the reconstructed components won't match the input.
  const utc = new Date(Date.UTC(y, m - 1, d, h, min, s));
  return (
    utc.getUTCFullYear() === y &&
    utc.getUTCMonth() + 1 === m &&
    utc.getUTCDate() === d
  );
}

export const isoTimestampWithOffsetSchema = z
  .string()
  .trim()
  .regex(
    ISO_8601_EXPLICIT_OFFSET_REGEX,
    'Timestamp must be an ISO 8601 string with an explicit UTC offset (e.g. "Z", "+03:00", "-05:00"). Naive timestamps are strictly rejected.'
  )
  .refine(isValidCalendarDate, {
    message:
      'Timestamp must represent a valid calendar date and time (e.g. Feb 30, Apr 31, and non-leap Feb 29 are rejected).',
  });

// ============================================================================
// REUSABLE DOMAIN VALUE SCHEMAS
// ============================================================================

export const listingTypeSchema = z.enum(['sale', 'rent']);

export const propertyTypeSchema = z.enum([
  'apartment',
  'villa',
  'townhouse',
  'penthouse',
  'duplex',
  'land',
  'commercial',
  'office',
  'other',
]);

export const preferredContactChannelSchema = z.enum([
  'whatsapp',
  'phone',
  'email',
  'any',
]);

export const leadIntentSchema = z.enum([
  'buy',
  'rent',
  'sell',
  'valuation',
  'general',
]);

export const appointmentTypeSchema = z.enum([
  'in_person_viewing',
  'virtual_viewing',
  'agent_consultation',
  'valuation_visit',
]);

// Embed Token Identifier Validation (alphanumeric string with length limits)
export const embedTokenSchema = z
  .string()
  .trim()
  .min(8, 'Embed token must be at least 8 characters')
  .max(128, 'Embed token cannot exceed 128 characters');

// ============================================================================
// 1. CHAT REQUEST VALIDATION
// ============================================================================

export const chatMessageInputSchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string().trim().min(1, 'Message content cannot be empty').max(4000, 'Message exceeds maximum length'),
});

export const chatRequestContextSchema = z.object({
  landingPage: z.string().url().max(1000).optional(),
  referrer: z.string().max(1000).optional(),
  currentPropertyId: z.string().uuid('currentPropertyId must be a valid UUID').optional(),
});

export const chatRequestSchema = z.object({
  embedToken: embedTokenSchema,
  sessionId: z.string().trim().min(1, 'sessionId is required').max(128),
  message: z.string().trim().min(1, 'Message cannot be empty').max(4000, 'Message exceeds 4,000 characters limit'),
  history: z.array(chatMessageInputSchema).max(50, 'Conversation history cannot exceed 50 messages').optional(),
  context: chatRequestContextSchema.optional(),
});

// ============================================================================
// 2. PROPERTY SEARCH REQUEST VALIDATION
// ============================================================================

export const propertySearchFiltersSchema = z.object({
  listingType: listingTypeSchema.optional(),
  propertyType: z.union([propertyTypeSchema, z.array(propertyTypeSchema)]).optional(),
  city: z.string().trim().min(1).max(100).optional(),
  community: z.string().trim().min(1).max(100).optional(),
  minPrice: z.number().min(0, 'minPrice must be non-negative').optional(),
  maxPrice: z.number().min(0, 'maxPrice must be non-negative').optional(),
  currency: z.string().transform((value) => normalizeIso4217Currency(value)).pipe(z.string()).optional(),
  minBedrooms: z.number().int().min(0).max(20).optional(),
  maxBedrooms: z.number().int().min(0).max(20).optional(),
  minBathrooms: z.number().min(0).max(20).optional(),
  amenities: z.array(z.string().trim().min(1)).max(30).optional(),
  searchQuery: z.string().trim().max(200).optional(),
  page: z.number().int().min(1).default(1),
  limit: z.number().int().min(1).max(50).default(10),
}).refine(
  (data) => {
    if (data.minPrice !== undefined && data.maxPrice !== undefined) {
      return data.maxPrice >= data.minPrice;
    }
    return true;
  },
  {
    message: 'maxPrice cannot be less than minPrice',
    path: ['maxPrice'],
  }
).refine((data) => (data.minPrice === undefined && data.maxPrice === undefined) || data.currency !== undefined, {
  message: 'A valid currency is required when a price bound is supplied', path: ['currency'],
}).refine(
  (data) => {
    if (data.minBedrooms !== undefined && data.maxBedrooms !== undefined) {
      return data.maxBedrooms >= data.minBedrooms;
    }
    return true;
  },
  {
    message: 'maxBedrooms cannot be less than minBedrooms',
    path: ['maxBedrooms'],
  }
);

export const propertySearchRequestSchema = z.object({
  embedToken: embedTokenSchema,
  filters: propertySearchFiltersSchema,
});

// ============================================================================
// 3. LEAD CAPTURE REQUEST VALIDATION
// ============================================================================

export const leadCaptureRequestSchema = z.object({
  embedToken: embedTokenSchema,
  sessionId: z.string().trim().max(128).optional(),
  conversationId: z.string().uuid('conversationId must be a valid UUID').optional(),
  
  fullName: z.string().trim().max(200).optional(),
  email: z.string().trim().email('Invalid email address format').max(255).optional(),
  phone: z.string().trim().min(5, 'Phone number must be at least 5 digits').max(32, 'Phone number too long'),
  preferredContactChannel: preferredContactChannelSchema.optional(),
  
  intent: leadIntentSchema.optional(),
  budgetMin: z.number().min(0).optional(),
  budgetMax: z.number().min(0).optional(),
  currency: z.string().transform((value) => normalizeIso4217Currency(value)).pipe(z.string()).optional(),
  targetLocations: z.array(z.string().trim()).max(20).optional(),
  targetPropertyTypes: z.array(propertyTypeSchema).max(10).optional(),
  bedroomsPreference: z.number().int().min(0).max(20).optional(),
  timeline: z.string().trim().max(100).optional(),
  notes: z.string().trim().max(2000).optional(),
}).refine(
  (data) => {
    if (data.budgetMin !== undefined && data.budgetMax !== undefined) {
      return data.budgetMax >= data.budgetMin;
    }
    return true;
  },
  {
    message: 'budgetMax cannot be less than budgetMin',
    path: ['budgetMax'],
  }
).refine((data) => (data.budgetMin === undefined && data.budgetMax === undefined) || data.currency !== undefined, {
  message: 'A valid currency is required when a budget amount is supplied', path: ['currency'],
});

/**
 * Contact-only form submitted after the visitor explicitly checks consent.
 * Qualification fields are intentionally excluded and can be saved without
 * contact details through the separate internal lead qualification service.
 */
export const leadContactCaptureRequestSchema = z.object({
  embedToken: embedTokenSchema,
  purpose: z.enum(['general_enquiry', 'viewing_request']).optional(),
  propertySelector: z.string().uuid().optional(),
  fullName: z.string().trim().min(1).max(200).optional(),
  email: z.string().trim().email('Invalid email address format').max(255).optional(),
  phone: z.string().trim().min(5, 'Phone number must be at least 5 digits').max(32, 'Phone number too long'),
  preferredContactChannel: preferredContactChannelSchema.optional(),
  consentToContact: z.literal(true),
  noticeVersion: z.string().trim().min(1).max(64),
}).strict().refine((data) => data.purpose === 'viewing_request' || data.propertySelector === undefined, {
  message: 'A property selector is only valid for a viewing request', path: ['propertySelector'],
});

// ============================================================================
// 4. APPOINTMENT BOOKING & RESCHEDULING VALIDATION
// ============================================================================

export const bookAppointmentRequestSchema = z.object({
  embedToken: embedTokenSchema,
  leadId: z.string().uuid('leadId must be a valid UUID'),
  propertyId: z.string().uuid('propertyId must be a valid UUID').optional(),
  conversationId: z.string().uuid('conversationId must be a valid UUID').optional(),
  appointmentType: appointmentTypeSchema.default('in_person_viewing'),
  
  startTime: isoTimestampWithOffsetSchema,
  endTime: isoTimestampWithOffsetSchema,
  
  meetingLocation: z.string().trim().max(500).optional(),
  notes: z.string().trim().max(2000).optional(),
}).refine(
  (data) => {
    const start = new Date(data.startTime).getTime();
    const end = new Date(data.endTime).getTime();
    return end > start;
  },
  {
    message: 'endTime must be strictly after startTime',
    path: ['endTime'],
  }
);

export const rescheduleAppointmentRequestSchema = z.object({
  embedToken: embedTokenSchema,
  appointmentId: z.string().uuid('appointmentId must be a valid UUID'),
  
  newStartTime: isoTimestampWithOffsetSchema,
  newEndTime: isoTimestampWithOffsetSchema,
  
  notes: z.string().trim().max(2000).optional(),
}).refine(
  (data) => {
    const start = new Date(data.newStartTime).getTime();
    const end = new Date(data.newEndTime).getTime();
    return end > start;
  },
  {
    message: 'newEndTime must be strictly after newStartTime',
    path: ['newEndTime'],
  }
);
