/**
 * UqabAI Real Estate AI Assistant - External Integrations Abstractions
 * 
 * Defines provider contracts for calendars (Google, Outlook), CRMs (HubSpot, Salesforce),
 * and notification channels (WhatsApp, Email, SMS).
 */

export type {
  CalendarEventPayload,
  CalendarEventResult,
  CRMLeadPayload,
  ICalendarIntegration,
  ICRMIntegration,
  INotificationIntegration,
  IOutboxDispatcher,
  NotificationDeliveryError,
  NotificationDeliveryErrorCode,
  NotificationDeliveryResult,
  NotificationMessagePayload,
} from '../../types/providers';

export { ResendEmailNotification } from './resend-email-notification.ts';
export type { ResendEmailClient, ResendEmailNotificationOptions } from './resend-email-notification.ts';

