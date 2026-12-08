import type { PropertyStatus, PropertyType, ListingType, RentalFrequency, AreaUnit } from '../../types/database';
import type { PropertyComparison, PropertyComparisonDifference, VerifiedPropertyEvidence } from '../../types/property-evidence.ts';
import { isIso4217Currency } from '../../lib/validation/iso4217-currency.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STATUSES = new Set<PropertyStatus>(['available', 'under_offer', 'reserved', 'sold', 'rented', 'off_market']);
const PROPERTY_TYPES = new Set<PropertyType>(['apartment', 'villa', 'townhouse', 'penthouse', 'duplex', 'land', 'commercial', 'office', 'other']);
const RENTAL_FREQUENCIES = new Set<RentalFrequency>(['yearly', 'monthly', 'weekly', 'daily']);
const AREA_UNITS = new Set<AreaUnit>(['sqft', 'sqm']);

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeString(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max ? value.trim() : null;
}

function safeNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function validCurrency(value: string | null): value is string {
  return Boolean(value && isIso4217Currency(value));
}

function safeUrl(value: unknown): string | null {
  const text = safeString(value, 2048);
  if (!text) return null;
  try {
    const url = new URL(text);
    return url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

/** Rejects malformed and explicitly cross-tenant records; freshness remains unknown without a policy. */
export function projectPropertyEvidence(
  value: unknown,
  agencyId: string,
  retrievedAt = new Date().toISOString()
): VerifiedPropertyEvidence | null {
  if (!record(value) || !UUID.test(String(value.id)) || !agencyId || !Number.isFinite(Date.parse(retrievedAt))) return null;
  const suppliedAgencyId = value.agencyId ?? value.agency_id;
  if (suppliedAgencyId !== undefined && suppliedAgencyId !== agencyId) return null;
  if (typeof value.title !== 'string' || !value.title.trim() || value.title.length > 250) return null;
  if (!PROPERTY_TYPES.has(value.property_type as PropertyType) ||
      (value.listing_type !== 'sale' && value.listing_type !== 'rent') ||
      !STATUSES.has(value.status as PropertyStatus) || typeof value.is_demo_sample !== 'boolean') return null;

  const rawPrice = value.price;
  const rawCurrency = safeString(value.currency, 3)?.toUpperCase() ?? null;
  const price = safeNumber(rawPrice);
  const currency = validCurrency(rawCurrency) ? rawCurrency : null;
  // A price without a valid currency, or a currency without a valid price, is unknown.
  const verifiedAt = typeof value.last_verified_at === 'string' && Number.isFinite(Date.parse(value.last_verified_at))
    ? new Date(value.last_verified_at).toISOString()
    : null;
  const areaUnit = AREA_UNITS.has(value.area_unit as AreaUnit) ? value.area_unit as AreaUnit : null;
  const areaValue = areaUnit ? safeNumber(value.area_value) : null;
  const amenities = Array.isArray(value.amenities)
    ? [...new Set(value.amenities.filter((item): item is string => typeof item === 'string' && item.trim().length > 0 && item.length <= 100).map((item) => item.trim()))].slice(0, 30)
    : [];

  return {
    id: value.id as string,
    title: value.title.trim(),
    description: safeString(value.description, 5000),
    listingType: value.listing_type as ListingType,
    propertyType: value.property_type as PropertyType,
    status: value.status as PropertyStatus,
    isDemoSample: value.is_demo_sample,
    price: price !== null && currency !== null ? price : null,
    currency: price !== null && currency !== null ? currency : null,
    rentalFrequency: RENTAL_FREQUENCIES.has(value.rental_frequency as RentalFrequency) ? value.rental_frequency as RentalFrequency : null,
    bedrooms: safeNumber(value.bedrooms),
    bathrooms: safeNumber(value.bathrooms),
    areaValue,
    areaUnit: areaValue === null ? null : areaUnit,
    city: safeString(value.city, 150),
    community: safeString(value.community, 150),
    subCommunity: safeString(value.sub_community, 150),
    address: safeString(value.address, 300),
    amenities,
    listingUrl: safeUrl(value.listing_url),
    lastVerifiedAt: verifiedAt,
    freshness: 'unknown',
    evidence: { source: 'agency_catalog', agencyId, retrievedAt: new Date(retrievedAt).toISOString() },
  };
}

/** Duplicate rows for one ID are excluded rather than choosing an arbitrary conflicting record. */
export function projectPropertyEvidenceList(values: readonly unknown[], agencyId: string, retrievedAt?: string): VerifiedPropertyEvidence[] {
  const byId = new Map<string, VerifiedPropertyEvidence>();
  const conflicted = new Set<string>();
  for (const value of values) {
    const evidence = projectPropertyEvidence(value, agencyId, retrievedAt);
    if (!evidence) continue;
    if (byId.has(evidence.id)) {
      conflicted.add(evidence.id);
      byId.delete(evidence.id);
    } else if (!conflicted.has(evidence.id)) {
      byId.set(evidence.id, evidence);
    }
  }
  return [...byId.values()];
}

/** Runtime validation for evidence reconstructed from server-persisted tool results. */
export function validateProjectedPropertyEvidence(value: unknown, agencyId: string): VerifiedPropertyEvidence | null {
  if (!record(value) || !UUID.test(String(value.id)) || typeof value.title !== 'string' || !value.title.trim() ||
      typeof value.freshness !== 'string' || value.freshness !== 'unknown' ||
      !record(value.evidence) || value.evidence.source !== 'agency_catalog' || value.evidence.agencyId !== agencyId ||
      typeof value.evidence.retrievedAt !== 'string' || !Number.isFinite(Date.parse(value.evidence.retrievedAt)) ||
      !PROPERTY_TYPES.has(value.propertyType as PropertyType) || !STATUSES.has(value.status as PropertyStatus) ||
      typeof value.isDemoSample !== 'boolean' ||
      (value.listingType !== 'sale' && value.listingType !== 'rent') || !Array.isArray(value.amenities) ||
      !value.amenities.every((item) => typeof item === 'string') ||
      value.amenities.length > 30 ||
      !(value.description === null || (typeof value.description === 'string' && value.description.length <= 5000)) ||
      !(value.city === null || safeString(value.city, 150) !== null) ||
      !(value.community === null || safeString(value.community, 150) !== null) ||
      !(value.subCommunity === null || safeString(value.subCommunity, 150) !== null) ||
      !(value.address === null || safeString(value.address, 300) !== null) ||
      !(value.bedrooms === null || safeNumber(value.bedrooms) !== null) ||
      !(value.bathrooms === null || safeNumber(value.bathrooms) !== null) ||
      !(value.rentalFrequency === null || RENTAL_FREQUENCIES.has(value.rentalFrequency as RentalFrequency)) ||
      !(value.price === null || safeNumber(value.price) !== null) ||
      !(value.currency === null || validCurrency(value.currency as string)) ||
      (value.price === null) !== (value.currency === null) ||
      !(value.areaValue === null || safeNumber(value.areaValue) !== null) ||
      !(value.areaUnit === null || AREA_UNITS.has(value.areaUnit as AreaUnit)) ||
      (value.areaValue === null) !== (value.areaUnit === null) ||
      !(value.lastVerifiedAt === null || (typeof value.lastVerifiedAt === 'string' && Number.isFinite(Date.parse(value.lastVerifiedAt)))) ||
      !(value.listingUrl === null || safeUrl(value.listingUrl) !== null)) return null;
  return value as unknown as VerifiedPropertyEvidence;
}

export function comparePropertyEvidence(properties: readonly VerifiedPropertyEvidence[]): PropertyComparison {
  const differences: PropertyComparisonDifference[] = [];
  const numericFields = [
    { field: 'price' as const, unit: 'currency', get: (p: VerifiedPropertyEvidence) => p.price },
    { field: 'bedrooms' as const, unit: 'bedrooms', get: (p: VerifiedPropertyEvidence) => p.bedrooms },
    { field: 'bathrooms' as const, unit: 'bathrooms', get: (p: VerifiedPropertyEvidence) => p.bathrooms },
    { field: 'area' as const, unit: 'area', get: (p: VerifiedPropertyEvidence) => p.areaValue },
  ];
  for (let i = 0; i < properties.length; i++) {
    for (let j = i + 1; j < properties.length; j++) {
      const a = properties[i];
      const b = properties[j];
      for (const field of numericFields) {
        const av = field.get(a);
        const bv = field.get(b);
        let reason: PropertyComparisonDifference['unavailableReason'];
        let unit: string | null = field.unit;
        if (av === null || bv === null) reason = 'missing_value';
        else if (field.field === 'price' && (a.listingType !== b.listingType || a.rentalFrequency !== b.rentalFrequency || (a.listingType === 'rent' && (!a.rentalFrequency || !b.rentalFrequency)))) reason = 'price_basis_mismatch';
        else if (field.field === 'price' && a.currency !== b.currency) reason = 'currency_mismatch';
        else if (field.field === 'area' && a.areaUnit !== b.areaUnit) reason = 'area_unit_mismatch';
        if (field.field === 'price') unit = a.currency === b.currency ? a.currency : null;
        if (field.field === 'area') unit = a.areaUnit === b.areaUnit ? a.areaUnit : null;
        differences.push({
          propertyAId: a.id,
          propertyBId: b.id,
          field: field.field,
          difference: reason ? null : (av as number) - (bv as number),
          unit,
          ...(reason ? { unavailableReason: reason } : {}),
        });
      }
    }
  }
  return {
    properties: properties.map(({ id, title, status, isDemoSample, listingType, price, currency, rentalFrequency, bedrooms, bathrooms, areaValue, areaUnit, freshness }) =>
      ({ id, title, status, isDemoSample, listingType, price, currency, rentalFrequency, bedrooms, bathrooms, areaValue, areaUnit, freshness })),
    differences,
  };
}

