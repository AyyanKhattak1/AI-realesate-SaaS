export const EMBED_PARENT_HANDSHAKE = 'uqabai-widget-handshake';
export const EMBED_HANDSHAKE_ACCEPTED = 'uqabai-widget-handshake-accepted';
export const EMBED_ORIGIN_ASSERTION_STATUS = 'uqabai-widget-origin-assertion';

export type EmbedHostSignal =
  | { type: 'handshake-accepted' }
  | { type: 'origin-assertion'; status: 'accepted' | 'failed' };

export interface EmbedHostMessageEvent {
  data: unknown;
  origin: string;
  source: unknown;
}

export interface EmbedHandshakeTarget {
  postMessage(message: string, targetOrigin: string): void;
}

/** Sends the existing handshake literal to one explicit deployment origin. */
export function sendEmbedParentHandshake(target: EmbedHandshakeTarget | null, targetOrigin: string): boolean {
  if (!target || !targetOrigin) return false;
  target.postMessage(EMBED_PARENT_HANDSHAKE, targetOrigin);
  return true;
}

/** Accepts only the handshake response or its non-sensitive status extension from the expected frame. */
export function parseEmbedHostSignal(
  event: EmbedHostMessageEvent,
  expectedOrigin: string,
  expectedSource: unknown,
): EmbedHostSignal | null {
  if (!expectedOrigin || event.origin !== expectedOrigin || event.source !== expectedSource) return null;

  if (event.data === EMBED_HANDSHAKE_ACCEPTED) return { type: 'handshake-accepted' };
  if (typeof event.data !== 'object' || event.data === null) return null;

  const message = event.data as Record<string, unknown>;
  if (message.type !== EMBED_ORIGIN_ASSERTION_STATUS ||
      (message.status !== 'accepted' && message.status !== 'failed')) return null;

  return { type: 'origin-assertion', status: message.status };
}
