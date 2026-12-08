import { z } from 'zod';
import type { ApiResponseSuccess, PropertySummary } from '../../../../../types/api.ts';
import type { TenantContext } from '../../../../../types/tenant.ts';
import { getDemoAgencyDatabaseConfig } from '../../../../../lib/env.ts';
import { readBoundedJson } from '../../../../../lib/security/body-reader.ts';
import { propertySearchFiltersSchema } from '../../../../../lib/validation/api.ts';
import { projectPropertyEvidenceList } from '../../../../../modules/chat/property-evidence.ts';
import { DemoPropertyService } from '../../../../../modules/demo/demo-property-service.ts';
import { DEMO_AGENCY_ID } from '../../../../../modules/demo/demo-agency-identity.ts';

const requestSchema = z.object({ filters: propertySearchFiltersSchema }).strict();

const DEMO_CONTEXT: TenantContext = {
  agency: {
    id: DEMO_AGENCY_ID,
    slug: 'uqabai-demo-agency',
    name: 'UqabAI Demo Agency',
    verifiedDomains: [],
    status: 'active',
    rateLimitRpm: 60,
    monthlyMessageQuota: 0,
    currentMonthMessageCount: 0,
    timezone: 'Europe/Istanbul',
  },
  resolvedAt: new Date(),
};

export async function POST(request: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await readBoundedJson(request, 8192);
  } catch {
    return Response.json(
      { success: false, error: { code: 'BAD_REQUEST', message: 'A valid property search request is required.' } },
      { status: 400, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const parsed = requestSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { success: false, error: { code: 'BAD_REQUEST', message: 'Property search filters are invalid.' } },
      { status: 400, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  try {
    const databaseConfig = getDemoAgencyDatabaseConfig();
    if (!databaseConfig) {
      return Response.json(
        { success: false, error: { code: 'DEMO_DISABLED', message: 'The hosted demo is not enabled.' } },
        { status: 404, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    const service = new DemoPropertyService(databaseConfig);
    const result = await service.searchProperties(
      DEMO_CONTEXT,
      { embedToken: 'fixed-demo-identifier', filters: parsed.data.filters },
      { signal: request.signal }
    );
    const evidence = projectPropertyEvidenceList(result.properties, DEMO_CONTEXT.agency.id);
    const properties: PropertySummary[] = evidence.flatMap((item) => {
      if (!item.isDemoSample || item.price === null || item.currency === null || !item.city || !item.listingUrl) return [];
      return [{
        id: item.id,
        isDemoSample: true,
        title: item.title,
        price: item.price,
        currency: item.currency,
        bedrooms: item.bedrooms,
        bathrooms: item.bathrooms,
        city: item.city,
        community: item.community,
        propertyType: item.propertyType,
        listingType: item.listingType,
        rentalFrequency: item.rentalFrequency,
        primaryImageUrl: null,
        listingUrl: item.listingUrl,
      }];
    });

    const response: ApiResponseSuccess<{ properties: PropertySummary[]; total: number; page: number; limit: number }> = {
      success: true,
      data: { properties, total: properties.length, page: result.page, limit: result.limit },
    };
    return Response.json(response, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return Response.json(
      { success: false, error: { code: 'SERVICE_UNAVAILABLE', message: 'Demo property search is temporarily unavailable.' } },
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
