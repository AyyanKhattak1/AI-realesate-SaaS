'use client';

import type { PropertyComparison } from '../../types/property-evidence.ts';

function money(value: number | null, currency: string | null): string {
  if (value === null || !currency) return 'Unavailable';
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: 2 }).format(value);
  } catch {
    return `${value} ${currency}`;
  }
}

function differenceText(item: PropertyComparison['differences'][number], titleA: string, titleB: string): string {
  if (item.difference === null) return 'Unavailable';
  if (item.difference === 0) return 'Equal';
  const amount = item.field === 'price'
    ? money(Math.abs(item.difference), item.unit)
    : `${Math.abs(item.difference)}${item.field === 'area' ? ` ${item.unit ?? ''}` : ` ${item.field}`}`.trim();
  return `${item.difference > 0 ? titleA : titleB} is higher by ${amount}`;
}

export function PropertyComparisonView({ comparison }: { comparison: PropertyComparison }) {
  if (!comparison.properties.length) return null;
  const labels = new Map(comparison.properties.map((property) => [property.id, property.title]));
  return (
    <section className="uqab-property-comparison" aria-label="Structured property comparison">
      <h3>Property comparison</h3>
      <div className="uqab-comparison-properties">
        {comparison.properties.map((property) => (
          <article key={property.id}>
            {property.isDemoSample && <p className="uqab-property-demo-label">Sample listing — demonstration data</p>}
            <h4>{property.title}</h4>
            <dl>
              <div><dt>Catalog status</dt><dd>{property.status.replaceAll('_', ' ')}</dd></div>
              <div><dt>Price</dt><dd>{money(property.price, property.currency)}{property.listingType === 'rent' ? ` / ${property.rentalFrequency ?? 'frequency unavailable'}` : ''}</dd></div>
              <div><dt>Bedrooms</dt><dd>{property.bedrooms ?? 'Unavailable'}</dd></div>
              <div><dt>Bathrooms</dt><dd>{property.bathrooms ?? 'Unavailable'}</dd></div>
              <div><dt>Area</dt><dd>{property.areaValue === null ? 'Unavailable' : `${property.areaValue} ${property.areaUnit ?? ''}`}</dd></div>
              <div><dt>Freshness</dt><dd>{property.freshness === 'unknown' ? 'Unknown' : property.freshness}</dd></div>
            </dl>
          </article>
        ))}
      </div>
      <ul aria-label="Calculated differences">
        {comparison.differences.map((item) => (
          <li key={`${item.propertyAId}:${item.propertyBId}:${item.field}`}>
            {labels.get(item.propertyAId)} vs. {labels.get(item.propertyBId)} — {item.field}: {differenceText(item, labels.get(item.propertyAId) ?? 'Property A', labels.get(item.propertyBId) ?? 'Property B')}{item.unavailableReason ? ` (${item.unavailableReason.replaceAll('_', ' ')})` : ''}
          </li>
        ))}
      </ul>
      <p>Current listing availability is not verified.</p>
    </section>
  );
}
