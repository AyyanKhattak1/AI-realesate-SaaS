'use client';

import type { StructuredChatResponseBlock } from '../../types/chat-response.ts';

type AgencyInformation = Extract<StructuredChatResponseBlock, { type: 'agency_information' }>;

export function AgencyInformationView({ information }: { information: AgencyInformation }) {
  const days = Object.entries(information.operatingHours);
  return (
    <section className="uqab-agency-information" aria-label="Verified agency information">
      <h3>{information.agencyName}</h3>
      <p>Timezone: {information.timezone}</p>
      <p>Configured display currency: {information.defaultCurrency}</p>
      {days.length > 0 && <div><h4>Configured operating hours</h4><ul>{days.map(([day, hours]) => <li key={day}>{day}: {hours ? `${hours.start}–${hours.end}` : 'Closed'}</li>)}</ul></div>}
    </section>
  );
}
