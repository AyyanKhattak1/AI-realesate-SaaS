import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolveLogoUrl, resolveWidgetTheme, summarizeOperatingHours } from '../src/components/widget/branding.ts';
import { selectLiveDemoMode } from '../src/app/demo-mode.ts';

assert.equal(selectLiveDemoMode('development', true), false, 'development always selects local preview');
assert.equal(selectLiveDemoMode('production', true), true, 'production demo mode selects live backend');
assert.equal(selectLiveDemoMode('production', false), false, 'production without demo mode selects local preview');

assert.deepEqual(resolveWidgetTheme('#176B65'), { brandColor: '#176B65', brandInk: '#FFFFFF' });
assert.deepEqual(resolveWidgetTheme('#fff'), { brandColor: '#fff', brandInk: '#142522' });
assert.equal(resolveWidgetTheme('red);background:url(https://evil.test)').brandColor, '#176B65');

assert.equal(resolveLogoUrl('https://cdn.example.com/logo.svg'), 'https://cdn.example.com/logo.svg');
assert.equal(resolveLogoUrl('javascript:alert(1)'), null);
assert.equal(resolveLogoUrl('data:image/svg+xml,<svg/>'), null);
assert.equal(resolveLogoUrl('https://user:pass@example.com/logo.png'), null);

assert.deepEqual(summarizeOperatingHours({
  monday: { start: '09:00', end: '18:00' },
  tuesday: null,
  sunday: { start: '10:00', end: '14:00' },
  unexpected: { start: 'bad', end: 'data' },
}), ['Mon 09:00–18:00', 'Sun 10:00–14:00']);
assert.deepEqual(summarizeOperatingHours({}), []);

const widgetStyles = readFileSync(new URL('../src/app/globals.css', import.meta.url), 'utf8');
const launcherOpenRule = widgetStyles.match(/\.uqab-launcher\.is-open\s*\{([^}]*)\}/)?.[1] ?? '';
assert.match(launcherOpenRule, /visibility:\s*hidden/);
assert.match(launcherOpenRule, /opacity:\s*0/);
assert.match(launcherOpenRule, /pointer-events:\s*none/);

const drawerSource = readFileSync(new URL('../src/components/widget/ChatDrawer.tsx', import.meta.url), 'utf8');
assert.match(drawerSource, /event\.key === 'Escape'/);
assert.match(drawerSource, /aria-label="Close chat"/);
assert.match(drawerSource, /enableContactCapture &&/);
const demoSource = readFileSync(new URL('../src/app/WidgetDemo.tsx', import.meta.url), 'utf8');
assert.match(demoSource, /apiRoutePrefix=\{live \? '\/api\/demo' : '\/api'\}/);
assert.match(demoSource, /brandingMode="demo"[\s\S]*enableContactCapture presentation=\{theme\}/);
assert.match(demoSource, /DEMO_BRAND_THEMES\.map\(\(option\)/);
assert.match(demoSource, /fetcher=\{demoFetch\} requireInjectedFetcher=\{!live\} sessionStorage=\{live \? undefined : null\}/);
assert.match(demoSource, /requireInjectedFetcher=\{!live\}/);
assert.match(demoSource, /apiRoutePrefix=\{live \? '\/api\/demo' : '\/api'\}/);
assert.match(demoSource, /setThemeId\(option\.id\)/);
assert.match(demoSource, /live \? 'uqabai-demo-agency' : 'local_preview_token'/);
const widgetSource = readFileSync(new URL('../src/components/widget/ChatWidget.tsx', import.meta.url), 'utf8');
assert.match(widgetSource, /customFetch: fetcher, sessionStorage/);
assert.match(widgetSource, /requireInjectedFetcher && !fetcher/);
assert.match(widgetSource, /Local demo preview requires its injected deterministic fetcher/);
const controllerSource = readFileSync(new URL('../src/components/widget/hooks/chat-session-controller.ts', import.meta.url), 'utf8');
assert.match(controllerSource, /#fetchFn = options\.customFetch/);
assert.match(controllerSource, /#storage\(\)[\s\S]*sessionStorage/);
const contactFormSource = readFileSync(new URL('../src/components/widget/ContactCaptureForm.tsx', import.meta.url), 'utf8');
assert.match(contactFormSource, /Your follow-up request has been saved for \$\{agencyName\}/);
assert.match(contactFormSource, /does not send automatic staff notifications/);
const pageSource = readFileSync(new URL('../src/app/page.tsx', import.meta.url), 'utf8');
assert.match(pageSource, /liveDemoEnabled/);
assert.match(pageSource, /isProduction && !liveDemoEnabled/);
assert.doesNotMatch(pageSource, /TENANT_EMBED_TOKEN/);
assert.match(widgetSource, /brandingMode === 'demo' \? presentation : undefined/);
assert.match(widgetSource, /postMessage\(\{ type: 'uqabai-widget-state', open \}, hostedParentOrigin\)/);
assert.match(widgetSource, /event\.source !== window\.parent/);
assert.match(widgetSource, /autoInit: embedded \? false : autoInit/);
const installDoc = readFileSync(new URL('../docs/AGENCY_WIDGET_INSTALLATION.md', import.meta.url), 'utf8');
assert.match(installDoc, /\/embed\/uqab_live_pk_REPLACE_WITH_THIS_AGENCY_TOKEN/);
assert.match(installDoc, /not a distributable JavaScript widget bundle/);

console.log('Widget branding and visibility tests passed');
