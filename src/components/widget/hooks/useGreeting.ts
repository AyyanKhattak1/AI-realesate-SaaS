'use client';

import { useEffect, useRef } from 'react';
import type { UseChatSessionReturn, SessionTokenStorage } from '../types.ts';
import { PROACTIVE_GREETING_STORAGE_PREFIX } from '../../../lib/constants/greeting.ts';

export interface UseGreetingOptions {
  session: UseChatSessionReturn;
  open: boolean;
  embedToken: string;
  enabled?: boolean;
  sessionStorage?: SessionTokenStorage | null;
}

/**
 * Proactive AI Greeting Hook
 *
 * Automatically triggers Gemini's proactive greeting when a visitor opens the
 * chat widget for the first time in a new session.
 *
 * Invariants:
 * - Fires only when the drawer is open (`open === true`).
 * - Fires only once per session (`sessionStorage` flag check & persist).
 * - Never fires if messages already exist in the conversation.
 * - Re-arms if the initial attempt fails before completion.
 */
export function useGreeting({
  session,
  open,
  embedToken,
  enabled = true,
  sessionStorage,
}: UseGreetingOptions): void {
  const greetedRef = useRef(false);

  useEffect(() => {
    if (!enabled || !open) return;
    if (session.status !== 'ready') return;
    if (session.messages.length > 0) return;
    if (!session.conversationId) return;
    if (greetedRef.current) return;

    const storageKey = `${PROACTIVE_GREETING_STORAGE_PREFIX}:${encodeURIComponent(embedToken)}:${encodeURIComponent(session.conversationId)}`;
    const storage = sessionStorage !== undefined ? sessionStorage : (typeof window !== 'undefined' ? window.sessionStorage : null);

    try {
      if (storage?.getItem(storageKey)) {
        greetedRef.current = true;
        return;
      }
    } catch { /* ignore */ }

    greetedRef.current = true;
    try {
      storage?.setItem(storageKey, '1');
    } catch { /* ignore */ }

    session.sendGreeting().catch(() => {
      greetedRef.current = false;
      try {
        storage?.removeItem(storageKey);
      } catch { /* ignore */ }
    });
  }, [enabled, open, session.status, session.messages.length, session.conversationId, embedToken, session, sessionStorage]);
}
