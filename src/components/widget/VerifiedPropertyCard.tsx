'use client';

import type { VerifiedPropertyEvidence } from '../../types/property-evidence.ts';

function money(price: number | null, currency: string | null): string {
  if (price === null || currency === null) return 'Price unavailable';
  try { return new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: 2 }).format(price); }
  catch { return `${price} ${currency}`; }
}

export function VerifiedPropertyCard({ property }: { property: VerifiedPropertyEvidence }) {
  const location = [property.community, property.city].filter((item): item is string => Boolean(item)).join(', ') || 'Location unavailable';
  const listingUrl = property.listingUrl?.startsWith('https://') ? property.listingUrl : null;
  return (
    <article className="uqab-property-card">
      {property.isDemoSample && <p className="uqab-property-demo-label">Sample listing — demonstration data</p>}
      <p className="uqab-property-price">{money(property.price, property.currency)}{property.listingType === 'rent' ? ` / ${property.rentalFrequency ?? 'frequency unavailable'}` : ''}</p>
      <h3>{property.title}</h3>
      <p className="uqab-property-location">{location}</p>
      <p className="uqab-property-reference">Reference: {property.id}</p>
      <p className="uqab-property-availability-note">Catalog status: {property.status.replaceAll('_', ' ')}. Current viewing availability is not verified.</p>
      <div className="uqab-property-meta">
        <span>{property.listingType === 'sale' ? 'For sale' : 'For rent'}</span>
        <span>{property.propertyType.replaceAll('_', ' ')}</span>
        <span>{property.bedrooms === null ? 'Bedrooms unavailable' : `${property.bedrooms} bed`}</span>
        <span>{property.bathrooms === null ? 'Bathrooms unavailable' : `${property.bathrooms} bath`}</span>
        {property.areaValue !== null && <span>{property.areaValue} {property.areaUnit ?? ''}</span>}
      </div>
      {property.address && <p>{property.address}</p>}
      {property.amenities.length > 0 && <p>Amenities: {property.amenities.join(', ')}</p>}
      {property.description && <p>{property.description}</p>}
      {listingUrl && <a href={listingUrl} target="_blank" rel="noopener noreferrer">View original listing <span aria-hidden="true">↗</span></a>}
      <p className="uqab-property-availability-note">Listing freshness: unknown.</p>
    </article>
  );
}
