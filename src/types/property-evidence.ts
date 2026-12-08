import type { ListingType, PropertyStatus, PropertyType, RentalFrequency, AreaUnit } from './database.ts';

/** Allowlisted catalog facts given to the model. Unrecognized database fields never cross this boundary. */
export interface VerifiedPropertyEvidence {
  id: string;
  title: string;
  description: string | null;
  listingType: ListingType;
  propertyType: PropertyType;
  status: PropertyStatus;
  isDemoSample: boolean;
  price: number | null;
  currency: string | null;
  rentalFrequency: RentalFrequency | null;
  bedrooms: number | null;
  bathrooms: number | null;
  areaValue: number | null;
  areaUnit: AreaUnit | null;
  city: string | null;
  community: string | null;
  subCommunity: string | null;
  address: string | null;
  amenities: string[];
  listingUrl: string | null;
  lastVerifiedAt: string | null;
  freshness: 'unknown';
  evidence: {
    source: 'agency_catalog';
    agencyId: string;
    retrievedAt: string;
  };
}

export type PropertyComparisonDifference = {
  propertyAId: string;
  propertyBId: string;
  field: 'price' | 'bedrooms' | 'bathrooms' | 'area';
  difference: number | null;
  unit: string | null;
  unavailableReason?: 'missing_value' | 'currency_mismatch' | 'price_basis_mismatch' | 'area_unit_mismatch';
};

export interface PropertyComparison {
  properties: Array<Pick<VerifiedPropertyEvidence,
    'id' | 'title' | 'status' | 'isDemoSample' | 'listingType' | 'price' | 'currency' | 'rentalFrequency' | 'bedrooms' | 'bathrooms' | 'areaValue' | 'areaUnit' | 'freshness'>>;
  differences: PropertyComparisonDifference[];
}
