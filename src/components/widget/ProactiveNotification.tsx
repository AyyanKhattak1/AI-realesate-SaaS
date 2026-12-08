'use client';

import { useEffect, useState, useCallback } from 'react';
import type { SessionTokenStorage } from './types.ts';
import { PROACTIVE_NOTIF_DISMISSED_STORAGE_PREFIX } from '../../lib/constants/greeting.ts';

export interface ProactiveNotificationProps {
  embedToken: string;
  assistantName: string;
  agencyName?: string;
  onOpen: () => void;
  delayMs?: number;
  sessionStorage?: SessionTokenStorage | null;
}

/**
 * Proactive Visitor Notification Bubble
 *
 * Appears near the chat launcher after page load to invite the visitor to start
 * a conversation with the agency's AI assistant.
 *
 * Features:
 * - Displays dynamically branded assistant invitation.
 * - Dismissable via an explicit close control (X).
 * - Persists dismissal per session in sessionStorage so it never reappears during the same visit.
 * - Clicking the invitation opens the assistant drawer.
 */
export function ProactiveNotification({
  embedToken,
  assistantName,
  agencyName,
  onOpen,
  delayMs = 2000,
  sessionStorage: customStorage,
}: ProactiveNotificationProps) {
  const [visible, setVisible] = useState(false);

  const storageKey = `${PROACTIVE_NOTIF_DISMISSED_STORAGE_PREFIX}:${encodeURIComponent(embedToken)}`;
  const [visibleStorageKey, setVisibleStorageKey] = useState<string | null>(null);

  const getStorage = useCallback((): SessionTokenStorage | null => {
    if (customStorage !== undefined) return customStorage;
    try {
      return typeof window !== 'undefined' ? window.sessionStorage : null;
    } catch {
      return null;
    }
  }, [customStorage]);

  useEffect(() => {
    const storage = getStorage();
    try {
      if (storage?.getItem(storageKey)) return;
    } catch { /* ignore */ }

    const timer = setTimeout(() => {
      setVisible(true);
      setVisibleStorageKey(storageKey);
    }, delayMs);

    return () => clearTimeout(timer);
  }, [storageKey, delayMs, getStorage]);

  const handleDismiss = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      setVisible(false);
      setVisibleStorageKey(null);
      try {
        getStorage()?.setItem(storageKey, '1');
      } catch { /* ignore */ }
    },
    [storageKey, getStorage]
  );

  const handleOpen = useCallback(() => {
    setVisible(false);
    setVisibleStorageKey(null);
    try {
      getStorage()?.setItem(storageKey, '1');
    } catch { /* ignore */ }
    onOpen();
  }, [storageKey, getStorage, onOpen]);

  if (!visible || visibleStorageKey !== storageKey) return null;

  return (
    <aside
      className="uqab-proactive-notif"
      role="complementary"
      aria-label={`Message from ${assistantName}`}
      onClick={handleOpen}
    >
      <div className="uqab-proactive-notif-header">
        <span className="uqab-proactive-notif-badge">
          {assistantName}
        </span>
        <button
          type="button"
          className="uqab-proactive-dismiss"
          onClick={handleDismiss}
          aria-label="Dismiss notification"
        >
          ×
        </button>
      </div>
      <p>
        Hi there! Looking for your next property{agencyName ? ` with ${agencyName}` : ''}? I&apos;m here to help you find the right match.
      </p>
      <button
        type="button"
        className="uqab-proactive-open"
        onClick={handleOpen}
      >
        Chat with {assistantName}
      </button>
    </aside>
  );
}
