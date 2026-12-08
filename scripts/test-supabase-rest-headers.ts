import assert from 'node:assert/strict';
import { createSupabaseRestHeaders } from '../src/lib/supabase-rest-headers.ts';

const legacyJwt = `eyJ${'a'.repeat(48)}`;
const legacyHeaders = createSupabaseRestHeaders(legacyJwt, { Accept: 'application/json' });
assert.equal(legacyHeaders.get('apikey'), legacyJwt);
assert.equal(legacyHeaders.get('authorization'), `Bearer ${legacyJwt}`);
assert.equal(legacyHeaders.get('accept'), 'application/json');

const secretKey = 'sb_secret_test-key';
const secretHeaders = createSupabaseRestHeaders(secretKey, {
  Accept: 'application/json',
  Authorization: 'Bearer must-be-removed',
});
assert.equal(secretHeaders.get('apikey'), secretKey);
assert.equal(secretHeaders.has('authorization'), false, 'new-format secret keys must not be sent as bearer tokens');
assert.equal(secretHeaders.get('accept'), 'application/json');

console.log('Supabase REST authentication header tests passed (2 cases).');
