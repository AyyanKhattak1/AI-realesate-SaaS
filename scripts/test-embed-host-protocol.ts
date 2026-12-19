import assert from 'node:assert/strict';
import {
  EMBED_PARENT_HANDSHAKE,
  EMBED_HANDSHAKE_ACCEPTED,
  EMBED_ORIGIN_ASSERTION_STATUS,
  parseEmbedHostSignal,
  sendEmbedParentHandshake,
} from '../src/lib/widget/embed-host-protocol.ts';

const expectedOrigin = 'https://assistant.example.test';
const expectedSource = {};
const message = (data: unknown, origin = expectedOrigin, source: unknown = expectedSource) => ({ data, origin, source });
const sentMessages: Array<{ message: string; targetOrigin: string }> = [];
assert.equal(EMBED_PARENT_HANDSHAKE, 'uqabai-widget-handshake');
assert.equal(sendEmbedParentHandshake({ postMessage: (posted, targetOrigin) => sentMessages.push({ message: posted, targetOrigin }) }, expectedOrigin), true);
assert.deepEqual(sentMessages, [{ message: 'uqabai-widget-handshake', targetOrigin: expectedOrigin }]);
assert.equal(sendEmbedParentHandshake(null, expectedOrigin), false);
assert.equal(sendEmbedParentHandshake({ postMessage: () => assert.fail('A target origin is required.') }, ''), false);

assert.deepEqual(
  parseEmbedHostSignal(message(EMBED_HANDSHAKE_ACCEPTED), expectedOrigin, expectedSource),
  { type: 'handshake-accepted' },
);
assert.deepEqual(
  parseEmbedHostSignal(message({ type: EMBED_ORIGIN_ASSERTION_STATUS, status: 'accepted' }), expectedOrigin, expectedSource),
  { type: 'origin-assertion', status: 'accepted' },
);
assert.deepEqual(
  parseEmbedHostSignal(message({ type: EMBED_ORIGIN_ASSERTION_STATUS, status: 'accepted', assertion: 'not-forwarded' }), expectedOrigin, expectedSource),
  { type: 'origin-assertion', status: 'accepted' },
);
assert.deepEqual(
  parseEmbedHostSignal(message({ type: EMBED_ORIGIN_ASSERTION_STATUS, status: 'failed' }), expectedOrigin, expectedSource),
  { type: 'origin-assertion', status: 'failed' },
);
assert.equal(parseEmbedHostSignal(message(EMBED_HANDSHAKE_ACCEPTED, 'https://attacker.example'), expectedOrigin, expectedSource), null);
assert.equal(parseEmbedHostSignal(message(EMBED_HANDSHAKE_ACCEPTED, expectedOrigin, {}), expectedOrigin, expectedSource), null);
assert.equal(parseEmbedHostSignal(message({ type: EMBED_ORIGIN_ASSERTION_STATUS, status: 'details' }), expectedOrigin, expectedSource), null);
assert.equal(parseEmbedHostSignal(message({ type: 'uqabai-widget-state', open: true }), expectedOrigin, expectedSource), null);

console.log('Embed host protocol passed: exact handshake, safe assertion states, origin/source checks, and unknown payload rejection.');
