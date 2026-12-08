const FALLBACK_BRAND = '#176B65';
const DARK_INK = '#142522';

export interface WidgetTheme {
  brandColor: string;
  brandInk: string;
}

/** Accept a deliberately narrow color format so registry data can never become CSS. */
export function resolveWidgetTheme(value: string | null | undefined): WidgetTheme {
  const brandColor = value && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(value)
    ? value
    : FALLBACK_BRAND;
  const expanded = brandColor.length === 4
    ? brandColor.slice(1).split('').map((part) => `${part}${part}`).join('')
    : brandColor.slice(1);
  const channels = [0, 2, 4].map((offset) => parseInt(expanded.slice(offset, offset + 2), 16) / 255);
  const luminance = channels
    .map((channel) => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4)
    .reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0);
  const whiteContrast = 1.05 / (luminance + 0.05);

  return { brandColor, brandInk: whiteContrast >= 4.5 ? '#FFFFFF' : DARK_INK };
}

/** Only permit absolute HTTP(S) URLs; no data, javascript, or CSS URL values. */
export function resolveExternalHttpUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return !url.username && !url.password && (url.protocol === 'https:' || url.protocol === 'http:')
      ? url.toString()
      : null;
  } catch {
    return null;
  }
}

export function resolveLogoUrl(value: string | null | undefined): string | null {
  return resolveExternalHttpUrl(value);
}

const WEEK_ORDER = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const DAY_LABELS: Record<string, string> = {
  monday: 'Mon', tuesday: 'Tue', wednesday: 'Wed', thursday: 'Thu',
  friday: 'Fri', saturday: 'Sat', sunday: 'Sun',
};

export function summarizeOperatingHours(
  hours: Record<string, { start: string; end: string } | null> | null | undefined
): string[] {
  if (!hours) return [];
  return WEEK_ORDER.flatMap((day) => {
    const value = hours[day];
    return value ? [`${DAY_LABELS[day]} ${value.start}–${value.end}`] : [];
  });
}
