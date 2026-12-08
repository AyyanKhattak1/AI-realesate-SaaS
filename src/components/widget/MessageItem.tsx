'use client';

import type { WidgetMessage } from './types.ts';
import { createPropertyCardModels } from './property-card-model.ts';
import { PropertyCard } from './PropertyCard.tsx';
import { PropertyComparisonView } from './PropertyComparisonView.tsx';
import { formatViewingSlotLabel } from './viewing-slot-format.ts';
import { VerifiedPropertyCard } from './VerifiedPropertyCard.tsx';
import { InventoryFacetsView } from './InventoryFacetsView.tsx';
import { AgencyInformationView } from './AgencyInformationView.tsx';

interface MessageItemProps {
  message: WidgetMessage;
  agencyCurrency: string;
  dateLocale?: string;
  assistantMonogram: string;
  canRetry: boolean;
  onRetry: () => Promise<boolean>;
  onSelectViewingSlot: (slotId: string, label: string) => Promise<boolean>;
}

export function MessageItem({ message, agencyCurrency, dateLocale, assistantMonogram, canRetry, onRetry, onSelectViewingSlot }: MessageItemProps) {
  const isUser = message.role === 'user';
  const blocks = !isUser ? message.structuredResponse?.blocks ?? [] : [];
  const evidenceBlock = blocks.find((block) => block.type === 'property_cards');
  const inventoryBlock = blocks.find((block) => block.type === 'inventory_facets');
  const comparisonBlock = blocks.find((block) => block.type === 'property_comparison');
  const slotsBlock = blocks.find((block) => block.type === 'viewing_slots');
  const bookingBlock = blocks.find((block) => block.type === 'booking_status');
  const agencyBlock = blocks.find((block) => block.type === 'agency_information');
  const legacyPropertyCards = !message.structuredResponse && !message.legacyResponse && !isUser
    ? createPropertyCardModels(message.suggestedProperties, agencyCurrency)
    : [];
  return (
    <article className={`uqab-message-row ${isUser ? 'is-user' : 'is-assistant'}`}>
      {!isUser && <span className="uqab-message-mark" aria-hidden="true">{assistantMonogram}</span>}
      <div className="uqab-message-stack">
        <div className="uqab-message-bubble">
          {message.legacyResponse && <span className="uqab-legacy-response-note">Previous response; details have not been re-verified.</span>}
          <p>{message.content}</p>
          {message.status === 'sending' && <span className="uqab-delivery-state">Sending…</span>}
        </div>
        {evidenceBlock?.type === 'property_cards' && evidenceBlock.properties.map((property) => <VerifiedPropertyCard key={property.id} property={property} />)}
        {evidenceBlock?.type === 'property_cards' && evidenceBlock.partial && <p className="uqab-evidence-partial-note">These are verified listings from the results available for this search; the list may be partial.</p>}
        {legacyPropertyCards.map((property) => <PropertyCard key={property.id} property={property} />)}
        {comparisonBlock?.type === 'property_comparison' && <PropertyComparisonView comparison={comparisonBlock.comparison} />}
        {!message.structuredResponse && !message.legacyResponse && message.propertyComparison && <PropertyComparisonView comparison={message.propertyComparison} />}
        {inventoryBlock?.type === 'inventory_facets' && <InventoryFacetsView facets={inventoryBlock.facets} snapshotAt={inventoryBlock.snapshotAt} />}
        {agencyBlock?.type === 'agency_information' && <AgencyInformationView information={agencyBlock} />}
        {slotsBlock?.type === 'viewing_slots' && slotsBlock.slots.length > 0 && (
          <section className="uqab-viewing-slots" aria-label="Verified viewing times">
            <h3>Verified viewing times</h3>
            {slotsBlock.slots.map((slot) => {
              const label = formatViewingSlotLabel(slot, dateLocale);
              return (
                <button key={slot.id} type="button" onClick={() => void onSelectViewingSlot(slot.id, label)} aria-label={`Book viewing: ${label}`}>
                  {label}<span aria-hidden="true">›</span>
                </button>
              );
            })}
          </section>
        )}
        {bookingBlock?.type === 'booking_status' && <p className="uqab-appointment-confirmed" role="status">
          {bookingBlock.status === 'confirmed' ? 'Viewing confirmed by the appointment service.' :
            bookingBlock.status === 'pending' ? 'Booking is pending appointment-service confirmation.' :
              bookingBlock.status === 'failed' ? 'The appointment service did not complete this booking.' :
                bookingBlock.status === 'rescheduled' ? 'Viewing change confirmed by the appointment service.' :
                  bookingBlock.status === 'cancelled' ? 'Viewing cancellation confirmed by the appointment service.' :
                'The appointment service could not verify this booking.'}
        </p>}
        {!message.structuredResponse && !message.legacyResponse && message.appointmentConfirmed && <p className="uqab-appointment-confirmed" role="status">{message.appointmentConfirmationSource === 'local_demo' ? 'Demo only: viewing confirmation simulated.' : 'Viewing confirmed by the agency.'}</p>}
        {message.errorMessage && <p className="uqab-message-error">{message.errorMessage}</p>}
        {isUser && message.status === 'error' && canRetry && (
          <button className="uqab-retry-link" type="button" onClick={() => void onRetry()}>
            Retry this message
          </button>
        )}
      </div>
    </article>
  );
}
