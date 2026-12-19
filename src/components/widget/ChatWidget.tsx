'use client';

import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import Image from 'next/image';
import { useChatSession } from './hooks/useChatSession.ts';
import { resolveLogoUrl, resolveWidgetTheme } from './branding.ts';
import { ChatDrawer } from './ChatDrawer.tsx';
import { useGreeting } from './hooks/useGreeting.ts';
import { ProactiveNotification } from './ProactiveNotification.tsx';
import type { DemoBrandTheme } from '../../config/demo-themes.ts';

export interface ChatWidgetProps {
  /** Public routing identifier. It is never treated as an authentication secret. */
  embedToken: string;
  /** Explicitly limits fictional presentation themes to preview/demo surfaces. */
  brandingMode?: 'server' | 'demo';
  /** Server-derived parent-site origin for hosted iframe installation. */
  tenantOrigin?: string;
  /** Server signature binding the parent-site origin to this public token. */
  tenantOriginAssertion?: string;
  /** Sends constrained open/closed resize events to the installing iframe host. */
  embedded?: boolean;
  apiBaseUrl?: string;
  apiRoutePrefix?: string;
  autoInit?: boolean;
  /** Injection point for isolated demos and tests; production embeds should omit it. */
  fetcher?: typeof fetch;
  /** Throws during render if a local preview is accidentally mounted without its deterministic fetcher. */
  requireInjectedFetcher?: boolean;
  /** Local preview sessions must not restore a live backend token from shared tab storage. */
  sessionStorage?: import('./types.ts').SessionTokenStorage | null;
  /** Hide contact capture when this runtime has no configured capture endpoint. */
  enableContactCapture?: boolean;
  /** Presentation-only identity for the fixed demo page. Never used for routing or data access. */
  presentation?: Pick<DemoBrandTheme, 'name' | 'logoUrl' | 'monogram' | 'primaryColor' | 'accentColor' | 'fontFamily' | 'displayFont' | 'assistantName' | 'welcomeMessage' | 'widgetStyle'>;
  dateLocale?: string;
}

export function ChatWidget({ embedToken, brandingMode = 'server', tenantOrigin, tenantOriginAssertion, embedded = false, apiBaseUrl, apiRoutePrefix, autoInit = true, fetcher, requireInjectedFetcher = false, sessionStorage, enableContactCapture = true, presentation, dateLocale }: ChatWidgetProps) {
  if (requireInjectedFetcher && !fetcher) {
    throw new Error('Local demo preview requires its injected deterministic fetcher.');
  }
  const session = useChatSession({ embedToken, tenantOrigin: embedded ? undefined : tenantOrigin, tenantOriginAssertion: embedded ? undefined : tenantOriginAssertion, apiBaseUrl, apiRoutePrefix, autoInit: embedded ? false : autoInit, customFetch: fetcher, sessionStorage });
  const configureTenantOrigin = session.configureTenantOrigin;
  const initSession = session.initSession;
  const activePresentation = brandingMode === 'demo' ? presentation : undefined;
  const [open, setOpen] = useState(false);
  const [hostedParentOrigin, setHostedParentOrigin] = useState<string | null>(null);
  const [originHandshake, setOriginHandshake] = useState<'pending' | 'ready' | 'failed'>(embedded ? 'pending' : 'ready');

  useGreeting({ session, open, embedToken, sessionStorage });

  const launcherRef = useRef<HTMLButtonElement>(null);
  const wasOpenRef = useRef(false);
  const theme = resolveWidgetTheme(activePresentation?.primaryColor ?? session.agency?.brand_color);
  const logoUrl = resolveLogoUrl(activePresentation?.logoUrl ?? session.agency?.logo_url);
  const style = {
    '--uqab-brand': theme.brandColor,
    '--uqab-brand-ink': theme.brandInk,
    '--uqab-accent': activePresentation?.accentColor ?? '#b88b55',
    '--uqab-widget-font': activePresentation?.fontFamily ?? 'Arial, Helvetica, sans-serif',
    '--uqab-display-font': activePresentation?.displayFont ?? "Georgia, 'Times New Roman', serif",
  } as CSSProperties;

  const close = useCallback(() => setOpen(false), []);
  const toggle = useCallback(() => setOpen((value) => !value), []);

  useEffect(() => {
    if (wasOpenRef.current && !open) launcherRef.current?.focus();
    wasOpenRef.current = open;
  }, [open]);

  useEffect(() => {
    if (embedded && hostedParentOrigin && window.parent !== window) {
      window.parent.postMessage({ type: 'uqabai-widget-state', open }, hostedParentOrigin);
    }
  }, [embedded, open, hostedParentOrigin]);

  useEffect(() => {
    if (!embedded) return;
    if (window.parent === window) {
      const failTimer = window.setTimeout(() => setOriginHandshake('failed'), 0);
      return () => window.clearTimeout(failTimer);
    }
    let completed = false;
    const timeout = window.setTimeout(() => {
      if (!completed) setOriginHandshake('failed');
    }, 10_000);
    const onParentMessage = async (event: MessageEvent<unknown>) => {
      if (completed || event.source !== window.parent || event.data !== 'uqabai-widget-handshake') return;
      const eventOrigin = event.origin;
      if (eventOrigin === 'null') {
        completed = true;
        setOriginHandshake('failed');
        return;
      }
      let canonicalOrigin: string;
      try {
        const parsedOrigin = new URL(eventOrigin);
        if ((parsedOrigin.protocol !== 'https:' && parsedOrigin.protocol !== 'http:') || parsedOrigin.origin !== eventOrigin || parsedOrigin.username || parsedOrigin.password) throw new Error('Invalid origin');
        canonicalOrigin = parsedOrigin.origin;
      } catch {
        completed = true;
        setOriginHandshake('failed');
        return;
      }

      completed = true;
      window.parent.postMessage('uqabai-widget-handshake-accepted', canonicalOrigin);
      const reportOriginAssertion = (status: 'accepted' | 'failed') => {
        window.parent.postMessage({ type: 'uqabai-widget-origin-assertion', status }, canonicalOrigin);
      };

      let assertion: string;
      try {
        const response = await fetch('/api/widget/origin-assertion', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ embedToken, parentOrigin: canonicalOrigin }),
          signal: AbortSignal.timeout(5_000),
        });
        const result: unknown = await response.json();
        if (!response.ok || !result || typeof result !== 'object' || !('success' in result) || result.success !== true || !('assertion' in result) || typeof result.assertion !== 'string' || result.assertion.length === 0 || result.assertion.length > 2048) {
          throw new Error('Parent origin was not verified.');
        }
        assertion = result.assertion;
      } catch {
        reportOriginAssertion('failed');
        setOriginHandshake('failed');
        return;
      }

      configureTenantOrigin(canonicalOrigin, assertion);
      setHostedParentOrigin(canonicalOrigin);
      setOriginHandshake('ready');
      reportOriginAssertion('accepted');
      await initSession();
    };
    window.addEventListener('message', onParentMessage);
    return () => {
      completed = true;
      window.clearTimeout(timeout);
      window.removeEventListener('message', onParentMessage);
    };
  }, [embedded, embedToken, configureTenantOrigin, initSession]);

  return (
    <div className="uqab-widget" style={style}>
      {!open && (
        <ProactiveNotification
          embedToken={embedToken}
          assistantName={activePresentation?.assistantName ?? session.agency?.assistant_name ?? 'our assistant'}
          agencyName={activePresentation?.name ?? session.agency?.agency_name}
          onOpen={() => setOpen(true)}
          sessionStorage={sessionStorage}
        />
      )}
      {open && embedded && originHandshake !== 'ready' && <section className="uqab-drawer" role="dialog" aria-modal="true" aria-label="Verify property assistant">
        <div className="uqab-system-note" role={originHandshake === 'failed' ? 'alert' : 'status'}>
          {originHandshake === 'failed' ? 'This website could not be verified for this property assistant. Reload the page or contact the agency.' : 'Verifying this website…'}
        </div>
      </section>}
      {open && (!embedded || originHandshake === 'ready') && <ChatDrawer session={session} onClose={close} enableContactCapture={enableContactCapture} presentation={activePresentation} demoMode={brandingMode === 'demo'} dateLocale={dateLocale} />}
      <button
        ref={launcherRef}
        className={`uqab-launcher ${open ? 'is-open' : ''}`}
        type="button"
        onClick={toggle}
        aria-label={open ? 'Close property assistant' : 'Open property assistant chat'}
        aria-expanded={open}
        aria-haspopup="dialog"
      >
        <span className="uqab-launcher-logo" aria-hidden="true">
          {logoUrl
            ? <Image src={logoUrl} alt="" width={30} height={30} unoptimized />
          : activePresentation ? <span className="uqab-monogram">{activePresentation.monogram}</span> : <svg viewBox="0 0 32 32"><path d="M5 14.5 16 5l11 9.5v12H5z" /><path d="M12 26v-8h8v8M10 14h12" /></svg>}
        </span>
        <span className="uqab-launcher-label">{open ? 'Close' : `Chat with ${activePresentation?.assistantName ?? session.agency?.assistant_name ?? 'our assistant'}`}</span>
        <span className="uqab-launcher-close" aria-hidden="true">×</span>
      </button>
    </div>
  );
}
