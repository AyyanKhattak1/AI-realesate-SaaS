import { selectLiveDemoMode } from './demo-mode.ts';
import { extractPublicAgencySettings } from '../lib/validation/session.ts';
import { getAgencyDeploymentDatabaseConfig, getAgencyDeploymentTenantConfig, getServerEnv } from '../lib/env.ts';
import { getDemoRuntime } from '../modules/demo/demo-runtime.ts';

export const instant = false;

export default async function Home() {
  const isProduction = process.env.NODE_ENV === 'production';
  const demoModeEnabled = process.env.DEMO_MODE_ENABLED === 'true';
  const liveDemoEnabled = selectLiveDemoMode(process.env.NODE_ENV, demoModeEnabled);

  if (isProduction) {
    try {
      const deployment = getAgencyDeploymentTenantConfig();
      getAgencyDeploymentDatabaseConfig();
      const appOrigin = new URL(getServerEnv().APP_URL).origin;
      const embedPath = `/embed/${encodeURIComponent(deployment.embedToken)}`;
      const assistantUrl = `${appOrigin}${embedPath}`;
      return (
        <main className="demo-unavailable">
          <div style={{ maxWidth: '760px', margin: '4rem auto', padding: '2rem', textAlign: 'center' }}>
            <h1>{deployment.name}</h1>
            <p>The assistant on this deployment is configured for this agency only.</p>
            <p><a href={embedPath}>Open the property assistant</a></p>
            <section aria-labelledby="installation-heading" style={{ marginTop: '2rem', textAlign: 'left' }}>
              <h2 id="installation-heading">Install on your website</h2>
              <p>Add this iframe to a page hosted on one of the verified domains configured for this deployment.</p>
              <pre style={{ overflowX: 'auto', padding: '1rem', background: '#f5f5f5' }}>
                <code>{`<iframe title="Property assistant" src="${assistantUrl}" style="position:fixed;right:0;bottom:0;width:360px;height:320px;border:0;z-index:2147482000"></iframe>`}</code>
              </pre>
            </section>
          </div>
        </main>
      );
    } catch {
      console.error('agency_deployment_home_configuration_invalid');
      return (
        <main className="demo-unavailable">
          <div style={{ maxWidth: '640px', margin: '4rem auto', padding: '2rem', textAlign: 'center' }}>
            <h1>UqabAI Property Assistant</h1>
            <p>This deployment is not configured for an agency assistant.</p>
          </div>
        </main>
      );
    }
  }

  // Local development and explicit demo mode retain the fictional brand preview.
  if (!liveDemoEnabled && process.env.NODE_ENV !== 'development') {
    return (
      <main className="demo-unavailable">
        The local widget preview is available in development mode only.
      </main>
    );
  }

  const { WidgetDemo } = await import('./WidgetDemo.tsx');
  const agencySettings = liveDemoEnabled
    ? extractPublicAgencySettings(await getDemoRuntime().getAgencySettings())
    : undefined;
  return <WidgetDemo live={liveDemoEnabled} agencySettings={agencySettings} />;
}
