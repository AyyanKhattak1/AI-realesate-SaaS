'use client';

import { useState, type FormEvent } from 'react';
import type { UseChatSessionReturn } from './types.ts';
import {
  CONTACT_CONSENT_NOTICE_TEXT,
  CONTACT_CONSENT_NOTICE_VERSION,
} from '../../lib/consent.ts';

interface ContactCaptureFormProps {
  agencyName: string;
  purpose?: 'general_enquiry' | 'viewing_request';
  propertyTitle?: string;
  demoMode?: boolean;
  session: UseChatSessionReturn;
  onClose: () => void;
}

export function ContactCaptureForm({ agencyName, purpose = 'general_enquiry', propertyTitle, demoMode = false, session, onClose }: ContactCaptureFormProps) {
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [channel, setChannel] = useState<'phone' | 'whatsapp' | 'email' | 'any'>('any');
  const [consented, setConsented] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (session.canRetryContactCapture) {
      await session.retryContactCapture();
      return;
    }
    if (!consented) return;
    await session.captureContact({
      purpose,
      ...(purpose === 'viewing_request' && session.viewingRequestProperty ? { propertySelector: session.viewingRequestProperty.id } : {}),
      phone,
      ...(fullName.trim() ? { fullName: fullName.trim() } : {}),
      ...(email.trim() ? { email: email.trim() } : {}),
      preferredContactChannel: channel,
      consentToContact: true,
      noticeVersion: CONTACT_CONSENT_NOTICE_VERSION,
    });
  }

  return (
    <section className="uqab-contact-panel" aria-labelledby="uqab-contact-title">
      {session.contactCaptureSucceeded ? (
        <div role="status">
          <h2 id="uqab-contact-title">Request saved</h2>
          <p>{purpose === 'viewing_request'
            ? `Your viewing request for ${propertyTitle ?? 'this property'} has been sent to ${agencyName}. The agency must confirm a time; the viewing is not booked yet.`
            : demoMode
            ? `Your follow-up request has been saved with your demo conversation for ${agencyName}. This demo does not send automatic staff notifications.`
            : `Your follow-up request has been saved for ${agencyName}. The assistant cannot confirm whether staff have been notified.`}</p>
          <button type="button" onClick={onClose}>Close</button>
        </div>
      ) : (
        <form onSubmit={(event) => void submit(event)}>
          <div className="uqab-contact-heading">
            <div><p className="uqab-contact-eyebrow">Optional next step</p><h2 id="uqab-contact-title">{purpose === 'viewing_request' ? 'Request a viewing' : 'Ask an agent to follow up'}</h2></div>
            <button type="button" className="uqab-contact-dismiss" onClick={onClose} aria-label="Close contact form">×</button>
          </div>
          <p className="uqab-contact-copy">Your details are sent securely to {agencyName}; they are not added to the AI conversation.</p>
          {purpose === 'viewing_request' && <p className="uqab-contact-copy">Property: <strong>{propertyTitle ?? 'Selected property'}</strong>. The agency will confirm whether a viewing time is available.</p>}
          <label>Full name<input required autoComplete="name" maxLength={200} value={fullName} onChange={(event) => setFullName(event.target.value)} disabled={session.isCapturingContact || session.canRetryContactCapture} /></label>
          <label>Email address<input required type="email" autoComplete="email" maxLength={255} value={email} onChange={(event) => setEmail(event.target.value)} disabled={session.isCapturingContact || session.canRetryContactCapture} /></label>
          <label>Phone number <span>(optional)</span><input type="tel" autoComplete="tel" minLength={phone.trim() ? 5 : undefined} maxLength={32} value={phone} onChange={(event) => setPhone(event.target.value)} disabled={session.isCapturingContact || session.canRetryContactCapture} /></label>
          <label>Preferred contact method
            <select value={channel} onChange={(event) => setChannel(event.target.value as typeof channel)} disabled={session.isCapturingContact || session.canRetryContactCapture}>
              <option value="any">Any method</option><option value="phone">Phone</option><option value="whatsapp">WhatsApp</option><option value="email">Email</option>
            </select>
          </label>
          <label className="uqab-consent-check">
            <input type="checkbox" checked={consented} onChange={(event) => setConsented(event.target.checked)} disabled={session.isCapturingContact || session.canRetryContactCapture} required />
            <span>{CONTACT_CONSENT_NOTICE_TEXT} Receiving agency: {agencyName}.</span>
          </label>
          {session.contactCaptureError && <p className="uqab-contact-error" role="alert">{session.contactCaptureError}</p>}
          <div className="uqab-contact-actions">
            <button type="button" className="uqab-contact-skip" onClick={onClose}>Skip for now</button>
            <button type="submit" disabled={session.isCapturingContact || (!session.canRetryContactCapture && !consented)}>
              {session.isCapturingContact ? 'Sending…' : session.canRetryContactCapture ? 'Retry request' : purpose === 'viewing_request' ? 'Send viewing request' : 'Send request'}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
