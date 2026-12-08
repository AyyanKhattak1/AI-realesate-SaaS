/* eslint-disable @typescript-eslint/ban-ts-comment */
/**
 * UqabAI Real Estate AI Assistant - Validation & Environment Quality Test Suite
 * 
 * Direct imports of the actual exported Zod schemas from:
 *   - src/lib/validation/api.ts
 *   - src/lib/env.ts
 * 
 * Run with: node --experimental-strip-types scripts/test-validation.ts
 */

// @ts-ignore - Node strip-types runtime requires .ts extension; tsc resolves it via allowImportingTsExtensions
import { isoTimestampWithOffsetSchema, bookAppointmentRequestSchema, rescheduleAppointmentRequestSchema, propertySearchRequestSchema, leadCaptureRequestSchema, chatRequestSchema } from '../src/lib/validation/api.ts';
// @ts-ignore - Node strip-types runtime requires .ts extension; tsc resolves it via allowImportingTsExtensions
import { getServerEnv } from '../src/lib/env.ts';

let passed = 0;
let failed = 0;

function getErrorMessage(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const msg = (error as { message: string }).message;
    try {
      const issues = JSON.parse(msg) as Array<{ message: string }>;
      return issues.map((i) => i.message).join('; ');
    } catch {
      return msg;
    }
  }
  return 'Validation failed';
}

function assertValid(label: string, input: string) {
  const r = isoTimestampWithOffsetSchema.safeParse(input);
  if (r.success) {
    console.log(`  ✅ PASS  ${label}`);
    passed++;
  } else {
    console.log(`  ❌ FAIL  ${label}`);
    console.log(`           Input: "${input}"`);
    console.log(`           Errors: ${getErrorMessage(r.error)}`);
    failed++;
  }
}

function assertInvalid(label: string, input: string) {
  const r = isoTimestampWithOffsetSchema.safeParse(input);
  if (!r.success) {
    console.log(`  ✅ PASS  ${label} → rejected: "${getErrorMessage(r.error)}"`);
    passed++;
  } else {
    console.log(`  ❌ FAIL  ${label}`);
    console.log(`           Input: "${input}" was expected to be INVALID but passed`);
    failed++;
  }
}

function assertBookingPair(label: string, start: string, end: string, expectValid: boolean) {
  const r = bookAppointmentRequestSchema.safeParse({
    embedToken: 'valid_agency_token_123',
    leadId: '123e4567-e89b-12d3-a456-426614174000',
    startTime: start,
    endTime: end,
  });
  if (r.success === expectValid) {
    console.log(`  ✅ PASS  ${label}`);
    passed++;
  } else {
    console.log(`  ❌ FAIL  ${label}`);
    console.log(`           start="${start}"  end="${end}"`);
    if (!r.success) console.log(`           Errors: ${getErrorMessage(r.error)}`);
    failed++;
  }
}

function assertReschedulePair(label: string, start: string, end: string, expectValid: boolean) {
  const r = rescheduleAppointmentRequestSchema.safeParse({
    embedToken: 'valid_agency_token_123',
    appointmentId: '123e4567-e89b-12d3-a456-426614174000',
    newStartTime: start,
    newEndTime: end,
  });
  if (r.success === expectValid) {
    console.log(`  ✅ PASS  ${label}`);
    passed++;
  } else {
    console.log(`  ❌ FAIL  ${label}`);
    console.log(`           newStartTime="${start}"  newEndTime="${end}"`);
    if (!r.success) console.log(`           Errors: ${getErrorMessage(r.error)}`);
    failed++;
  }
}

console.log('\n=== 1. VALID TIMESTAMPS (isoTimestampWithOffsetSchema) ===');
assertValid('UTC Z suffix',                         '2026-11-05T10:00:00Z');
assertValid('UTC Z with milliseconds',              '2026-11-05T10:00:00.000Z');
assertValid('UTC Z with microseconds (6 digits)',   '2026-11-05T10:00:00.123456Z');
assertValid('Positive offset +03:00',               '2026-11-05T10:00:00+03:00');
assertValid('Negative offset -05:00',               '2026-11-05T10:00:00-05:00');
assertValid('Positive offset +00:00',               '2026-11-05T10:00:00+00:00');
assertValid('Negative offset -00:00',               '2026-11-05T10:00:00-00:00');
assertValid('Max valid offset +23:59',              '2026-11-05T10:00:00+23:59');
assertValid('Max valid negative offset -23:59',     '2026-11-05T10:00:00-23:59');
assertValid('Half-hour offset +05:30 (India)',      '2026-11-05T10:00:00+05:30');
assertValid('Fractional seconds + offset',          '2026-11-05T10:00:00.500+03:00');
assertValid('Feb 29 on leap year (2024)',           '2024-02-29T10:00:00Z');
assertValid('Feb 28 on non-leap year (2026)',       '2026-02-28T10:00:00Z');
assertValid('End of day 23:59:59Z',                 '2026-11-05T23:59:59Z');
assertValid('Midnight 00:00:00Z',                   '2026-11-05T00:00:00Z');
assertValid('Hour 09 (leading zero)',               '2026-11-05T09:00:00Z');
assertValid('Dec 31 end of year',                   '2026-12-31T23:59:59Z');
assertValid('Jan 01 start of year',                 '2026-01-01T00:00:00Z');

console.log('\n=== 2. NAIVE / MALFORMED TIMESTAMPS (regex rejection) ===');
assertInvalid('Naive — no offset at all',           '2026-11-05T10:00:00');
assertInvalid('Space separator instead of T',       '2026-11-05 10:00:00Z');
assertInvalid('Date only (no time)',                '2026-11-05');
assertInvalid('Empty string',                       '');
assertInvalid('Arbitrary text',                     'not-a-timestamp');
assertInvalid('Missing seconds',                    '2026-11-05T10:00Z');
assertInvalid('Missing minutes and seconds',        '2026-11-05T10Z');

console.log('\n=== 3. INVALID OFFSET VALUES ===');
assertInvalid('Offset hour 25 (+25:00)',            '2026-11-05T10:00:00+25:00');
assertInvalid('Offset hour 24 (+24:00)',            '2026-11-05T10:00:00+24:00');
assertInvalid('Offset minute 60 (+03:60)',          '2026-11-05T10:00:00+03:60');
assertInvalid('Bare + sign without digits',         '2026-11-05T10:00:00+');
assertInvalid('Offset without colon (+0300)',       '2026-11-05T10:00:00+0300');

console.log('\n=== 4. INVALID TIME COMPONENTS ===');
assertInvalid('Hour 24 (T24:00:00)',                '2026-11-05T24:00:00Z');
assertInvalid('Hour 25',                            '2026-11-05T25:00:00Z');
assertInvalid('Minute 60',                          '2026-11-05T10:60:00Z');
assertInvalid('Second 60',                          '2026-11-05T10:00:60Z');

console.log('\n=== 5. INVALID CALENDAR DATES (calendar refine check) ===');
assertInvalid('Feb 30 (impossible date)',           '2026-02-30T10:00:00Z');
assertInvalid('Feb 29 non-leap year (2026)',        '2026-02-29T10:00:00Z');
assertInvalid('Feb 29 non-leap year (2025)',        '2025-02-29T10:00:00Z');
assertInvalid('Feb 29 non-leap year (2023)',        '2023-02-29T10:00:00Z');
assertInvalid('April 31 (30-day month)',            '2026-04-31T10:00:00Z');
assertInvalid('June 31 (30-day month)',             '2026-06-31T10:00:00Z');
assertInvalid('September 31 (30-day month)',        '2026-09-31T10:00:00Z');
assertInvalid('November 31 (30-day month)',         '2026-11-31T10:00:00Z');
assertInvalid('Month 13',                           '2026-13-05T10:00:00Z');
assertInvalid('Month 00',                           '2026-00-05T10:00:00Z');
assertInvalid('Day 00',                             '2026-11-00T10:00:00Z');

console.log('\n=== 6. LEAP YEAR CENTURY RULES ===');
assertValid('Year 2000 divisible by 400 (leap)',    '2000-02-29T10:00:00Z');
assertValid('Year 2004 divisible by 4 (leap)',      '2004-02-29T10:00:00Z');
assertInvalid('Year 1900 divisible by 100, not 400 (not leap)', '1900-02-29T10:00:00Z');
assertInvalid('Year 2100 divisible by 100, not 400 (not leap)', '2100-02-29T10:00:00Z');

console.log('\n=== 7. FRACTIONAL SECOND BOUNDARIES ===');
assertValid('1 fractional digit',                   '2026-11-05T10:00:00.1Z');
assertValid('3 fractional digits',                  '2026-11-05T10:00:00.123Z');
assertValid('6 fractional digits (max)',             '2026-11-05T10:00:00.123456Z');
assertInvalid('7 fractional digits (exceeds max)',   '2026-11-05T10:00:00.1234567Z');

console.log('\n=== 8. BOOKING TIME ORDER (actual bookAppointmentRequestSchema) ===');
assertBookingPair('End 1 hour after start',      '2026-11-05T10:00:00Z', '2026-11-05T11:00:00Z', true);
assertBookingPair('End 30 min after start',      '2026-11-05T10:00:00Z', '2026-11-05T10:30:00Z', true);
assertBookingPair('End same time as start',      '2026-11-05T10:00:00Z', '2026-11-05T10:00:00Z', false);
assertBookingPair('End before start',            '2026-11-05T11:00:00Z', '2026-11-05T10:00:00Z', false);
assertBookingPair('Cross-offset: 10:00+03:00 to 08:00Z (end 1h later)', '2026-11-05T10:00:00+03:00', '2026-11-05T08:00:00Z', true);
assertBookingPair('Cross-offset: 10:00+03:00 to 07:00Z (same instant)', '2026-11-05T10:00:00+03:00', '2026-11-05T07:00:00Z', false);

console.log('\n=== 9. RESCHEDULE TIME ORDER (actual rescheduleAppointmentRequestSchema) ===');
assertReschedulePair('New end 1h after new start', '2026-11-06T14:00:00+04:00', '2026-11-06T15:00:00+04:00', true);
assertReschedulePair('New end before new start',  '2026-11-06T15:00:00+04:00', '2026-11-06T14:00:00+04:00', false);

console.log('\n=== 10. PROPERTY SEARCH SCHEMA (with page/limit numbers) ===');
const searchResult = propertySearchRequestSchema.safeParse({
  embedToken: 'valid_agency_token_123',
  filters: {
    listingType: 'sale',
    city: 'Dubai',
    minPrice: 1000000,
    maxPrice: 2000000,
    currency: 'AED',
  },
});
if (searchResult.success) {
  console.log(`  ✅ PASS  Property search defaults applied: page=${searchResult.data.filters.page}, limit=${searchResult.data.filters.limit}`);
  passed++;
} else {
  console.log(`  ❌ FAIL  Property search schema failed: ${getErrorMessage(searchResult.error)}`);
  failed++;
}
for (const filters of [
  { minPrice: 1 },
  { maxPrice: 1, currency: 'ZZZ' },
]) {
  if (propertySearchRequestSchema.safeParse({ embedToken: 'valid_agency_token_123', filters }).success) {
    failed++;
    console.log('  ❌ FAIL  Monetary search accepted missing or invalid currency');
  } else {
    passed++;
  }
}
const currencyOnlyResult = propertySearchRequestSchema.safeParse({
  embedToken: 'valid_agency_token_123', filters: { currency: 'XAF' },
});
if (!currencyOnlyResult.success || currencyOnlyResult.data.filters.currency !== 'XAF') failed++;
else passed++;
const unpairedBudget = leadCaptureRequestSchema.safeParse({
  embedToken: 'valid_agency_token_123', phone: '+971501234567', budgetMax: 1000,
});
if (unpairedBudget.success) failed++;
else passed++;

console.log('\n=== 11. LEAD CAPTURE & CHAT SCHEMAS ===');
const leadResult = leadCaptureRequestSchema.safeParse({
  embedToken: 'valid_agency_token_123',
  phone: '+971501234567',
  email: 'client@example.com',
  intent: 'buy',
});
if (leadResult.success) {
  console.log(`  ✅ PASS  Lead capture schema validated: phone=${leadResult.data.phone}`);
  passed++;
} else {
  console.log(`  ❌ FAIL  Lead capture schema failed: ${getErrorMessage(leadResult.error)}`);
  failed++;
}

const chatResult = chatRequestSchema.safeParse({
  embedToken: 'valid_agency_token_123',
  sessionId: 'sess_abc123',
  message: 'Hello, I am looking for a 2-bedroom villa.',
});
if (chatResult.success) {
  console.log(`  ✅ PASS  Chat request schema validated: session=${chatResult.data.sessionId}`);
  passed++;
} else {
  console.log(`  ❌ FAIL  Chat request schema failed: ${getErrorMessage(chatResult.error)}`);
  failed++;
}

console.log('\n=== 12. ENVIRONMENT MODULE (actual getServerEnv) ===');
try {
  const env = getServerEnv();
  console.log(`  ✅ PASS  getServerEnv() parsed successfully without requiring optional credentials`);
  console.log(`           NODE_ENV=${env.NODE_ENV}, APP_URL=${env.APP_URL}, AI_MODEL=${env.AI_MODEL_NAME}, RATE_LIMIT=${env.RATE_LIMIT_PER_MINUTE}`);
  console.log(`           CENTRAL_REGISTRY_DATABASE_URL=${env.CENTRAL_REGISTRY_DATABASE_URL ?? '(optional/absent)'}`);
  console.log(`           TENANT_VAULT_ENCRYPTION_KEY=${env.TENANT_VAULT_ENCRYPTION_KEY ? '***' : '(optional/absent)'}`);
  passed++;
} catch (e: unknown) {
  console.log(`  ❌ FAIL  getServerEnv() threw error: ${getErrorMessage(e)}`);
  failed++;
}

// Client-side guard check
try {
  (globalThis as Record<string, unknown>).window = {};
  getServerEnv();
  console.log(`  ❌ FAIL  getServerEnv() should throw when window is defined`);
  failed++;
} catch (e: unknown) {
  const errMsg = e instanceof Error ? e.message : String(e);
  if (errMsg.includes('Security Violation')) {
    console.log(`  ✅ PASS  getServerEnv() strictly throws Security Violation when called in browser environment`);
    passed++;
  } else {
    console.log(`  ❌ FAIL  Unexpected error: ${errMsg}`);
    failed++;
  }
} finally {
  delete (globalThis as Record<string, unknown>).window;
}

const total = passed + failed;
console.log('\n' + '='.repeat(60));
console.log(`  Total Tests: ${total}  |  Passed: ${passed}  |  Failed: ${failed}`);
console.log('='.repeat(60));

if (failed > 0) {
  process.exit(1);
}
