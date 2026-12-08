import assert from 'node:assert/strict';
import { propertySearchFiltersSchema, leadCaptureRequestSchema } from '../src/lib/validation/api.ts';
import { searchPropertiesInputSchema, qualifyLeadInputSchema, toolRegistry, TOOL_NAMES } from '../src/modules/chat/tool-registry.ts';
import { isIso4217Currency } from '../src/lib/validation/iso4217-currency.ts';
import { projectPropertyEvidence, comparePropertyEvidence } from '../src/modules/chat/property-evidence.ts';
import { createPropertyCardModel } from '../src/components/widget/property-card-model.ts';

for (const schema of [propertySearchFiltersSchema, searchPropertiesInputSchema]) {
  assert.equal(schema.safeParse({ minPrice: 100 }).success, false);
  assert.equal(schema.safeParse({ maxPrice: 100, currency: 'ZZZ' }).success, false);
  assert.equal(schema.safeParse({ minPrice: 100, currency: 'AED' }).success, true);
  assert.equal(schema.safeParse({ currency: 'AED' }).success, true);
}
assert.equal(leadCaptureRequestSchema.safeParse({ embedToken: 'valid_agency_token_123', phone: '+971501234567', budgetMax: 1 }).success, false);
assert.equal(qualifyLeadInputSchema.safeParse({ budgetMax: 1 }).success, false);
assert.equal(qualifyLeadInputSchema.safeParse({ budgetMax: 1, currency: 'TRY' }).success, true);
assert.equal(isIso4217Currency('XTS'), true);
assert.equal(Intl.supportedValuesOf('currency').includes('XTS'), false);
const searchDefinition = toolRegistry.getToolDefinitions().find((tool) => tool.name === TOOL_NAMES.SEARCH_PROPERTIES)!;
assert.match(String(searchDefinition.parameters.properties.minPrice && (searchDefinition.parameters.properties.minPrice as { description?: string }).description), /requires currency/);
assert.match(String(searchDefinition.parameters.properties.currency && (searchDefinition.parameters.properties.currency as { description?: string }).description), /required with minPrice or maxPrice/);
const agencyId = '90000000-0000-4000-8000-000000000001';
const id = '90000000-0000-4000-8000-000000000002';
const raw = { id, title: 'Test listing', listing_type: 'sale', property_type: 'apartment', status: 'available', is_demo_sample: false, price: 125, currency: 'XTS', city: 'Test', amenities: [], listing_url: 'https://example.test/listing' };
const evidence = projectPropertyEvidence(raw, agencyId)!;
assert.equal(evidence.currency, 'XTS');
assert.equal(evidence.price, 125);
const badEvidence = projectPropertyEvidence({ ...raw, currency: 'ZZZ' }, agencyId)!;
assert.equal(badEvidence.currency, null);
assert.equal(badEvidence.price, null);
const other = projectPropertyEvidence({ ...raw, id: '90000000-0000-4000-8000-000000000003', currency: 'USD' }, agencyId)!;
assert.equal(comparePropertyEvidence([evidence, other]).differences.find((item) => item.field === 'price')?.difference, null);
assert.equal(createPropertyCardModel({ id, title: 'Test', city: 'Test', price: 10, currency: 'ZZZ', propertyType: 'apartment', listingType: 'sale', isDemoSample: false }, 'USD'), null);
assert.equal(createPropertyCardModel({ id, title: 'Test', city: 'Test', price: 10, currency: 'XTS', propertyType: 'apartment', listingType: 'sale', isDemoSample: false }, 'USD')?.formattedPrice.includes('XTS'), true);
console.log('Milestone 3 currency contract tests passed: 20 assertions');
