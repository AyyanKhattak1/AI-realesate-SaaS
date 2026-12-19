/**
 * Homepage Widget Routing & OpenRouter Removal Static Verification Test
 *
 * Verifies:
 * 1. ZERO references to OpenRouter exist across all src/ files.
 * 2. Production installs use a token-specific hosted embed route.
 * 3. The home page does not select a tenant from a deployment-wide token.
 * 4. The fixed demo remains isolated on /api/demo.
 */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

let passed = 0;
let failed = 0;

function test(name: string, fn: () => void): void {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`  ✗ ${name}`);
    console.error(`      ${message}`);
    failed++;
  }
}

function getAllFiles(dir: string, fileList: string[] = []): string[] {
  const files = readdirSync(dir);
  for (const file of files) {
    const filePath = join(dir, file);
    if (statSync(filePath).isDirectory()) {
      getAllFiles(filePath, fileList);
    } else if (/\.(ts|tsx|js|jsx|json)$/.test(file)) {
      fileList.push(filePath);
    }
  }
  return fileList;
}

console.log('\n── OpenRouter Removal & Widget Routing Verification ──');

test('Zero references to OpenRouter in src/', () => {
  const srcFiles = getAllFiles('src');
  const openRouterOccurrences: Array<{ file: string; line: number; text: string }> = [];

  for (const file of srcFiles) {
    const content = readFileSync(file, 'utf-8');
    const lines = content.split('\n');
    lines.forEach((line, index) => {
      if (/openrouter/i.test(line)) {
        openRouterOccurrences.push({ file, line: index + 1, text: line.trim() });
      }
    });
  }

  assert.strictEqual(
    openRouterOccurrences.length,
    0,
    `Found ${openRouterOccurrences.length} references to OpenRouter in src/: ${JSON.stringify(openRouterOccurrences, null, 2)}`
  );
});

test('src/app/page.tsx does not select the live tenant from deployment configuration', () => {
  const pageSource = readFileSync('src/app/page.tsx', 'utf-8');
  assert.ok(!pageSource.includes('TENANT_EMBED_TOKEN'));
  assert.ok(pageSource.includes('Agency assistants are installed with a tenant-specific embed URL'));
});

test('src/app/page.tsx fails closed in production outside explicit demo mode', () => {
  const pageSource = readFileSync('src/app/page.tsx', 'utf-8');
  assert.ok(
    pageSource.includes('demo-unavailable'),
    'page.tsx must render demo-unavailable in production'
  );
  assert.ok(
    pageSource.includes('isProduction'),
    'page.tsx must guard production mode'
  );
});

test('hosted embed validates its token and defers parent origin to a browser handshake', () => {
  const embedSource = readFileSync('src/app/embed/[embedToken]/page.tsx', 'utf-8');
  assert.ok(embedSource.includes('embedTokenSchema.safeParse(embedToken)'));
  assert.ok(!embedSource.includes('referer'));
  assert.ok(!embedSource.includes('createWidgetOriginAssertion'));
  assert.ok(embedSource.includes('embedded />'));
  const proxySource = readFileSync('src/proxy.ts', 'utf-8');
  assert.ok(proxySource.includes('Content-Security-Policy'));
  assert.ok(proxySource.includes('evaluateEmbedPolicy'));
  const policyGateSource = readFileSync('src/lib/security/embed-policy-gate.ts', 'utf-8');
  assert.ok(policyGateSource.includes('resolveEmbedPolicy'));
  assert.ok(policyGateSource.includes('tenantFrameAncestorSources'));
});

test('WidgetDemo stays on demo API and preview-only presentation mode', () => {
  const widgetDemoSource = readFileSync('src/app/WidgetDemo.tsx', 'utf-8');
  assert.ok(widgetDemoSource.includes('brandingMode="demo"'));
  assert.ok(widgetDemoSource.includes('apiRoutePrefix={live ? \'/api/demo\' : \'/api\'}'));
  assert.ok(!widgetDemoSource.includes('embedToken?: string'));
});

console.log(`\nResults: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
