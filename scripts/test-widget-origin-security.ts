import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { ITenantResolver, TenantContext } from '../src/types/tenant.ts';
import { createWidgetOriginAssertionHandler } from '../src/lib/api/widget-origin-assertion-handler.ts';
import { tenantFrameAncestorSources } from '../src/lib/security/tenant-frame-policy.ts';
import { getRequestOriginContext } from '../src/lib/security/cors.ts';
import { verifyWidgetOriginAssertion } from '../src/lib/security/widget-origin-assertion.ts';

const embedTokenA = 'public-token-alpha';
const embedTokenB = 'public-token-bravo';
const widgetOrigin = 'https://widget.uqab.ai';
const parentA = 'https://agency-alpha.example';
const parentB = 'https://agency-bravo.example';
const attacker = 'https://attacker.example';
const signingConfig = { activeKid: 'test', keys: { test: `hex:${'12'.repeat(32)}` } };

const resolver: ITenantResolver = {
  async resolveTenant({ embedToken, origin }) {
    const allowed = embedToken === embedTokenA ? parentA : embedToken === embedTokenB ? parentB : null;
    if (allowed !== origin) return { success: false, code: 'DOMAIN_UNAUTHORIZED', message: 'No' };
    return { success: true, context: {} as TenantContext };
  },
};

const handler = createWidgetOriginAssertionHandler({
  tenantResolver: resolver,
  signingConfig,
  hostedWidgetOrigin: widgetOrigin,
  now: () => 1_800_000_000_000,
});

// Original attack reproduction: GET /embed/<token> with a forged Referer cannot
// mint a proof because the page no longer reads Referer or signs during render.
const embedPage = readFileSync(new URL('../src/app/embed/[embedToken]/page.tsx', import.meta.url), 'utf8');
assert.doesNotMatch(embedPage, /referer/i);
assert.doesNotMatch(embedPage, /createWidgetOriginAssertion/);

// Trying to continue the old attack through the issuer endpoint also fails:
// Referer is forged to the valid parent, but browser Origin is attacker-controlled.
const forgedRefererResponse = await handler(new Request(`${widgetOrigin}/api/widget/origin-assertion`, {
  method: 'POST',
  headers: { origin: attacker, referer: parentA, 'content-type': 'application/json' },
  body: JSON.stringify({ embedToken: embedTokenA, parentOrigin: parentA }),
}));
assert.equal(forgedRefererResponse.status, 403);
assert.equal('assertion' in await forgedRefererResponse.json(), false);

// A legitimate same-origin iframe request obtains an assertion only for a
// tenant-verified parent origin; a different tenant's domain is rejected.
const validResponse = await handler(new Request(`${widgetOrigin}/api/widget/origin-assertion`, {
  method: 'POST',
  headers: { origin: widgetOrigin, referer: attacker, 'content-type': 'application/json' },
  body: JSON.stringify({ embedToken: embedTokenA, parentOrigin: parentA }),
}));
assert.equal(validResponse.status, 200);
const validBody = await validResponse.json() as { assertion: string };
assert.equal(verifyWidgetOriginAssertion(validBody.assertion, embedTokenA, parentA, signingConfig, 1_800_000_000_000), true);

for (const parentOrigin of ['', 'null', attacker, parentB]) {
  const response = await handler(new Request(`${widgetOrigin}/api/widget/origin-assertion`, {
    method: 'POST', headers: { origin: widgetOrigin, 'content-type': 'application/json' },
    body: JSON.stringify({ embedToken: embedTokenA, parentOrigin }),
  }));
  assert.notEqual(response.status, 200, `unexpected assertion for ${parentOrigin}`);
}

// Even a valid proof cannot be replayed from an unrelated browser Origin.
assert.equal(getRequestOriginContext(new Headers({
  origin: attacker,
  'x-widget-origin': parentA,
  'x-widget-origin-assertion': validBody.assertion,
}), embedTokenA, signingConfig, 1_800_000_000_000, widgetOrigin), null);
assert.deepEqual(getRequestOriginContext(new Headers({
  origin: widgetOrigin,
  'x-widget-origin': parentA,
  'x-widget-origin-assertion': validBody.assertion,
}), embedTokenA, signingConfig, 1_800_000_000_000, widgetOrigin), {
  responseOrigin: widgetOrigin,
  tenantOrigin: parentA,
});
assert.equal(getRequestOriginContext(new Headers({
  origin: widgetOrigin,
  'x-widget-origin': parentA,
}), embedTokenA, signingConfig, 1_800_000_000_000, widgetOrigin), null);

// Frame policy lists only the resolved tenant's exact configured domains.
const sourcesA = tenantFrameAncestorSources([parentA]);
const sourcesB = tenantFrameAncestorSources([parentB]);
assert.ok(sourcesA?.includes(parentA));
assert.ok(!sourcesA?.includes(parentB));
assert.ok(sourcesB?.includes(parentB));
assert.ok(!sourcesB?.includes(parentA));
assert.equal(tenantFrameAncestorSources(['*.agency.example']), null, 'wildcard frame grants fail closed');
assert.equal(tenantFrameAncestorSources(['agency.example; frame-ancestors *']), null, 'CSP injection fails closed');

console.log('Widget origin security tests passed: forged Referer blocked, issuer token/domain bound, browser-origin replay blocked, and tenant CSP policies isolated.');
