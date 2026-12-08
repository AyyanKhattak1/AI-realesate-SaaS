/**
 * UqabAI Real Estate AI Assistant - Widget Barrel Export
 */

export * from './types.ts';
export { ChatWidget } from './ChatWidget.tsx';
export type { ChatWidgetProps } from './ChatWidget.tsx';
export { ChatDrawer } from './ChatDrawer.tsx';
export { ChatInput } from './ChatInput.tsx';
export { MessageList } from './MessageList.tsx';
export { MessageItem } from './MessageItem.tsx';
export { PropertyCard } from './PropertyCard.tsx';
export { resolveLogoUrl, resolveWidgetTheme, summarizeOperatingHours } from './branding.ts';
export { createPropertyCardModel, createPropertyCardModels } from './property-card-model.ts';
export type { PropertyCardModel } from './property-card-model.ts';
export { ChatSessionController } from './hooks/chat-session-controller.ts';
export { useChatSession } from './hooks/useChatSession.ts';

