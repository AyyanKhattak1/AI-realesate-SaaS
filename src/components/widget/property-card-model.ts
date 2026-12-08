import type { PropertySummary } from '../../types/api.ts';
import type { ListingType, PropertyType, RentalFrequency } from '../../types/database.ts';
import { resolveExternalHttpUrl } from './branding.ts';
import { isIso4217Currency } from '../../lib/validation/iso4217-currency.ts';

export interface PropertyCardModel {
  id: string;
  isDemoSample: boolean;
  title: string;
  formattedPrice: string;
  location: string;
  bedrooms: number | null;
  bathrooms: number | null;
  propertyType: PropertyType;
  listingType: ListingType;
  rentalFrequency: RentalFrequency | null;
  imageUrl: string | null;
  listingUrl: string | null;
}

const PROPERTY_TYPES = new Set<PropertyType>([
  'apartment', 'villa', 'townhouse', 'penthouse', 'duplex', 'land', 'commercial', 'office', 'other',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validCurrencyCode(value: unknown): value is string {
  if (!isIso4217Currency(value)) return false;
  try {
    new Intl.NumberFormat(undefined, { style: 'currency', currency: value });
    return true;
  } catch {
    return false;
  }
}

function optionalCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

function safeLabel(value: unknown): string {
  return typeof value === 'string'
    ? value.replaceAll('_', ' ').replace(/\b\w/g, (letter) => letter.toUpperCase())
    : '';
}

function safeExternalUrl(value: unknown): string | null {
  return typeof value === 'string' ? resolveExternalHttpUrl(value) : null;
}

/** Convert only explicit API property summaries into card data; malformed entries are omitted. */
export function createPropertyCardModel(
  value: unknown,
  _agencyCurrency?: string | null
): PropertyCardModel | null {
  void _agencyCurrency;
  if (!isRecord(value)) return null;

  const title = typeof value.title === 'string' ? value.title.trim() : '';
  const city = typeof value.city === 'string' ? value.city.trim() : '';
  const propertyType = value.propertyType;
  const listingType = value.listingType;
  const isDemoSample = value.isDemoSample;
  const id = typeof value.id === 'string' ? value.id.trim() : '';
  const price = value.price;
  const currency = validCurrencyCode(value.currency) ? value.currency : null;

  if (
    !id || !title || !city || typeof price !== 'number' || !Number.isFinite(price) || price < 0 ||
    typeof propertyType !== 'string' || !PROPERTY_TYPES.has(propertyType as PropertyType) ||
    (listingType !== 'sale' && listingType !== 'rent') || typeof isDemoSample !== 'boolean' || !currency
  ) return null;

  const formattedPrice = new Intl.NumberFormat(undefined, {
    style: 'currency',
    currency,
    maximumFractionDigits: Number.isInteger(price) ? 0 : 2,
  }).format(price);
  const community = typeof value.community === 'string' ? value.community.trim() : '';

  return {
    id,
    isDemoSample,
    title,
    formattedPrice,
    location: community ? `${community}, ${city}` : city,
    bedrooms: optionalCount(value.bedrooms),
    bathrooms: optionalCount(value.bathrooms),
    propertyType: propertyType as PropertyType,
    listingType,
    rentalFrequency: ['yearly', 'monthly', 'weekly', 'daily'].includes(String(value.rentalFrequency))
      ? value.rentalFrequency as RentalFrequency
      : null,
    imageUrl: safeExternalUrl(value.primaryImageUrl),
    listingUrl: safeExternalUrl(value.listingUrl),
  };
}

/** Preserve API order while dropping entries that cannot be safely rendered. */
export function createPropertyCardModels(
  values: unknown,
  agencyCurrency?: string | null
): PropertyCardModel[] {
  if (!Array.isArray(values)) return [];
  return values.flatMap((value) => {
    const model = createPropertyCardModel(value, agencyCurrency);
    return model ? [model] : [];
  });
}

export function formatPropertyType(value: PropertyType): string {
  return safeLabel(value);
}

export function formatListingType(value: ListingType): string {
  return value === 'sale' ? 'For sale' : 'For rent';
}

export type { PropertySummary };
