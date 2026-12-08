import type { ViewingSlotSummary } from '../../types/api.ts';

/** Formats a confirmed viewing slot in the supplied UI locale and slot timezone. */
export function formatViewingSlotLabel(slot: ViewingSlotSummary, locale?: string): string {
  try {
    const start = new Date(slot.startTime);
    const end = new Date(slot.endTime);
    const date = new Intl.DateTimeFormat(locale, locale === 'en-GB'
      ? { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: slot.timeZone }
      : { dateStyle: 'medium', timeZone: slot.timeZone }).format(start);
    const times = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit', timeZone: slot.timeZone });
    return `${date}, ${times.format(start)}–${times.format(end)} (${slot.timeZone})`;
  } catch {
    return `${slot.startTime} – ${slot.endTime} (${slot.timeZone})`;
  }
}
