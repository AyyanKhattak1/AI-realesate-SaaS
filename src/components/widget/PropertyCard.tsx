'use client';

import Image from 'next/image';
import type { PropertyCardModel } from './property-card-model.ts';
import { formatListingType, formatPropertyType } from './property-card-model.ts';

interface PropertyCardProps {
  property: PropertyCardModel;
}

export function PropertyCard({ property }: PropertyCardProps) {
  return (
    <article className="uqab-property-card">
      {property.imageUrl && (
        <Image
          className="uqab-property-image"
          src={property.imageUrl}
          alt={`Property: ${property.title}`}
          width={640}
          height={360}
          unoptimized
          loading="lazy"
        />
      )}
      <div className="uqab-property-content">
        {property.isDemoSample && <p className="uqab-property-demo-label">Sample listing — demonstration data</p>}
        <p className="uqab-property-price">{property.formattedPrice}{property.listingType === 'rent' ? ` / ${property.rentalFrequency ?? 'frequency unavailable'}` : ''}</p>
        <h3>{property.title}</h3>
        <p className="uqab-property-location">{property.location}</p>
        <p className="uqab-property-availability-note">Current listing availability is not verified.</p>
        <div className="uqab-property-meta">
          <span>{formatListingType(property.listingType)}</span>
          <span>{formatPropertyType(property.propertyType)}</span>
          {property.bedrooms !== null && <span>{property.bedrooms} bed</span>}
          {property.bathrooms !== null && <span>{property.bathrooms} bath</span>}
        </div>
        {property.listingUrl && (
          <a href={property.listingUrl} target="_blank" rel="noopener noreferrer">
            View original listing <span aria-hidden="true">↗</span>
          </a>
        )}
      </div>
    </article>
  );
}
