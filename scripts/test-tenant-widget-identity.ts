import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ChatSessionController } from '../src/components/widget/hooks/chat-session-controller.ts';
import { getRequestOriginContext } from '../src/lib/security/cors.ts';
import { createWidgetOriginAssertion } from '../src/lib/security/widget-origin-assertion.ts';
import { CONTACT_CONSENT_NOTICE_VERSION } from '../src/lib/consent.ts';

const id = '11d72188-82c2-4abc-9c2a-3f5eb905d202';
const signingConfig = { activeKid: 'test', keys: { test: `utf8:${'k'.repeat(32)}` } };
const agencies = new Map([
  ['tenant-token-alpha', { agency_name: 'Alpha Estates', assistant_name: 'Alex', default_currency: 'GBP', timezone: 'Europe/London', operating_hours: {}, brand_color: '#123456', logo_url: null }],
  ['tenant-token-bravo', { agency_name: 'Bravo Homes', assistant_name: 'Bea', default_currency: 'EUR', timezone: 'Europe/Paris', operating_hours: {}, brand_color: '#654321', logo_url: null }],
]);

async function createWidgetSession(embedToken: string, tenantOrigin: string) {
  const sentHeaders: Headers[] = [];
  const controller = new ChatSessionController({
    embedToken,
    tenantOrigin,
    tenantOriginAssertion: createWidgetOriginAssertion(embedToken, tenantOrigin, signingConfig),
    sessionStorage: null,
    initializationSecretGenerator: () => 'A'.repeat(43),
    customFetch: (async (_input, init) => {
      sentHeaders.push(new Headers(init?.headers));
      if (String(_input).endsWith('/lead/capture')) {
        return Response.json({ success: true, data: { captured: true } });
      }
      const agency = agencies.get(embedToken);
      return Response.json({
        success: true,
        data: { sessionToken: 'server-session-token', sessionId: id, conversationId: id, agency },
      });
    }) as typeof fetch,
  });
  await controller.initSession();
  return { controller, state: controller.getState(), sentHeaders };
}

const alpha = await createWidgetSession('tenant-token-alpha', 'https://alpha.example');
const bravo = await createWidgetSession('tenant-token-bravo', 'https://bravo.example');
assert.equal(alpha.state.status, 'ready');
assert.equal(alpha.state.agency?.agency_name, 'Alpha Estates');
assert.equal(bravo.state.agency?.agency_name, 'Bravo Homes');
assert.notEqual(alpha.state.agency?.agency_name, bravo.state.agency?.agency_name);
assert.equal(alpha.sentHeaders[0]?.get('x-widget-origin'), 'https://alpha.example');
assert.equal(bravo.sentHeaders[0]?.get('x-widget-origin'), 'https://bravo.example');
assert.ok(alpha.sentHeaders[0]?.get('x-widget-origin-assertion'));
assert.notEqual(alpha.sentHeaders[0]?.get('x-widget-origin-assertion'), bravo.sentHeaders[0]?.get('x-widget-origin-assertion'));
assert.equal(await alpha.controller.captureContact({
  phone: '+44 7700 900000', preferredContactChannel: 'phone', consentToContact: true,
  noticeVersion: CONTACT_CONSENT_NOTICE_VERSION,
}), true);
assert.equal(alpha.sentHeaders[1]?.get('x-widget-origin'), 'https://alpha.example');
assert.ok(alpha.sentHeaders[1]?.get('x-widget-origin-assertion'));

const missingIdentityController = new ChatSessionController({
  embedToken: 'tenant-token-empty', sessionStorage: null,
  initializationSecretGenerator: () => 'A'.repeat(43),
  customFetch: (async () => Response.json({
    success: true,
    data: { sessionToken: 'server-session-token', sessionId: id, conversationId: id,
      agency: { ...agencies.get('tenant-token-alpha'), agency_name: ' ' } },
  })) as typeof fetch,
});
await missingIdentityController.initSession();
assert.equal(missingIdentityController.getState().status, 'error');
assert.equal(missingIdentityController.getState().agency, null);

const originContext = getRequestOriginContext(new Headers({
  origin: 'https://widget.example',
  'x-widget-origin': 'https://alpha.example',
  'x-widget-origin-assertion': createWidgetOriginAssertion('tenant-token-alpha', 'https://alpha.example', signingConfig),
}), 'tenant-token-alpha', signingConfig, Date.now(), 'https://widget.example');
assert.deepEqual(originContext, { responseOrigin: 'https://widget.example', tenantOrigin: 'https://alpha.example' });
assert.equal(getRequestOriginContext(new Headers({ origin: 'https://widget.example', 'x-widget-origin': 'https://alpha.example' }), 'tenant-token-alpha', signingConfig, Date.now(), 'https://widget.example'), null);
assert.equal(getRequestOriginContext(new Headers({ origin: 'https://widget.example', 'x-widget-origin': '', 'x-widget-origin-assertion': 'invalid' }), 'tenant-token-alpha', signingConfig, Date.now(), 'https://widget.example'), null);
assert.equal(getRequestOriginContext(new Headers({
  origin: 'https://widget.example',
  'x-widget-origin': 'https://alpha.example/path',
  'x-widget-origin-assertion': createWidgetOriginAssertion('tenant-token-alpha', 'https://alpha.example', signingConfig),
}), 'tenant-token-alpha', signingConfig, Date.now(), 'https://widget.example'), null);
assert.equal(getRequestOriginContext(new Headers({
  origin: 'https://widget.example',
  'x-widget-origin': 'https://alpha.example',
  'x-widget-origin-assertion': createWidgetOriginAssertion('tenant-token-bravo', 'https://alpha.example', signingConfig),
}), 'tenant-token-alpha', signingConfig, Date.now(), 'https://widget.example'), null);

const widgetSource = readFileSync(new URL('../src/components/widget/ChatWidget.tsx', import.meta.url), 'utf8');
assert.match(widgetSource, /brandingMode === 'demo' \? presentation : undefined/);
assert.match(widgetSource, /session\.agency\?\.agency_name/);
const contactSource = readFileSync(new URL('../src/components/widget/ContactCaptureForm.tsx', import.meta.url), 'utf8');
assert.match(contactSource, /Your details are sent securely to \{agencyName\}/);
assert.match(contactSource, /Receiving agency: \{agencyName\}/);
assert.match(contactSource, /demoMode\s*\?/);
const embedSource = readFileSync(new URL('../src/app/embed/[embedToken]/page.tsx', import.meta.url), 'utf8');
assert.match(embedSource, /embedTokenSchema\.safeParse/);
assert.doesNotMatch(embedSource, /referer/i);
assert.doesNotMatch(embedSource, /createWidgetOriginAssertion/);
assert.match(widgetSource, /event\.source !== window\.parent/);
assert.match(widgetSource, /event\.origin/);
assert.match(widgetSource, /\/api\/widget\/origin-assertion/);
assert.match(widgetSource, /autoInit: embedded \? false : autoInit/);
assert.ok(widgetSource.indexOf('configureTenantOrigin(canonicalOrigin, result.assertion)') < widgetSource.indexOf('await initSession()'), 'live session starts only after server verification');
const demoSource = readFileSync(new URL('../src/app/WidgetDemo.tsx', import.meta.url), 'utf8');
assert.match(demoSource, /brandingMode="demo"/);
assert.match(demoSource, /presentation=\{theme\}/);

console.log('Tenant widget identity tests passed: two server-returned identities, iframe origin binding, invalid-origin rejection, contact recipient copy, and demo isolation.');
