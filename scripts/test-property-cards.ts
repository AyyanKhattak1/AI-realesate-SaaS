import assert from 'node:assert/strict';
import { createPropertyCardModel, createPropertyCardModels } from '../src/components/widget/property-card-model.ts';
import type { PropertySummary } from '../src/types/api.ts';

const first: PropertySummary = {
  id: 'property-a',
  isDemoSample: false,
  title: 'Garden apartment',
  price: 1250000,
  currency: 'AED',
  bedrooms: null,
  bathrooms: null,
  city: 'Dubai',
  community: null,
  propertyType: 'apartment',
  listingType: 'sale',
  primaryImageUrl: null,
  listingUrl: 'https://agency.example/listings/property-a',
};

const second: PropertySummary = {
  ...first,
  id: 'property-b',
  title: 'Canal villa',
  bedrooms: 3,
  bathrooms: 2,
  city: 'Abu Dhabi',
  community: 'Canal District',
  propertyType: 'villa',
  listingType: 'rent',
  primaryImageUrl: 'https://images.example/property-b.jpg',
  listingUrl: 'javascript:alert(1)',
  isDemoSample: true,
};

const firstCard = createPropertyCardModel(first, 'USD');
assert.ok(firstCard);
assert.equal(firstCard.title, 'Garden apartment');
assert.equal(firstCard.location, 'Dubai');
assert.equal(firstCard.bedrooms, null);
assert.equal(firstCard.bathrooms, null);
assert.equal(firstCard.imageUrl, null);
assert.equal(firstCard.listingUrl, 'https://agency.example/listings/property-a');
assert.equal(firstCard.formattedPrice, new Intl.NumberFormat(undefined, {
  style: 'currency', currency: 'AED', maximumFractionDigits: 0,
}).format(1250000));

const secondCard = createPropertyCardModel(second, 'AED');
assert.ok(secondCard);
assert.equal(secondCard.location, 'Canal District, Abu Dhabi');
assert.equal(secondCard.bedrooms, 3);
assert.equal(secondCard.bathrooms, 2);
assert.equal(secondCard.imageUrl, 'https://images.example/property-b.jpg');
assert.equal(secondCard.listingUrl, null, 'Unsafe links are omitted');
assert.equal(secondCard.isDemoSample, true, 'Demo inventory remains explicitly marked for presentation');

const invalidCurrency = { ...first, currency: 'not-a-currency' };
assert.equal(createPropertyCardModel(invalidCurrency, 'AED'), null, 'invalid listing currency is never replaced by agency default');
assert.equal(createPropertyCardModel({ ...first, title: '<script>alert(1)</script>' })?.title, '<script>alert(1)</script>');
assert.deepEqual(
  createPropertyCardModels([second, { ...first, price: Number.NaN }, first], 'AED').map((card) => card.id),
  ['property-b', 'property-a'],
  'Structured message cards preserve API order and omit malformed records'
);
assert.deepEqual(createPropertyCardModels('assistant prose'), []);

console.log('Property card contract tests passed: 18 assertions');
