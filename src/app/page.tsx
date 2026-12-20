import { selectLiveDemoMode } from './demo-mode.ts';
import { extractPublicAgencySettings } from '../lib/validation/session.ts';
import { getDemoRuntime } from '../modules/demo/demo-runtime.ts';

export const instant = false;

export default async function Home() {
  const isProduction = process.env.NODE_ENV === 'production' || process.env.NODE_ENV !== 'development';
  const demoModeEnabled = process.env.DEMO_MODE_ENABLED === 'true';
  const liveDemoEnabled = selectLiveDemoMode(process.env.NODE_ENV, demoModeEnabled);

  // A deployment-level token can only identify one tenant. Production agencies
  // install their own /embed/<public-token> iframe instead.
  if (isProduction && !liveDemoEnabled) {
    return (
      <main className="demo-unavailable">
        <div style={{ maxWidth: '640px', margin: '4rem auto', padding: '2rem', textAlign: 'center' }}>
          <h2>UqabAI Property Assistant</h2>
          <p>
            Agency assistants are installed with a tenant-specific embed URL. This page does not select an agency.
          </p>
        </div>
      </main>
    );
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
