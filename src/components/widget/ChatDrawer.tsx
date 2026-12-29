'use client';

import { useEffect, useRef, useState } from 'react';
import Image from 'next/image';
import type { PublicAgencySettings } from '../../lib/validation/session.ts';
import type { UseChatSessionReturn } from './types.ts';
import { resolveLogoUrl, summarizeOperatingHours } from './branding.ts';
import { ChatInput } from './ChatInput.tsx';
import { MessageList } from './MessageList.tsx';
import { ContactCaptureForm } from './ContactCaptureForm.tsx';
import type { DemoBrandTheme } from '../../config/demo-themes.ts';

interface ChatDrawerProps {
  session: UseChatSessionReturn;
  onClose: () => void;
  enableContactCapture?: boolean;
  demoMode?: boolean;
  presentation?: Pick<DemoBrandTheme, 'name' | 'logoUrl' | 'monogram' | 'assistantName' | 'welcomeMessage' | 'widgetStyle' | 'displayFont'>;
  dateLocale?: string;
}

function agencyName(agency: PublicAgencySettings | null): string {
  return agency?.agency_name || 'Your property team';
}

export function ChatDrawer({ session, onClose, enableContactCapture = true, presentation, demoMode = false, dateLocale }: ChatDrawerProps) {
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [contactFormOpen, setContactFormOpen] = useState(false);
  const agency = session.agency;
  const configuredAgencyName = presentation?.name ?? agency?.agency_name;
  const assistant = presentation?.assistantName ?? agency?.assistant_name ?? 'Property assistant';
  const agencyLabel = presentation?.name ?? agencyName(agency);
  const hours = summarizeOperatingHours(agency?.operating_hours);
  const logo = resolveLogoUrl(presentation?.logoUrl ?? agency?.logo_url);
  const initFailed = session.status === 'error' && session.messages.length === 0;

  useEffect(() => {
    inputRef.current?.focus();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  return (
    <section className={`uqab-drawer${presentation ? ` is-${presentation.widgetStyle}` : ''}`} role="dialog" aria-labelledby="uqab-drawer-title">
      <header className="uqab-drawer-header">
        <span className="uqab-brand-orbit" aria-hidden="true">
          {logo ? <Image src={logo} alt="" width={30} height={30} unoptimized /> : <span>{presentation?.monogram ?? 'U'}</span>}
        </span>
        <div className="uqab-drawer-identity">
          <h1 id="uqab-drawer-title">{assistant}</h1>
          <p>{agencyLabel}</p>
        </div>
        <span className="uqab-online-indicator"><i aria-hidden="true" />Property guidance</span>
        <button className="uqab-close" type="button" onClick={onClose} aria-label="Close chat">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
        </button>
      </header>

      {hours.length > 0 && (
        <details className="uqab-hours">
          <summary>Agency hours</summary>
          <span>{hours.join(' · ')}</span>
          {agency?.timezone && <span className="uqab-timezone">Times shown in {agency.timezone}</span>}
        </details>
      )}

      {!configuredAgencyName ? (
        <div className="uqab-system-note" role="status"><span className="uqab-spinner" />Loading agency details…</div>
      ) : <MessageList
        assistantName={assistant}
        agencyName={configuredAgencyName}
        agencyCurrency={agency?.default_currency || ''}
        dateLocale={dateLocale}
        welcomeMessage={`👋 Hello! Welcome to ${configuredAgencyName}!\n\nI'm your virtual property assistant. 🏡\n\nWhether you're looking to buy, rent, or explore properties, I'm here to help you find the right place!\n\nHow can I help you today? 😊`}
        assistantMonogram={presentation?.monogram ?? 'U'}
        messages={session.messages}
        canRetry={session.canRetry}
        onRetry={session.retryLastMessage}
        onSelectViewingSlot={(slotId, label) => session.sendMessage(`Please book the verified viewing time ${label}.`, slotId)}
        quickRepliesDisabled={!session.agency || session.isInitializing || session.isSending || session.canRetry || session.status !== 'ready'}
        onSelectQuickReply={session.sendMessage}
      />}

      {configuredAgencyName && session.messages.length === 0 && <div className="uqab-welcome-actions" aria-label="Suggested questions">
        {[
          '🏡 I\'m looking to buy a property',
          '🔑 I\'m looking to rent a property',
          '📅 I\'d like to arrange a viewing',
        ].map((suggestion) => <button key={suggestion} type="button" onClick={() => { if (!session.isSending && !session.canRetry) void session.sendMessage(suggestion); }} disabled={session.isInitializing || session.isSending || session.canRetry || session.status === 'expired'}>{suggestion}</button>)}
      </div>}

      {session.isInitializing && (
        <div className="uqab-system-note" role="status"><span className="uqab-spinner" />Connecting to {agencyLabel}…</div>
      )}
      {session.isSending && (
        <div className="uqab-system-note" role="status"><span className="uqab-typing"><i /><i /><i /></span>{assistant} is thinking</div>
      )}
      {session.status === 'expired' && (
        <div className="uqab-alert" role="status">Your session has expired. Retry your last message to safely reconnect.</div>
      )}
      {initFailed && (
        <div className="uqab-alert" role="alert">
          <span>{session.error?.message || 'The assistant is temporarily unavailable.'}</span>
          <button type="button" onClick={() => void session.initSession()}>Try again</button>
        </div>
      )}
      {session.status === 'error' && session.messages.length > 0 && (
        <p className="uqab-retry-hint" role="status">Your message is saved above. Retry it to continue.</p>
      )}

      <footer className="uqab-drawer-footer">
        {enableContactCapture && (contactFormOpen || session.viewingRequestProperty !== null) && <ContactCaptureForm
          agencyName={agencyLabel}
          purpose={session.viewingRequestProperty ? 'viewing_request' : 'general_enquiry'}
          propertyTitle={session.viewingRequestProperty?.title}
          demoMode={demoMode}
          session={session}
          onClose={() => { setContactFormOpen(false); session.dismissViewingRequest(); }}
        />}
        <ChatInput
          inputRef={inputRef}
          disabled={!session.agency || session.isInitializing || session.isSending || session.canRetry || session.status === 'expired'}
          onSubmit={session.sendMessage}
        />
        {enableContactCapture && <button className="uqab-contact-launch" type="button" onClick={() => setContactFormOpen(true)} disabled={!session.agency || session.isSending || session.viewingRequestProperty !== null}>
          Leave your details <span aria-hidden="true">↗</span>
        </button>}
        <p className="uqab-privacy-note"><span aria-hidden="true">⌑</span> A private conversation with {agencyLabel}</p>
      </footer>
    </section>
  );
}
