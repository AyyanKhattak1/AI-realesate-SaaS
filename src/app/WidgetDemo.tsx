'use client';

import { useState, type CSSProperties } from 'react';
import Image from 'next/image';
import { ChatWidget } from '../components/widget/ChatWidget.tsx';
import { createDemoFetch } from './demo-api.ts';
import { DEMO_BRAND_THEMES, getDemoBrandTheme } from '../config/demo-themes.ts';
import type { PublicAgencySettings } from '../lib/validation/session.ts';

export function WidgetDemo({
  live = false,
  agencySettings,
}: {
  live?: boolean;
  agencySettings?: PublicAgencySettings;
}) {
  const [demoFetch] = useState(() => live ? undefined : createDemoFetch());
  const [themeId, setThemeId] = useState('northline');
  const baseTheme = getDemoBrandTheme(themeId);
  const theme = live && agencySettings ? {
    ...baseTheme,
    name: agencySettings.agency_name,
    assistantName: agencySettings.assistant_name,
    primaryColor: agencySettings.brand_color ?? baseTheme.primaryColor,
    accentColor: agencySettings.brand_color ?? baseTheme.accentColor,
    welcomeMessage: `${agencySettings.assistant_name} is here to help. What are you looking for?`,
    tagline: `${agencySettings.agency_name} property collection`,
    location: agencySettings.timezone,
  } : baseTheme;
  const themeStyle = {
    '--demo-ink': theme.inkColor,
    '--demo-muted': theme.mutedColor,
    '--demo-paper': theme.paperColor,
    '--demo-brass': theme.accentColor,
    '--demo-primary': theme.primaryColor,
    '--demo-font': theme.fontFamily,
    '--demo-display-font': theme.displayFont,
  } as CSSProperties;

  return (
    <main className={`demo-page theme-${theme.websiteStyle}`} data-theme={theme.id} style={themeStyle}>
      <nav className="demo-nav" aria-label="Demo navigation">
        <a className="demo-wordmark" href="#top"><span className="demo-glyph" aria-hidden="true">{theme.logoUrl ? <Image src={theme.logoUrl} alt="" width={27} height={27} unoptimized /> : theme.monogram}</span> {theme.name.toUpperCase()}</a>
        <span className="demo-nav-note">{theme.tagline}</span>
        <a className="demo-nav-contact" href="#assistant">Talk with {theme.assistantName}<span aria-hidden="true">↗</span></a>
      </nav>
      {!live && <section className="demo-theme-switcher" aria-label="Agency branding preview">
        <div><span className="demo-switcher-eyebrow">BRAND PREVIEW</span><p>See the website and assistant with a different agency identity.</p></div>
        <div className="demo-theme-options" role="group" aria-label="Choose a fictional agency theme">
          {DEMO_BRAND_THEMES.map((option) => <button key={option.id} type="button" className={option.id === theme.id ? 'is-selected' : ''} aria-pressed={option.id === theme.id} onClick={() => setThemeId(option.id)}>
            <span className="demo-theme-swatch" style={{ backgroundColor: option.primaryColor }} aria-hidden="true" />
            <span><strong>{option.name}</strong><small>{option.category}</small></span>
          </button>)}
        </div>
      </section>}
      <section className="demo-hero" id="top">
        <div className="demo-hero-copy">
          <p className="demo-kicker"><span /> {theme.category.toUpperCase()}</p>
          <h1>{theme.headline}<br /><em>{theme.headlineAccent}</em></h1>
          <p className="demo-lede">{theme.description}</p>
          <div className="demo-cta-row"><a className="demo-invite" href="#assistant">Explore homes with {theme.assistantName}</a><span className="demo-arrow" aria-hidden="true">↘</span></div>
          <p className="demo-preview-note">{live ? 'UqabAI demo inventory · sample listings clearly marked' : 'Local preview · responses are simulated'}</p>
        </div>
        <div className="demo-architecture" aria-hidden="true">
          <div className="demo-sun" /><div className="demo-arch demo-arch-one" /><div className="demo-arch demo-arch-two" />
          <div className="demo-stone demo-stone-one" /><div className="demo-stone demo-stone-two" />
          <div className="demo-arch-caption"><span>{theme.location}</span><span>PROPERTY COLLECTION</span></div>
        </div>
      </section>
      <section className="demo-discovery" aria-label="Property search invitation">
        <div><span className="demo-section-label">A BETTER WAY TO BEGIN</span><h2>Tell us what home<br />looks like to you.</h2></div>
        <p>Share a neighborhood, a budget, or simply how you want to live. {theme.assistantName} will search the agency’s verified catalog and help you compare your options.</p>
        <a href="#assistant">Start your search <span aria-hidden="true">↗</span></a>
      </section>
      <footer className="demo-footnote" aria-label="Preview details">
        <p><span>01</span> Thoughtful guidance, at your pace.</p>
        <p><span>02</span> One private conversation with {theme.name}.</p>
        <p className="demo-data-note">{live ? 'Demo database · sample property inventory' : 'Local interface preview · simulated responses'}</p>
      </footer>
      <div id="assistant">
        <ChatWidget brandingMode="demo" embedToken={live ? 'uqabai-demo-agency' : 'local_preview_token'} apiRoutePrefix={live ? '/api/demo' : '/api'} fetcher={demoFetch} requireInjectedFetcher={!live} sessionStorage={live ? undefined : null} enableContactCapture presentation={theme} dateLocale="en-GB" />
      </div>
    </main>
  );
}
