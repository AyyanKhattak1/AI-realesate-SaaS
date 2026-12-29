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
  quickRepliesDisabled: boolean;
  onSelectQuickReply: (message: string) => Promise<boolean>;
}

export function MessageList({ assistantName, agencyName, agencyCurrency, dateLocale, welcomeMessage, assistantMonogram, messages, canRetry, onRetry, onSelectViewingSlot, quickRepliesDisabled, onSelectQuickReply }: MessageListProps) {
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
      {messages.length === 0 && welcomeMessage && <div className="uqab-message-thread uqab-initial-welcome">
        <article className="uqab-message-row is-assistant">
          <span className="uqab-message-mark" aria-hidden="true">{assistantMonogram}</span>
          <div className="uqab-message-stack"><div className="uqab-message-bubble"><p>{welcomeMessage}</p></div></div>
        </article>
      </div>}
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
            quickRepliesDisabled={quickRepliesDisabled || index !== messages.length - 1 || message.role !== 'assistant'}
            onSelectQuickReply={onSelectQuickReply}
          />
        ))}
      </div>
      <div className="uqab-scroll-anchor" aria-hidden="true" />
    </div>
  );
}
