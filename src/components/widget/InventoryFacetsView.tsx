'use client';

import type { InventoryFacetsResult } from '../../types/api.ts';

export function InventoryFacetsView({ facets, snapshotAt }: { facets: InventoryFacetsResult; snapshotAt: string }) {
  return (
    <section className="uqab-inventory-facets" aria-label="Current catalog inventory snapshot">
      <h3>Catalog inventory snapshot</h3>
      <p>{facets.inventoryCount} eligible catalog {facets.inventoryCount === 1 ? 'property' : 'properties'} at {new Date(snapshotAt).toLocaleString()}.</p>
      {facets.cities.length > 0 && <div><h4>Cities with inventory</h4><ul>{facets.cities.map((city) => <li key={city.name}>{city.name}: {city.count}</li>)}</ul></div>}
      {facets.neighbourhoods.length > 0 && <div><h4>Neighbourhoods with inventory</h4><ul>{facets.neighbourhoods.map((item) => <li key={`${item.city}:${item.name}`}>{item.name}, {item.city}: {item.count}</li>)}</ul></div>}
      {facets.propertyTypes.length > 0 && <div><h4>Property types</h4><ul>{facets.propertyTypes.map((item) => <li key={item.type}>{item.type.replaceAll('_', ' ')}: {item.count}</li>)}</ul></div>}
      {facets.inventoryCount === 0 && <p>No eligible catalog inventory was found in this snapshot.</p>}
      <p>Counts describe catalog inventory at the time shown. They are not configured service areas or guarantees of current availability.</p>
    </section>
  );
}
