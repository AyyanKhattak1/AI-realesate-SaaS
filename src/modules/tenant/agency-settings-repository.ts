/** Tenant-scoped validation and loading for the agency settings singleton. */

import { z } from 'zod';
import type { AgencySettings } from '../../types/database.ts';
import type { ITenantDatabaseClient, TenantContext } from '../../types/tenant.ts';
import { isIso4217Currency } from '../../lib/validation/iso4217-currency.ts';
import { notificationEmailSchema } from '../../lib/validation/notification-email.ts';

const dayScheduleSchema = z.object({
  start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  end: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
}).strict().refine((schedule) => schedule.end > schedule.start);

const agencySettingsRowSchema = z.object({
  id: z.string().uuid(),
  is_singleton: z.literal(true),
  agency_name: z.string().trim().min(1).max(200),
  brand_color: z.string().max(100).nullable(),
  logo_url: z.string().url().nullable(),
  primary_contact_email: notificationEmailSchema.nullable(),
  primary_contact_phone: z.string().max(100).nullable(),
  timezone: z.string().trim().min(1).max(100),
  default_currency: z.string().trim().length(3).regex(/^[A-Z]{3}$/),
  assistant_name: z.string().trim().min(1).max(100),
  assistant_instructions: z.string().max(2000).nullable(),
  assistant_personality: z.string().max(500).nullable(),
  operating_hours: z.record(z.string(), z.union([dayScheduleSchema, z.null()])),
  qualification_criteria: z.record(z.string(), z.boolean()),
  fallback_contact_info: z.record(z.string(), z.unknown()).nullable(),
  created_at: z.string().datetime({ offset: true }),
  updated_at: z.string().datetime({ offset: true }),
}).strict();

export { ISO_4217_LIST_ONE_CODES } from '../../lib/validation/iso4217-currency.ts';
const validTimeZones = new Set(Intl.supportedValuesOf('timeZone'));

export class AgencySettingsConfigurationError extends Error {
  constructor() {
    super('Tenant agency settings are unavailable or invalid.');
    this.name = 'AgencySettingsConfigurationError';
  }
}

function hasValidCurrency(value: string): boolean {
  return isIso4217Currency(value);
}

function hasValidTimeZone(value: string): boolean {
  // Require a canonical IANA region name (or the canonical UTC identifier).
  if (value !== 'UTC' && !validTimeZones.has(value)) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: value }).format(0);
    return true;
  } catch {
    return false;
  }
}

/** Parse a runtime row without trusting TypeScript's compile-time types. */
export function parseAgencySettingsRow(value: unknown): AgencySettings {
  const parsed = agencySettingsRowSchema.safeParse(value);
  if (!parsed.success || !hasValidCurrency(parsed.data.default_currency) || !hasValidTimeZone(parsed.data.timezone)) {
    throw new AgencySettingsConfigurationError();
  }
  return parsed.data;
}

function normalizedIdentity(value: string): string {
  return value.trim().normalize('NFC');
}

/** Reads exactly one settings row using the request-scoped tenant client. */
export class SupabaseTenantAgencySettingsRepository {
  private readonly client: ITenantDatabaseClient;

  constructor(client: ITenantDatabaseClient) {
    this.client = client;
  }

  async getSettings(context: TenantContext): Promise<AgencySettings> {
    if (!context?.agency?.id || this.client.agencyId !== context.agency.id) {
      throw new AgencySettingsConfigurationError();
    }

    let result: { data: unknown; error: unknown | null };
    try {
      result = await this.client.from('agency_settings')
        .select('*')
        .eq('is_singleton', true)
        .limit(2);
    } catch {
      throw new AgencySettingsConfigurationError();
    }
    if (result.error || !Array.isArray(result.data) || result.data.length !== 1) {
      throw new AgencySettingsConfigurationError();
    }

    const settings = parseAgencySettingsRow(result.data[0]);
    if (normalizedIdentity(settings.agency_name) !== normalizedIdentity(context.agency.name)) {
      throw new AgencySettingsConfigurationError();
    }
    return settings;
  }
}
