import type { LeadIntent, LeadQualificationStatus, PropertyType } from './database.ts';
import type { PreferredContactChannel } from './database.ts';

/** Internal, contact-free qualification criteria collected over chat turns. */
export interface LeadQualificationCriteria {
  intent?: LeadIntent;
  budgetMin?: number;
  budgetMax?: number;
  currency?: string;
  targetLocations?: string[];
  targetPropertyTypes?: PropertyType[];
  bedroomsPreference?: number;
  timeline?: string;
  notes?: string;
}

export interface LeadQualificationRequest extends LeadQualificationCriteria {
  sessionId: string;
  conversationId: string;
}

export interface LeadQualificationResponse {
  leadId: string;
  qualificationStatus: LeadQualificationStatus;
  isNewLead: boolean;
  savedCriteria: LeadQualificationCriteria;
}

/** Safe acknowledgement returned to a visitor; it contains no submitted PII. */
export interface LeadContactCaptureResponse {
  captured: true;
}

export interface LeadContactCaptureInput {
  purpose?: 'general_enquiry' | 'viewing_request';
  /** Untrusted selector; the server must match it to verified conversation evidence. */
  propertySelector?: string;
  fullName?: string;
  email?: string;
  phone: string;
  preferredContactChannel?: PreferredContactChannel;
  consentToContact: true;
  noticeVersion: string;
}

export interface LeadContactConsent {
  action: 'granted';
  purpose: 'property_enquiry_follow_up';
  noticeVersion: string;
  capturedBy: 'visitor';
}
