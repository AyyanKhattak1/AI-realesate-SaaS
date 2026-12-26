'use client';

/**
 * UqabAI Real Estate AI Assistant - Headless Chat Session Hook
 *
 * Provides a clean React hook interface for the widget to connect
 * to the UqabAI API backend, manage in-memory session tokens,
 * send messages, and handle error recovery.
 *
 * INDEPENDENT OF UI: Does not render or import any UI components.
 */

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { ChatSessionController } from './chat-session-controller.ts';
import type {
  UseChatSessionOptions,
  UseChatSessionReturn,
} from '../types.ts';

export function useChatSession(options: UseChatSessionOptions): UseChatSessionReturn {
  const { embedToken, apiBaseUrl, apiRoutePrefix, tenantOrigin, tenantOriginAssertion, autoInit = true, customFetch, now, uuidGenerator, initializationSecretGenerator } = options;

  // Stable controller reference across re-renders
  const [controller] = useState(() =>
    new ChatSessionController({
      embedToken,
      apiBaseUrl,
      apiRoutePrefix,
      tenantOrigin,
      tenantOriginAssertion,
      customFetch,
      now,
      uuidGenerator,
      initializationSecretGenerator,
    })
  );

  // Subscribe to controller state transitions via React 19 / 18 useSyncExternalStore
  const state = useSyncExternalStore(
    useCallback((onStoreChange) => controller.subscribe(onStoreChange), [controller]),
    useCallback(() => controller.getState(), [controller]),
    useCallback(() => controller.getState(), [controller])
  );

  // Auto-initialize on mount if enabled
  useEffect(() => {
    if (autoInit && state.status === 'uninitialized') {
      controller.initSession();
    }
  }, [autoInit, controller, state.status]);

  const initSession = useCallback(async () => {
    await controller.initSession();
  }, [controller]);

  const configureTenantOrigin = useCallback((origin: string, assertion: string) => {
    controller.configureTenantOrigin(origin, assertion);
  }, [controller]);

  const sendMessage = useCallback(
    async (content: string, selectedViewingSlotId?: string) => {
      return controller.sendMessage(content, selectedViewingSlotId);
    },
    [controller]
  );

  const sendGreeting = useCallback(async () => {
    return controller.sendGreeting();
  }, [controller]);

  const retryLastMessage = useCallback(async () => {
    return controller.retryLastMessage();
  }, [controller]);

  const captureContact = useCallback(async (input: Parameters<ChatSessionController['captureContact']>[0]) => {
    return controller.captureContact(input);
  }, [controller]);

  const retryContactCapture = useCallback(async () => {
    return controller.retryContactCapture();
  }, [controller]);

  const dismissViewingRequest = useCallback(() => {
    controller.dismissViewingRequest();
  }, [controller]);

  const resetSession = useCallback(() => {
    controller.resetSession();
  }, [controller]);

  return {
    ...state,
    configureTenantOrigin,
    initSession,
    sendMessage,
    sendGreeting,
    retryLastMessage,
    captureContact,
    retryContactCapture,
    dismissViewingRequest,
    resetSession,
    isInitializing: state.status === 'initializing',
    isSending: state.status === 'in_flight',
  };
}

