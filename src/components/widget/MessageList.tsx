'use client';

import { useEffect, useRef } from 'react';
import type { WidgetMessage } from './types.ts';
import { MessageItem } from './MessageItem.tsx';

interface MessageListProps {
  assistantName: string;
  agencyName: string;
  agencyCurrency: string;
  dateLocale?: string;
  welcomeMessage?: string;
  assistantMonogram: string;
  messages: WidgetMessage[];
  canRetry: boolean;
  onRetry: () => Promise<boolean>;
  onSelectViewingSlot: (slotId: string, label: string) => Promise<boolean>;
}

export function MessageList({ assistantName, agencyName, agencyCurrency, dateLocale, welcomeMessage, assistantMonogram, messages, canRetry, onRetry, onSelectViewingSlot }: MessageListProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const atBottomRef = useRef(true);
  const previousCountRef = useRef(messages.length);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const newMessages = messages.length > previousCountRef.current;
    if (atBottomRef.current || newMessages && messages.at(-1)?.role === 'user') {
      element.scrollTo({ top: element.scrollHeight, behavior: 'smooth' });
    }
    previousCountRef.current = messages.length;
  }, [messages]);

  function updateScrollPosition() {
    const element = scrollRef.current;
    if (!element) return;
    atBottomRef.current = element.scrollHeight - element.scrollTop - element.clientHeight < 64;
  }

  return (
    <div className="uqab-message-scroll" ref={scrollRef} onScroll={updateScrollPosition} role="log" aria-label="Conversation" aria-live="polite" aria-relevant="additions text">
      <div className="uqab-conversation-date"><span>Today</span></div>
      <div className="uqab-welcome-card">
        <span className="uqab-welcome-spark" aria-hidden="true">✳</span>
        <p className="uqab-welcome-eyebrow">A more personal property search</p>
        <h2>Welcome to {agencyName}.</h2>
        <p>{welcomeMessage ?? `${assistantName} can help you take the next step. What are you looking for?`}</p>
      </div>
      <div className="uqab-message-thread">
        {messages.map((message, index) => (
          <MessageItem
            key={message.id}
            message={message}
            agencyCurrency={agencyCurrency}
            dateLocale={dateLocale}
            assistantMonogram={assistantMonogram}
            canRetry={canRetry && index === messages.length - 1}
            onRetry={onRetry}
            onSelectViewingSlot={onSelectViewingSlot}
          />
        ))}
      </div>
      <div className="uqab-scroll-anchor" aria-hidden="true" />
    </div>
  );
}
