'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { embedTokenSchema } from '../../lib/validation/api.ts';
import {
  parseEmbedHostSignal,
  sendEmbedParentHandshake,
} from '../../lib/widget/embed-host-protocol.ts';
import styles from './embed-test.module.css';

type FrameStatus = 'idle' | 'loading' | 'loaded' | 'failed';
type HandshakeStatus = 'idle' | 'waiting' | 'accepted' | 'failed';
type AssertionStatus = 'idle' | 'waiting' | 'accepted' | 'failed' | 'unreported';

const PROPERTY_PREVIEWS = [
  { area: 'Riverside · illustrative', name: 'The Tidehouse', detail: 'Two bedrooms · sample layout', price: 'Example price £485,000', art: 'waterfront' },
  { area: 'Old quarter · illustrative', name: 'Morrow House', detail: 'Courtyard home · sample layout', price: 'Example price £720,000', art: 'courtyard' },
  { area: 'Park edge · illustrative', name: 'Juniper Court', detail: 'Three bedrooms · sample layout', price: 'Example price £610,000', art: 'garden' },
] as const;

export default function EmbedTestPage() {
  const [draftToken, setDraftToken] = useState('');
  const [activeToken, setActiveToken] = useState<string | null>(null);
  const [deploymentOrigin] = useState(() => typeof window === 'undefined' ? null : window.location.origin);
  const [frameVersion, setFrameVersion] = useState(0);
  const [frameStatus, setFrameStatus] = useState<FrameStatus>('idle');
  const [handshakeStatus, setHandshakeStatus] = useState<HandshakeStatus>('idle');
  const [assertionStatus, setAssertionStatus] = useState<AssertionStatus>('idle');
  const [errorMessage, setErrorMessage] = useState('');
  const frameRef = useRef<HTMLIFrameElement>(null);
  const frameErrorRef = useRef(false);

  const embedUrl = activeToken && deploymentOrigin
    ? new URL(`/embed/${encodeURIComponent(activeToken)}`, deploymentOrigin).toString()
    : null;

  useEffect(() => {
    const frame = frameRef.current;
    const frameWindow = frame?.contentWindow;
    if (!activeToken || !frame || !frameWindow || !deploymentOrigin) return;

    frameErrorRef.current = false;
    let handshakeAccepted = false;
    let handshakeFailed = false;
    const timers: { retry?: number; handshake?: number } = {};
    let assertionTimer: number | undefined;
    let disposed = false;

    const stopHandshakeRetries = () => {
      if (timers.retry !== undefined) window.clearInterval(timers.retry);
      if (timers.handshake !== undefined) window.clearTimeout(timers.handshake);
    };

    const sendHandshake = () => {
      if (disposed || handshakeFailed || frameErrorRef.current) return;
      sendEmbedParentHandshake(frameWindow, deploymentOrigin);
    };

    const onFrameLoad = () => {
      setFrameStatus('loaded');
      sendHandshake();
    };

    const onMessage = (event: MessageEvent<unknown>) => {
      if (disposed || handshakeFailed || frameErrorRef.current) return;
      const signal = parseEmbedHostSignal(event, deploymentOrigin, frameWindow);
      if (!signal) return;

      if (signal.type === 'handshake-accepted') {
        if (handshakeAccepted) return;
        handshakeAccepted = true;
        stopHandshakeRetries();
        setHandshakeStatus('accepted');
        setAssertionStatus('waiting');
        assertionTimer = window.setTimeout(() => {
          setAssertionStatus((current) => current === 'waiting' ? 'unreported' : current);
        }, 8_000);
        return;
      }

      if (!handshakeAccepted) return;
      if (assertionTimer !== undefined) window.clearTimeout(assertionTimer);
      setAssertionStatus(signal.status);
    };

    window.addEventListener('message', onMessage);
    frame.addEventListener('load', onFrameLoad);
    setHandshakeStatus('waiting');
    setAssertionStatus('idle');
    timers.retry = window.setInterval(sendHandshake, 300);
    timers.handshake = window.setTimeout(() => {
      if (handshakeAccepted || disposed || frameErrorRef.current) return;
      handshakeFailed = true;
      stopHandshakeRetries();
      setHandshakeStatus('failed');
      setErrorMessage('The assistant did not acknowledge the handshake within 10 seconds. Check that this page origin is verified for Agency A and that the token is current, then reload the widget.');
    }, 10_000);

    // Listen first, then send. Retries cover a frame that has not finished loading yet.
    sendHandshake();

    return () => {
      disposed = true;
      stopHandshakeRetries();
      if (assertionTimer !== undefined) window.clearTimeout(assertionTimer);
      window.removeEventListener('message', onMessage);
      frame.removeEventListener('load', onFrameLoad);
    };
  }, [activeToken, deploymentOrigin, frameVersion]);

  const resetDiagnostics = () => {
    setFrameStatus('loading');
    setHandshakeStatus('waiting');
    setAssertionStatus('idle');
    setErrorMessage('');
  };

  const loadAssistant = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const parsed = embedTokenSchema.safeParse(draftToken);
    if (!parsed.success) {
      setActiveToken(null);
      setFrameStatus('idle');
      setHandshakeStatus('idle');
      setAssertionStatus('idle');
      setErrorMessage('Enter the Agency A embed token (8–128 characters).');
      return;
    }
    if (!deploymentOrigin) {
      setErrorMessage('The current deployment origin could not be read. Refresh this page and try again.');
      return;
    }

    setDraftToken(parsed.data);
    setActiveToken(parsed.data);
    setFrameVersion((version) => version + 1);
    resetDiagnostics();
  };

  const reloadAssistant = () => {
    if (!activeToken) return;
    setFrameVersion((version) => version + 1);
    resetDiagnostics();
  };

  const clearTest = () => {
    frameErrorRef.current = false;
    setDraftToken('');
    setActiveToken(null);
    setFrameVersion((version) => version + 1);
    setFrameStatus('idle');
    setHandshakeStatus('idle');
    setAssertionStatus('idle');
    setErrorMessage('');
  };

  const failFrame = () => {
    frameErrorRef.current = true;
    setFrameStatus('failed');
    setHandshakeStatus('failed');
    setAssertionStatus('idle');
    setErrorMessage('The assistant frame could not be loaded. Check the deployment URL and try reloading the widget.');
  };

  const frameLabel = {
    idle: 'Not loaded',
    loading: 'Loading',
    loaded: 'Loaded',
    failed: 'Could not load',
  } satisfies Record<FrameStatus, string>;
  const handshakeLabel = {
    idle: 'Waiting for a token',
    waiting: 'Waiting for the assistant',
    accepted: 'Accepted',
    failed: 'Not accepted',
  } satisfies Record<HandshakeStatus, string>;
  const assertionLabel = {
    idle: activeToken ? 'Waiting for handshake' : 'Not started',
    waiting: 'Checking the parent origin',
    accepted: 'Verified by the assistant',
    failed: 'Not verified',
    unreported: 'No result received',
  } satisfies Record<AssertionStatus, string>;

  return (
    <main className={styles.page}>
      <header className={styles.topbar}>
        <a className={styles.wordmark} href="#top" aria-label="UqabAI property assistant demo home">
          <span className={styles.mark} aria-hidden="true">U</span>
          <span>UQABAI <i>PROPERTY ASSISTANT</i></span>
        </a>
        <span className={styles.topbarNote}><span aria-hidden="true" /> Staging widget test</span>
      </header>

      <div id="top" className={styles.content}>
        <section className={styles.intro} aria-labelledby="page-title">
          <div>
            <p className={styles.eyebrow}>A LIVE, TENANT-SPECIFIC EMBED</p>
            <h1 id="page-title">UqabAI — Property Assistant Demo</h1>
            <p className={styles.introCopy}>This page simulates a real estate agency website. Load Agency A’s hosted assistant below and try the same conversation a visitor would see.</p>
          </div>
          <div className={styles.introNote}>
            <span className={styles.noteIcon} aria-hidden="true">↗</span>
            <p>The assistant resolves Agency A from its own public token. This page never reads or displays the agency’s private listing data.</p>
          </div>
        </section>

        <section className={styles.connectCard} aria-labelledby="connect-title">
          <div className={styles.connectHeading}>
            <span className={styles.stepMark}>CONNECT</span>
            <div>
              <h2 id="connect-title">Load the Agency A assistant</h2>
              <p>Paste the token issued for Agency A. It stays in this page’s memory and is cleared when you reset the test.</p>
            </div>
          </div>
          <form className={styles.tokenForm} onSubmit={loadAssistant}>
            <label className={styles.tokenField}>
              <span>Agency A embed token</span>
              <input
                type="password"
                value={draftToken}
                onChange={(event) => setDraftToken(event.target.value)}
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                placeholder="Paste token here"
                aria-describedby="token-help"
              />
            </label>
            <button className={styles.loadButton} type="submit">Load assistant <span aria-hidden="true">→</span></button>
            <button className={styles.secondaryButton} type="button" onClick={reloadAssistant} disabled={!activeToken}>Reload widget</button>
            <button className={styles.clearButton} type="button" onClick={clearTest}>Clear and reset</button>
          </form>
          <p id="token-help" className={styles.tokenHelp}>The embed token stays in this page’s memory and is not saved. It is sent only to the current deployment’s hosted embed route.</p>
          {errorMessage && <p className={styles.errorMessage} role="alert">{errorMessage}</p>}
        </section>

        <section className={styles.agencySite} aria-label="Simulated real estate agency website">
          <div className={styles.siteTopline}>
            <span>A SAMPLE AGENCY WEBSITE</span>
            <span>Design preview · fictional content</span>
          </div>
          <header className={styles.siteNav}>
            <a href="#properties" className={styles.agencyBrand}>
              <span className={styles.agencyGlyph} aria-hidden="true">H</span>
              <span>Hearth <i>&</i> Haven<small>HOMES WITH A SENSE OF PLACE</small></span>
            </a>
            <nav aria-label="Sample agency navigation">
              <a href="#properties">Properties</a>
              <a href="#approach">Our approach</a>
              <a href="#contact">Contact</a>
            </nav>
            <a className={styles.siteContact} href="#contact">Find a home <span aria-hidden="true">↗</span></a>
          </header>

          <section className={styles.siteHero}>
            <div className={styles.heroCopy}>
              <p className={styles.heroEyebrow}><span /> THE GOOD PLACE TO BEGIN</p>
              <h2>Room for the life<br />you <em>have in mind.</em></h2>
              <p>A considered collection of homes, brought together for the way you want to live.</p>
              <a href="#properties">Explore the collection <span aria-hidden="true">↓</span></a>
            </div>
            <div className={styles.heroDrawing} aria-hidden="true">
              <div className={styles.drawingSun} />
              <div className={styles.drawingHill} />
              <div className={styles.drawingHouse}>
                <span /><span /><span /><span />
              </div>
              <div className={styles.drawingCaption}>A HOME FOR EVERY SEASON</div>
            </div>
            <span className={styles.heroIndex}>H / 01</span>
          </section>

          <div className={styles.collectionIntro} id="properties">
            <div><p className={styles.sectionEyebrow}>THE COLLECTION <span>—</span> SAMPLE ONLY</p><h2>Find your kind of place.</h2></div>
            <p>Illustrative property cards show the agency-site layout. They are not Agency A listings or verified availability.</p>
          </div>

          <div className={styles.siteBody}>
            <div className={styles.propertyGrid}>
              {PROPERTY_PREVIEWS.map((property) => (
                <article className={styles.propertyCard} key={property.name}>
                  <div className={`${styles.propertyArt} ${styles[property.art]}`} aria-hidden="true">
                    <span className={styles.artLabel}>ILLUSTRATIVE</span>
                    <span className={styles.artNumber}>H / {PROPERTY_PREVIEWS.indexOf(property) + 1}</span>
                  </div>
                  <div className={styles.propertyDetails}>
                    <p>{property.area}</p>
                    <h3>{property.name}</h3>
                    <span>{property.detail}</span>
                    <strong>{property.price}</strong>
                  </div>
                </article>
              ))}
              <section className={styles.contactStrip} id="contact">
                <span className={styles.contactSymbol} aria-hidden="true">✳</span>
                <div><p>GOOD HOMES START WITH A GOOD QUESTION</p><h3>Tell us what matters to you.</h3></div>
                <a href="#assistant-frame">Ask the assistant <span aria-hidden="true">→</span></a>
              </section>
            </div>

            <aside className={styles.assistantColumn} id="assistant-frame" aria-label="Agency A property assistant test">
              <div className={styles.assistantHeading}>
                <div><span className={styles.assistantEyebrow}>YOUR PROPERTY GUIDE</span><h2>Good questions,<br />better home searches.</h2></div>
                <span className={styles.assistantMark} aria-hidden="true">U</span>
              </div>
              <p className={styles.assistantBlurb}>Open the assistant and ask about homes, neighborhoods, or what to do next. Responses come from Agency A’s verified catalog.</p>

              <div className={styles.diagnostics} aria-live="polite" aria-label="Embed diagnostics">
                <div className={styles.diagnosticRow}><span className={`${styles.statusDot} ${styles[`status${frameStatus}`]}`} /><span>Iframe loaded</span><strong>{frameLabel[frameStatus]}</strong></div>
                <div className={styles.diagnosticRow}><span className={`${styles.statusDot} ${styles[`status${handshakeStatus}`]}`} /><span>Parent handshake</span><strong>{handshakeLabel[handshakeStatus]}</strong></div>
                <div className={styles.diagnosticRow}><span className={`${styles.statusDot} ${styles[`status${assertionStatus}`]}`} /><span>Origin assertion</span><strong>{assertionLabel[assertionStatus]}</strong></div>
              </div>

              <div className={styles.widgetFrame}>
                {!activeToken && (
                  <div className={styles.framePlaceholder}>
                    <span className={styles.placeholderMark} aria-hidden="true">U</span>
                    <strong>Your assistant will appear here</strong>
                    <span>Enter the Agency A token above to begin.</span>
                  </div>
                )}
                {activeToken && embedUrl && (
                  <>
                    {!['loaded', 'failed'].includes(frameStatus) && <div className={styles.frameLoading} role="status">Loading the Agency A assistant<span aria-hidden="true">…</span></div>}
                    <iframe
                      key={frameVersion}
                      ref={frameRef}
                      className={styles.widgetIframe}
                      src={embedUrl}
                      title="Agency A property assistant"
                      referrerPolicy="no-referrer"
                      loading="eager"
                      onLoad={() => setFrameStatus('loaded')}
                      onError={failFrame}
                    />
                  </>
                )}
              </div>
              {handshakeStatus === 'failed' && <p className={styles.frameError} role="alert">The page origin may not be registered for this tenant, the embed may be blocked by its frame policy, or the token may be invalid.</p>}
              <p className={styles.frameFootnote}>The origin assertion is checked by the assistant inside its frame. Only a pass/fail status is shared with this page; the signed assertion is never exposed here.</p>
            </aside>
          </div>

          <footer className={styles.siteFooter} id="approach">
            <span>HEARTH & HAVEN <i>·</i> A FICTIONAL SITE PREVIEW</span>
            <span>Property details in this layout are illustrative, not live inventory.</span>
          </footer>
        </section>
        <footer className={styles.pageFooter}><span>UQABAI / EMBED TEST</span><span>The assistant remains tenant-scoped and server-verified.</span></footer>
      </div>
    </main>
  );
}
