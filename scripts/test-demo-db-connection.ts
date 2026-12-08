import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TenantContext } from '../src/types/tenant.ts';

const require = createRequire(import.meta.url);
const { loadEnvConfig } = require('@next/env') as { loadEnvConfig: (directory: string, dev?: boolean) => unknown };
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
loadEnvConfig(projectRoot, true);

// Load application modules only after Next.js has populated process.env.
const { getDemoAgencyDatabaseConfig, getServerEnv } = await import('../src/lib/env.ts');
const { DemoPropertyService } = await import('../src/modules/demo/demo-property-service.ts');
const { DEMO_AGENCY_ID } = await import('../src/modules/demo/demo-agency-identity.ts');

const env = getServerEnv();
const config = getDemoAgencyDatabaseConfig();
if (!config) {
  console.log('SKIP: Demo database read was not run because DEMO_MODE_ENABLED is false.');
  process.exitCode = 0;
} else {
  const context: TenantContext = {
    agency: {
      id: DEMO_AGENCY_ID,
      slug: 'uqabai-demo-agency',
      name: 'UqabAI Demo Agency',
      verifiedDomains: [],
      status: 'active',
      rateLimitRpm: 60,
      monthlyMessageQuota: 0,
      currentMonthMessageCount: 0,
      timezone: 'Europe/Istanbul',
    },
    resolvedAt: new Date(),
  };

  assert.equal(env.DEMO_MODE_ENABLED, true);
  const result = await new DemoPropertyService(config).searchProperties(context, {
    embedToken: 'fixed-demo-identifier',
    filters: { page: 1, limit: 50 },
  });
  assert.ok(result.total > 0, 'hosted Demo Agency database should contain seeded demo properties');
  assert.ok(result.properties.every((property) => property.is_demo_sample), 'query must return demo-marked inventory only');
  console.log(`PASS: read ${result.total} demo sample property row(s) from the configured Demo Agency database.`);
}
