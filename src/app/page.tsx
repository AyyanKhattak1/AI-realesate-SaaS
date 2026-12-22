import { ChatWidget } from '../components/widget/ChatWidget.tsx';
import { connection } from 'next/server';
import { getAgencyDeploymentTenantConfig, getServerEnv } from '../lib/env.ts';
import { extractPublicAgencySettings } from '../lib/validation/session.ts';
import { createProductionInfrastructure } from '../lib/runtime/production-runtime.ts';
import { SupabaseTenantAgencySettingsRepository } from '../modules/tenant/agency-settings-repository.ts';

import styles from './home.module.css';

export const instant = false;

export default async function Home() {
  await connection();
  try {
    const deployment = getAgencyDeploymentTenantConfig();
    const origin = new URL(getServerEnv().APP_URL).origin;
    const infrastructure = createProductionInfrastructure({ deploymentConfig: deployment });
    const resolution = await infrastructure.tenantResolver.resolveTenant({ embedToken: deployment.embedToken, origin });
    if (!resolution.success) throw new Error('deployment_tenant_unavailable');
    const client = await infrastructure.connectionFactory.getDatabaseClient(resolution.context);
    const settings = extractPublicAgencySettings(
      await new SupabaseTenantAgencySettingsRepository(client).getSettings(resolution.context),
    );

    return (
      <main className={styles.site} style={{ '--brand': settings.brand_color ?? '#9b7a42' } as React.CSSProperties}>
        <header className={styles.nav}>
          <a className={styles.brand} href="#top">{settings.agency_name}</a>
          <nav aria-label="Main navigation"><a href="#discover">Discover</a><a href="#about">About</a><a href="#contact">Contact</a></nav>
          <a className={styles.navCta} href="#discover">Explore homes <span aria-hidden="true">↗</span></a>
        </header>
        <section className={styles.hero} id="top">
          <div className={styles.heroCopy}>
            <p className={styles.eyebrow}>A more considered way to find home</p>
            <h1>Find a place<br />to <em>belong.</em></h1>
            <p className={styles.intro}>Thoughtful guidance, local knowledge, and a property search shaped around you.</p>
            <a className={styles.primary} href="#discover">Begin your search <span aria-hidden="true">→</span></a>
            <p className={styles.detail}>Speak with {settings.assistant_name} any time using the assistant below.</p>
          </div>
          <div className={styles.heroImage} role="img" aria-label="Sunlit contemporary home framed by a garden">
            <div className={styles.imageLabel}><span>01 / YOUR NEXT CHAPTER</span><span>Good places feel like yours.</span></div>
          </div>
          <div className={styles.heroFoot}><span>PROPERTY, WITH PERSPECTIVE</span><span>Scroll to discover ↓</span></div>
        </section>
        <section className={styles.discover} id="discover">
          <div><p className={styles.eyebrow}>Made around you</p><h2>Let’s find<br /><em>your place.</em></h2></div>
          <div className={styles.discoverCopy}>
            <p>Tell us what matters: the right neighbourhood, room to grow, or a shorter journey home. Our property assistant can search the agency’s live catalogue and help you explore what is available.</p>
            <p className={styles.catalogNote}>Ask the assistant for current listings, availability, and viewing options.</p>
            <a className={styles.textLink} href="#about">Get to know us <span aria-hidden="true">↗</span></a>
          </div>
        </section>
        <section className={styles.about} id="about">
          <div className={styles.aboutMark} aria-hidden="true">{settings.agency_name.slice(0, 1)}</div>
          <div><p className={styles.eyebrow}>A local perspective</p><h2>Home is more than<br />an address.</h2><p>We pair personal attention with clear, grounded advice—so every next step feels right for you.</p></div>
          <div className={styles.aboutAside}><span>HERE TO HELP</span><strong>{settings.assistant_name}</strong><p>Ask a question or tell us what you’re looking for. The assistant is ready when you are.</p></div>
        </section>
        <footer className={styles.footer} id="contact"><a className={styles.brand} href="#top">{settings.agency_name}</a><span>Find your place, at your pace.</span><a href="#top">Back to top ↑</a></footer>
        <ChatWidget embedToken={deployment.embedToken} brandingMode="server" enableContactCapture />
      </main>
    );
  } catch {
    console.error('agency_homepage_configuration_or_settings_unavailable');
    return <main className={styles.unavailable}><h1>We’re getting things ready.</h1><p>Please try again shortly or contact the agency directly.</p></main>;
  }
}
