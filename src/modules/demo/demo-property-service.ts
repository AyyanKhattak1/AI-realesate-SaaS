/** Fixed Demo Agency, read-only property catalog access via Supabase PostgREST. */

import { z } from 'zod';
import type { InventoryFacetsResult, PropertySearchRequest, PropertySearchResponse } from '../../types/api.ts';
import type { Property } from '../../types/database.ts';
import type { TenantContext } from '../../types/tenant.ts';
import type { IPropertyService } from '../../types/services.ts';
import type { DemoAgencyDatabaseConfig } from '../../lib/env.ts';
import { createSupabaseRestHeaders } from '../../lib/supabase-rest-headers.ts';
import { DEMO_AGENCY_ID } from './demo-agency-identity.ts';
import { isIso4217Currency } from '../../lib/validation/iso4217-currency.ts';

const propertyRowSchema = z.object({
  id: z.string().uuid(),
  source_id: z.string().uuid().nullable(),
  external_id: z.string().nullable(),
  title: z.string().min(1),
  slug: z.string().nullable(),
  description: z.string().nullable(),
  listing_type: z.enum(['sale', 'rent']),
  property_type: z.enum(['apartment', 'villa', 'townhouse', 'penthouse', 'duplex', 'land', 'commercial', 'office', 'other']),
  status: z.enum(['available', 'under_offer', 'reserved', 'sold', 'rented', 'off_market']),
  price: z.number().finite().nonnegative(),
  currency: z.string().refine(isIso4217Currency),
  rental_frequency: z.enum(['yearly', 'monthly', 'weekly', 'daily']).nullable(),
  bedrooms: z.number().int().nonnegative().nullable(),
  bathrooms: z.number().finite().nonnegative().nullable(),
  area_value: z.number().finite().nonnegative().nullable(),
  area_unit: z.enum(['sqft', 'sqm']),
  address: z.string().nullable(),
  city: z.string().min(1),
  community: z.string().nullable(),
  sub_community: z.string().nullable(),
  latitude: z.number().finite().nullable(),
  longitude: z.number().finite().nullable(),
  amenities: z.array(z.string()),
  features: z.record(z.string(), z.unknown()),
  listing_url: z.string().url(),
  featured: z.boolean(),
  last_synced_at: z.string().nullable(),
  last_verified_at: z.string().nullable(),
  is_demo_sample: z.boolean(),
  verification_status: z.enum(['unknown', 'verified', 'conflicted', 'withdrawn']),
  published_at: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
}).strict();

const PROPERTY_COLUMNS = [
  'id', 'source_id', 'external_id', 'title', 'slug', 'description', 'listing_type', 'property_type', 'status',
  'price', 'currency', 'rental_frequency', 'bedrooms', 'bathrooms', 'area_value', 'area_unit', 'address', 'city',
  'community', 'sub_community', 'latitude', 'longitude', 'amenities', 'features', 'listing_url', 'featured',
  'last_synced_at', 'last_verified_at', 'is_demo_sample', 'verification_status', 'published_at', 'created_at', 'updated_at',
].join(',');

const MAX_DEMO_ROWS = 1000;
const DB_ERROR = 'Demo property search is temporarily unavailable.';

const inventoryFacetsSchema = z.object({
  inventoryCount: z.number().int().nonnegative().safe(),
  cities: z.array(z.object({ name: z.string().trim().min(1), count: z.number().int().positive().safe() }).strict()),
  neighbourhoods: z.array(z.object({ name: z.string().trim().min(1), city: z.string().trim().min(1), count: z.number().int().positive().safe() }).strict()),
  propertyTypes: z.array(z.object({ type: z.enum(['apartment', 'villa', 'townhouse', 'penthouse', 'duplex', 'land', 'commercial', 'office', 'other']), count: z.number().int().positive().safe() }).strict()),
}).strict().superRefine((facets, ctx) => {
  if (facets.propertyTypes.reduce((sum, item) => sum + item.count, 0) !== facets.inventoryCount) ctx.addIssue({ code: 'custom', message: 'Incomplete inventory facets.' });
  const cityKeys = facets.cities.map((item) => item.name.trim().replace(/\s+/g, ' ').toLocaleLowerCase());
  if (new Set(cityKeys).size !== cityKeys.length) ctx.addIssue({ code: 'custom', message: 'Duplicate city facet.' });
  if (facets.cities.some((item) => item.count > facets.inventoryCount) || facets.cities.reduce((sum, item) => sum + item.count, 0) > facets.inventoryCount) ctx.addIssue({ code: 'custom', message: 'City facet counts exceed eligible inventory.' });
  const cityCounts = new Map(cityKeys.map((key, index) => [key, facets.cities[index].count]));
  const neighbourhoodKeys = facets.neighbourhoods.map((item) => `${item.city.trim().replace(/\s+/g, ' ').toLocaleLowerCase()}|${item.name.trim().replace(/\s+/g, ' ').toLocaleLowerCase()}`);
  if (new Set(neighbourhoodKeys).size !== neighbourhoodKeys.length) ctx.addIssue({ code: 'custom', message: 'Duplicate neighbourhood facet.' });
  const neighbourhoodCounts = new Map<string, number>();
  for (const item of facets.neighbourhoods) {
    const cityKey = item.city.trim().replace(/\s+/g, ' ').toLocaleLowerCase();
    const cityCount = cityCounts.get(cityKey);
    if (item.count > facets.inventoryCount || cityCount === undefined || item.count > cityCount) {
      ctx.addIssue({ code: 'custom', message: 'Neighbourhood facet references an unknown city or exceeds its count.' });
      continue;
    }
    neighbourhoodCounts.set(cityKey, (neighbourhoodCounts.get(cityKey) ?? 0) + item.count);
  }
  for (const [cityKey, count] of neighbourhoodCounts) {
    if (count > (cityCounts.get(cityKey) ?? 0)) ctx.addIssue({ code: 'custom', message: 'Neighbourhood counts exceed their city count.' });
  }
});

function normalizeText(value: string | null | undefined): string {
  return value?.trim().toLocaleLowerCase() ?? '';
}

function matchesFilters(property: Property, filters: PropertySearchRequest['filters']): boolean {
  const text = normalizeText(filters.searchQuery);
  const requestedTypes = Array.isArray(filters.propertyType)
    ? filters.propertyType
    : filters.propertyType ? [filters.propertyType] : undefined;

  return (!filters.listingType || property.listing_type === filters.listingType) &&
    (property.status === 'available' || property.status === 'under_offer') &&
    (!requestedTypes || requestedTypes.includes(property.property_type)) &&
    (!filters.city || normalizeText(property.city).includes(normalizeText(filters.city))) &&
    (!filters.community || normalizeText(property.community).includes(normalizeText(filters.community))) &&
    (!filters.currency || property.currency === filters.currency) &&
    (filters.minPrice === undefined || property.price >= filters.minPrice) &&
    (filters.maxPrice === undefined || property.price <= filters.maxPrice) &&
    (filters.minBedrooms === undefined || (property.bedrooms !== null && property.bedrooms >= filters.minBedrooms)) &&
    (filters.maxBedrooms === undefined || (property.bedrooms !== null && property.bedrooms <= filters.maxBedrooms)) &&
    (filters.minBathrooms === undefined || (property.bathrooms !== null && property.bathrooms >= filters.minBathrooms)) &&
    (!filters.amenities?.length || filters.amenities.every((amenity) =>
      property.amenities.some((available) => normalizeText(available) === normalizeText(amenity)))) &&
    (!text || [property.title, property.description, property.city, property.community, property.sub_community]
      .some((part) => normalizeText(part).includes(text)));
}

/**
 * Implements the existing IPropertyService catalog operations for the one
 * fixed demo database. The request's embed token and TenantContext are not
 * credentials and are never used to select or authenticate to the database.
 */
export class DemoPropertyService implements IPropertyService {
  private readonly config: DemoAgencyDatabaseConfig;
  private readonly fetcher: typeof fetch;

  constructor(
    config: DemoAgencyDatabaseConfig,
    fetcher: typeof fetch = fetch
  ) {
    this.config = config;
    this.fetcher = fetcher;
  }

  async getInventoryFacets(context: TenantContext, options?: { signal?: AbortSignal }): Promise<InventoryFacetsResult> {
    if (context.agency.id !== DEMO_AGENCY_ID || options?.signal?.aborted) throw new Error(DB_ERROR);
    const endpoint = new URL('/rest/v1/rpc/get_inventory_facets', this.config.supabaseUrl);
    let response: Response;
    try {
      response = await this.fetcher(endpoint, {
        method: 'POST', cache: 'no-store',
        headers: createSupabaseRestHeaders(this.config.serviceRoleKey, { 'Content-Type': 'application/json', Accept: 'application/json' }),
        body: JSON.stringify({ p_demo_only: true }), signal: options?.signal,
      });
    } catch { throw new Error(DB_ERROR); }
    if (!response.ok) throw new Error(DB_ERROR);
    let raw: unknown;
    try { raw = await response.json(); } catch { throw new Error(DB_ERROR); }
    const parsed = inventoryFacetsSchema.safeParse(raw);
    if (!parsed.success) throw new Error(DB_ERROR);
    return parsed.data;
  }

  async searchProperties(
    context: TenantContext,
    request: PropertySearchRequest,
    options?: { signal?: AbortSignal }
  ): Promise<PropertySearchResponse> {
    if (context.agency.id !== DEMO_AGENCY_ID) throw new Error(DB_ERROR);
    void request.embedToken;

    const filters = request.filters;
    if (((filters.minPrice !== undefined || filters.maxPrice !== undefined) && !isIso4217Currency(filters.currency)) || (filters.currency !== undefined && !isIso4217Currency(filters.currency))) {
      throw new Error(DB_ERROR);
    }

    const endpoint = new URL('/rest/v1/properties', this.config.supabaseUrl);
    endpoint.searchParams.set('select', PROPERTY_COLUMNS);
    endpoint.searchParams.set('is_demo_sample', 'eq.true');
    endpoint.searchParams.set('order', 'featured.desc,created_at.desc');
    endpoint.searchParams.set('limit', String(MAX_DEMO_ROWS));

    const { properties, response } = await this.readDemoProperties(endpoint, options?.signal, true);
    const range = response.headers.get('content-range');
    const reportedCount = range?.split('/')[1];
    if (reportedCount && reportedCount !== '*' && Number(reportedCount) > properties.length) {
      throw new Error(DB_ERROR);
    }

    const matching = properties.filter((property) => matchesFilters(property, request.filters));
    const { page, limit } = request.filters;
    const start = (page - 1) * limit;
    return {
      properties: matching.slice(start, start + limit),
      total: matching.length,
      page,
      limit,
      totalPages: Math.ceil(matching.length / limit),
    };
  }

  async getPropertyById(
    context: TenantContext,
    propertyId: string,
    options?: { signal?: AbortSignal }
  ): Promise<Property | null> {
    if (context.agency.id !== DEMO_AGENCY_ID || !z.string().uuid().safeParse(propertyId).success) {
      throw new Error(DB_ERROR);
    }
    const endpoint = new URL('/rest/v1/properties', this.config.supabaseUrl);
    endpoint.searchParams.set('select', PROPERTY_COLUMNS);
    endpoint.searchParams.set('id', `eq.${propertyId}`);
    endpoint.searchParams.set('is_demo_sample', 'eq.true');
    endpoint.searchParams.set('limit', '2');
    const { properties } = await this.readDemoProperties(endpoint, options?.signal, false);
    if (properties.length > 1) throw new Error(DB_ERROR);
    return properties[0] ?? null;
  }

  private async readDemoProperties(
    endpoint: URL,
    signal: AbortSignal | undefined,
    includeCount: boolean
  ): Promise<{ properties: Property[]; response: Response }> {
    let response: Response;
    try {
      response = await this.fetcher(endpoint, {
        method: 'GET',
        cache: 'no-store',
        headers: createSupabaseRestHeaders(this.config.serviceRoleKey, {
          Accept: 'application/json',
          ...(includeCount ? { Prefer: 'count=exact', Range: `0-${MAX_DEMO_ROWS - 1}` } : {}),
        }),
        signal,
      });
    } catch {
      throw new Error(DB_ERROR);
    }
    if (!response.ok) throw new Error(DB_ERROR);

    let raw: unknown;
    try {
      raw = await response.json();
    } catch {
      throw new Error(DB_ERROR);
    }
    if (!Array.isArray(raw)) throw new Error(DB_ERROR);
    const parsed = z.array(propertyRowSchema).safeParse(raw);
    if (!parsed.success || parsed.data.some((property) => !property.is_demo_sample)) throw new Error(DB_ERROR);
    return { properties: parsed.data, response };
  }
}
