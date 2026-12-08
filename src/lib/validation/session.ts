/**
 * UqabAI Real Estate AI Assistant - Session & Chat API Validation Schemas
 *
 * Defines strict runtime validation for the HTTP API route layer:
 * - POST /api/session/init request body
 * - POST /api/chat request body
 * - Public agency settings allowlist for widget consumption
 *
 * SECURITY INVARIANTS:
 * 1. The client-supplied body is NEVER trusted for session identity, conversation
 *    history, or internal IDs. The HMAC-signed session token is the sole authority.
 * 2. The public settings schema exposes only the approved allowlist of fields.
 *    Private instructions, qualification criteria, internal IDs, credentials,
 *    and contact details are explicitly excluded.
 */

import { z } from 'zod';
import type { AgencySettings } from '../../types/database';
import { embedTokenSchema } from './api.ts';

// ============================================================================
// 1. SESSION INIT REQUEST SCHEMA
// ============================================================================

/**
 * Validates the POST /api/session/init request body.
 * Only the public embed token is accepted from the client.
 */
export const sessionInitRequestSchema = z.object({
  embedToken: embedTokenSchema,
});

export type SessionInitRequest = z.infer<typeof sessionInitRequestSchema>;

// ============================================================================
// 2. CHAT API BODY SCHEMA
// ============================================================================

/**
 * Validates the POST /api/chat request body at the HTTP route layer.
 *
 * Only embedToken, message, and an optional slot selection identifier are accepted. Session identity (sessionId,
 * conversationId) is extracted from the HMAC-signed session token header.
 * Conversation history is maintained server-side and is NEVER accepted
 * as authoritative from the client.
 */
export const chatApiBodySchema = z.object({
  embedToken: embedTokenSchema,
  message: z
    .string()
    .trim()
    .min(1, 'Message cannot be empty')
    .max(4000, 'Message exceeds maximum length'),
  selectedViewingSlotId: z.string().uuid().optional(),
});

export type ChatApiBody = z.infer<typeof chatApiBodySchema>;

// ============================================================================
// 3. PUBLIC AGENCY SETTINGS SCHEMA (STRICT ALLOWLIST)
// ============================================================================

/**
 * Defines the exact set of agency settings fields exposed to the public
 * embed widget. All other fields are stripped.
 *
 * Approved allowlist:
 *   - agency_name       (string)
 *   - assistant_name    (string)
 *   - default_currency  (string)
 *   - timezone          (string)
 *   - operating_hours   (object)
 *   - brand_color       (string | null, optional)
 *   - logo_url          (string | null, optional)
 *
 * Explicitly excluded:
 *   - id, is_singleton, created_at, updated_at
 *   - assistant_instructions, assistant_personality
 *   - qualification_criteria, fallback_contact_info
 *   - primary_contact_email, primary_contact_phone
 */
export const publicAgencySettingsSchema = z
  .object({
    agency_name: z.string().trim().min(1).max(200),
    assistant_name: z.string().trim().min(1).max(100),
    default_currency: z.string(),
    timezone: z.string(),
    operating_hours: z.record(
      z.string(),
      z.union([
        z.object({ start: z.string(), end: z.string() }),
        z.null(),
      ])
    ),
    brand_color: z.string().nullable().default(null),
    logo_url: z.string().nullable().default(null),
  })
  .strict();

export type PublicAgencySettings = z.infer<typeof publicAgencySettingsSchema>;

/**
 * Extracts only the approved public fields from a full AgencySettings object.
 * Uses the Zod schema to parse and strip, ensuring no private fields leak
 * even if the AgencySettings interface grows in the future.
 *
 * @throws ZodError if the required public fields are missing or malformed.
 */
export function extractPublicAgencySettings(
  settings: AgencySettings
): PublicAgencySettings {
  return publicAgencySettingsSchema.parse({
    agency_name: settings.agency_name,
    assistant_name: settings.assistant_name,
    default_currency: settings.default_currency,
    timezone: settings.timezone,
    operating_hours: settings.operating_hours,
    brand_color: settings.brand_color,
    logo_url: settings.logo_url,
  });
}

