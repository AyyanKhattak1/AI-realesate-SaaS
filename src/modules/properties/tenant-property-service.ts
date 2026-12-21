/**
 * UqabAI Real Estate AI Assistant - Tenant Property Service
 *
 * Production tenant-scoped implementation of IPropertyService.
 * Queries property records strictly through the supplied scoped tenant database
 * client for that agency's dedicated database.
 *
 * ZERO HALLUCINATION & ISOLATION INVARIANTS:
 * - Every query is scoped to the resolved tenant database client.
 * - Enforces strict tenant agency ID cross-check against the client.
 * - Validate and bounds search filters, pagination (limit: 1..20, page >= 1).
 * - Only verified database records are returned.
 * - Never returns data from another tenant or fabricates property details.
 */
import 'server-only';

import { z } from 'zod';
import type { IPropertyService } from '../../types/services.ts';
import type { InventoryFacetsResult, PropertySearchRequest, PropertySearchResponse } from '../../types/api.ts';
import type { Property } from '../../types/database.ts';
import type { ITenantConnectionFactory, ITenantDatabaseClient, TenantContext } from '../../types/tenant.ts';
import { isIso4217Currency } from '../../lib/validation/iso4217-currency.ts';

const propertyRowSchema = z.object({
  id: z.string().uuid(),
  source_id: z.string().uuid().nullable().optional(),
  external_id: z.string().nullable().optional(),
  title: z.string().min(1),
  slug: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  listing_type: z.enum(['sale', 'rent']),
  property_type: z.enum([
    'apartment',
    'villa',
    'townhouse',
    'penthouse',
    'duplex',
    'land',
    'commercial',
    'office',
    'other',
  ]),
  status: z.enum(['available', 'under_offer', 'reserved', 'sold', 'rented', 'off_market']),
  price: z.number().finite().nonnegative(),
  currency: z.string().refine(isIso4217Currency),
  rental_frequency: z.enum(['yearly', 'monthly', 'weekly', 'daily']).nullable().optional(),
  bedrooms: z.number().int().nonnegative().nullable().optional(),
  bathrooms: z.number().finite().nonnegative().nullable().optional(),
  area_value: z.number().finite().nonnegative().nullable().optional(),
  area_unit: z.enum(['sqft', 'sqm']).default('sqft'),
  address: z.string().nullable().optional(),
  city: z.string().min(1),
  community: z.string().nullable().optional(),
  sub_community: z.string().nullable().optional(),
  latitude: z.number().finite().nullable().optional(),
  longitude: z.number().finite().nullable().optional(),
  amenities: z.array(z.string()).default([]),
  features: z.record(z.string(), z.unknown()).default({}),
  listing_url: z.string(),
  featured: z.boolean().default(false),
  last_synced_at: z.string().nullable().optional(),
  last_verified_at: z.string().nullable().optional(),
  is_demo_sample: z.boolean().default(false),
  verification_status: z.enum(['unknown', 'verified', 'conflicted', 'withdrawn']).default('unknown'),
  published_at: z.string().nullable().optional(),
  created_at: z.string(),
  updated_at: z.string(),
}).strict();

export const PROPERTY_COLUMNS = [
  'id', 'source_id', 'external_id', 'title', 'slug', 'description', 'listing_type', 'property_type', 'status',
  'price', 'currency', 'rental_frequency', 'bedrooms', 'bathrooms', 'area_value', 'area_unit', 'address', 'city',
  'community', 'sub_community', 'latitude', 'longitude', 'amenities', 'features', 'listing_url', 'featured',
  'last_synced_at', 'last_verified_at', 'is_demo_sample', 'verification_status', 'published_at', 'created_at', 'updated_at',
].join(',');

const DB_ERROR = 'Property service is temporarily unavailable.';

const inventoryFacetsSchema = z.object({
  inventoryCount: z.number().int().nonnegative().safe(),
  cities: z.array(z.object({ name: z.string().trim().min(1), count: z.number().int().positive().safe() }).strict()),
  neighbourhoods: z.array(z.object({ name: z.string().trim().min(1), city: z.string().trim().min(1), count: z.number().int().positive().safe() }).strict()),
  propertyTypes: z.array(z.object({ type: z.enum(['apartment', 'villa', 'townhouse', 'penthouse', 'duplex', 'land', 'commercial', 'office', 'other']), count: z.number().int().positive().safe() }).strict()),
}).strict().superRefine((facets, ctx) => {
  if (facets.propertyTypes.reduce((sum, item) => sum + item.count, 0) !== facets.inventoryCount) {
    ctx.addIssue({ code: 'custom', message: 'Inventory property type counts are incomplete.' });
  }
  const cityKeys = facets.cities.map((item) => item.name.trim().replace(/\s+/g, ' ').toLocaleLowerCase());
  if (new Set(cityKeys).size !== cityKeys.length) ctx.addIssue({ code: 'custom', message: 'Duplicate city facet.' });
  if (facets.cities.some((item) => item.count > facets.inventoryCount) || facets.cities.reduce((sum, item) => sum + item.count, 0) > facets.inventoryCount) {
    ctx.addIssue({ code: 'custom', message: 'City facet counts exceed eligible inventory.' });
  }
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

export interface TenantPropertyServiceDependencies {
  client?: ITenantDatabaseClient;
  connectionFactory?: ITenantConnectionFactory;
}

export class TenantPropertyService implements IPropertyService {
  private readonly client?: ITenantDatabaseClient;
  private readonly connectionFactory?: ITenantConnectionFactory;

  constructor(dependencies: TenantPropertyServiceDependencies = {}) {
    this.client = dependencies.client;
    this.connectionFactory = dependencies.connectionFactory;
  }

  private async getClient(context: TenantContext): Promise<ITenantDatabaseClient> {
    if (this.client) {
      if (this.client.agencyId !== context.agency.id) {
        throw new Error('Tenant database client mismatch: agency ID does not match execution context.');
      }
      return this.client;
    }
    if (this.connectionFactory) {
      return this.connectionFactory.getDatabaseClient(context);
    }
    throw new Error('TenantPropertyService: neither a scoped client nor a connection factory was provided.');
  }

  async getInventoryFacets(context: TenantContext, options?: { signal?: AbortSignal }): Promise<InventoryFacetsResult> {
    if (options?.signal?.aborted) throw new Error('Inventory facet operation was aborted.');
    const client = await this.getClient(context);
    const { data, error } = await client.rpc('get_inventory_facets', { p_demo_only: false });
    if (error) {
      const rawCode = typeof error.code === 'string' && /^[A-Z0-9_]{1,16}$/.test(error.code) ? error.code : 'UNKNOWN';
      console.warn(JSON.stringify({ event: 'tenant_inventory_diagnostic', stage: 'rpc', category: 'rpc_error', errorCode: rawCode }));
      throw new Error(DB_ERROR);
    }
    const parsed = inventoryFacetsSchema.safeParse(data);
    if (!parsed.success) {
      console.warn(JSON.stringify({ event: 'tenant_inventory_diagnostic', stage: 'service_schema', category: 'invalid_data' }));
      throw new Error(DB_ERROR);
    }
    return parsed.data;
  }

  async searchProperties(
    context: TenantContext,
    request: PropertySearchRequest,
    options?: { signal?: AbortSignal }
  ): Promise<PropertySearchResponse> {
    if (options?.signal?.aborted) {
      throw new Error('Property search operation was aborted.');
    }

    const client = await this.getClient(context);

    const filters = request.filters ?? {};
    if (((filters.minPrice !== undefined || filters.maxPrice !== undefined) && !isIso4217Currency(filters.currency)) || (filters.currency !== undefined && !isIso4217Currency(filters.currency))) {
      throw new Error('Property search requires a valid ISO 4217 currency for monetary filters.');
    }
    const rawPage = Number(filters.page);
    const rawLimit = Number(filters.limit);
    const page = Number.isSafeInteger(rawPage) && rawPage >= 1 ? rawPage : 1;
    const limit = Number.isSafeInteger(rawLimit) && rawLimit >= 1 ? Math.min(20, rawLimit) : 10;
    const offset = (page - 1) * limit;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let query: any = client.from('properties').select(PROPERTY_COLUMNS, { count: 'exact' });

    if (filters.listingType) {
      query = query.eq('listing_type', filters.listingType);
    }

    if (filters.propertyType) {
      const types = Array.isArray(filters.propertyType) ? filters.propertyType : [filters.propertyType];
      if (types.length === 1) {
        query = query.eq('property_type', types[0]);
      } else if (types.length > 1) {
        query = query.in('property_type', types);
      }
    }

    if (filters.city && filters.city.trim()) {
      query = query.ilike('city', `%${filters.city.trim()}%`);
    }

    if (filters.community && filters.community.trim()) {
      query = query.ilike('community', `%${filters.community.trim()}%`);
    }

    if (filters.currency) query = query.eq('currency', filters.currency);

    if (typeof filters.minPrice === 'number' && Number.isFinite(filters.minPrice) && filters.minPrice >= 0) {
      query = query.gte('price', filters.minPrice);
    }

    if (typeof filters.maxPrice === 'number' && Number.isFinite(filters.maxPrice) && filters.maxPrice >= 0) {
      query = query.lte('price', filters.maxPrice);
    }

    if (typeof filters.minBedrooms === 'number' && Number.isInteger(filters.minBedrooms) && filters.minBedrooms >= 0) {
      query = query.gte('bedrooms', filters.minBedrooms);
    }

    if (typeof filters.maxBedrooms === 'number' && Number.isInteger(filters.maxBedrooms) && filters.maxBedrooms >= 0) {
      query = query.lte('bedrooms', filters.maxBedrooms);
    }

    if (typeof filters.minBathrooms === 'number' && Number.isFinite(filters.minBathrooms) && filters.minBathrooms >= 0) {
      query = query.gte('bathrooms', filters.minBathrooms);
    }

    if (Array.isArray(filters.amenities) && filters.amenities.length > 0) {
      query = query.contains('amenities', filters.amenities);
    }

    // Default status: available and under_offer (catalog listings for prospective clients)
    query = query.in('status', ['available', 'under_offer']);

    // Order by featured first, then newest
    query = query.order('featured', { ascending: false }).order('created_at', { ascending: false });

    // Pagination
    query = query.range(offset, offset + limit - 1);

    // Execute query
    const { data, error, count } = await query;

    if (error) {
      throw new Error(DB_ERROR);
    }

    if (!Array.isArray(data)) {
      throw new Error(DB_ERROR);
    }

    const validated: Property[] = [];
    for (const item of data) {
      const parsed = propertyRowSchema.safeParse(item);
      if (!parsed.success) {
        throw new Error(DB_ERROR);
      }
      validated.push(parsed.data as Property);
    }

    // Secondary search query filtering (text match across title, description, city, community)
    const textQuery = normalizeText(filters.searchQuery);
    let matching = validated;
    if (textQuery) {
      matching = validated.filter((p) =>
        [p.title, p.description, p.city, p.community, p.sub_community].some((part) =>
          normalizeText(part).includes(textQuery)
        )
      );
    }

    const total = typeof count === 'number' ? count : matching.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));

    return {
      properties: matching,
      total,
      page,
      limit,
      totalPages,
    };
  }

  async getPropertyById(
    context: TenantContext,
    propertyId: string,
    options?: { signal?: AbortSignal }
  ): Promise<Property | null> {
    if (options?.signal?.aborted) {
      throw new Error('Get property operation was aborted.');
    }

    if (!z.string().uuid().safeParse(propertyId).success) {
      return null;
    }

    const client = await this.getClient(context);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error }: any = await client
      .from('properties')
      .select(PROPERTY_COLUMNS)
      .eq('id', propertyId)
      .maybeSingle();

    if (error) {
      throw new Error(DB_ERROR);
    }

    if (!data) {
      return null;
    }

    const parsed = propertyRowSchema.safeParse(data);
    if (!parsed.success) {
      throw new Error(DB_ERROR);
    }

    return parsed.data as Property;
  }
}
