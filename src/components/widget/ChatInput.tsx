'use client';

import type { FormEvent, KeyboardEvent, RefObject } from 'react';
import { useId, useState } from 'react';

interface ChatInputProps {
  disabled: boolean;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  onSubmit: (message: string) => Promise<boolean>;
}

export function ChatInput({ disabled, inputRef, onSubmit }: ChatInputProps) {
  const [draft, setDraft] = useState('');
  const inputId = useId();
  const canSubmit = draft.trim().length > 0 && !disabled;

  async function submit(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    const content = draft.trim();
    if (!content || disabled) return;
    setDraft('');
    await onSubmit(content);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void submit();
    }
  }

  return (
    <form className="uqab-composer" onSubmit={(event) => void submit(event)}>
      <label className="uqab-sr-only" htmlFor={inputId}>Write a message</label>
      <textarea
        id={inputId}
        ref={inputRef}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={handleKeyDown}
        placeholder="Ask about buying, renting, or an area…"
        rows={1}
        maxLength={4000}
        disabled={disabled}
        aria-describedby={`${inputId}-hint`}
      />
      <button className="uqab-send" type="submit" disabled={!canSubmit} aria-label="Send message">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 12h14m-6-6 6 6-6 6" /></svg>
      </button>
      <p className="uqab-composer-hint" id={`${inputId}-hint`}>Enter to send <span aria-hidden="true">·</span> Shift + Enter for a new line</p>
    </form>
  );
}
