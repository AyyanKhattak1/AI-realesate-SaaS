/**
 * UqabAI Real Estate AI Assistant - API Contracts
 * 
 * Defines request and response types across all backend endpoints.
 */

import type {
  Appointment,
  AppointmentType,
  Lead,
  LeadIntent,
  LeadQualificationStatus,
  ListingType,
  PreferredContactChannel,
  Property,
  PropertyType,
  RentalFrequency,
} from './database';
import type { PublicAgencySettings } from '../lib/validation/session.ts';
import type { PropertyComparison } from './property-evidence.ts';
import type { LeadContactConsent } from './leads.ts';
import type { StructuredChatResponse } from './chat-response.ts';

// ============================================================================
// STANDARD API RESPONSE ENVELOPES
// ============================================================================

export interface ApiResponseSuccess<T> {
  success: true;
  data: T;
  meta?: Record<string, unknown>;
}

export interface ApiResponseError {
  success: false;
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

export type ApiResponse<T> = ApiResponseSuccess<T> | ApiResponseError;

// ============================================================================
// 0. SESSION INIT CONTRACTS
// ============================================================================

export interface SessionInitResponse {
  sessionToken: string;
  sessionId: string;
  conversationId: string;
  agency: PublicAgencySettings;
}

/** Authenticated session restoration response. Conversation IDs are derived server-side. */
export interface SessionRestoreResponse {
  sessionId: string;
  conversationId: string;
  agency: PublicAgencySettings;
  messages: Array<{
    role: 'user' | 'assistant';
    content: string;
    structuredResponse?: StructuredChatResponse;
    legacyResponse?: boolean;
  }>;
}

// ============================================================================
// 1. CHAT API CONTRACTS
// ============================================================================

export interface ChatMessageInput {
  role: 'user' | 'assistant';
  content: string;
}

export interface ChatRequestContext {
  landingPage?: string;
  referrer?: string;
  currentPropertyId?: string;
}

export interface ChatRequest {
  embedToken: string;
  sessionId: string;
  message: string;
  /** Untrusted selection identifier; the server must match it to stored verified availability. */
  selectedViewingSlotId?: string;
  history?: ChatMessageInput[];
  context?: ChatRequestContext;
}

export interface PropertySummary {
  id: string;
  /** True for synthetic demo inventory; presentation must label it explicitly. */
  isDemoSample: boolean;
  title: string;
  price: number;
  currency: string;
  bedrooms: number | null;
  bathrooms: number | null;
  city: string;
  community: string | null;
  propertyType: PropertyType;
  listingType: ListingType;
  rentalFrequency?: RentalFrequency | null;
  primaryImageUrl: string | null;
  listingUrl: string;
}

export interface ChatResponse {
  sessionId: string;
  message: string;
  /** Versioned deterministic response blocks; optional only when reading a pre-M6 stored response. */
  structuredResponse?: StructuredChatResponse;
  /** Marks historical/cached legacy prose that has no trusted structured fact blocks. */
  legacyResponse?: boolean;
  suggestedProperties?: PropertySummary[];
  propertyComparison?: PropertyComparison;
  /** Slots from an appointment service that has verified they are conflict-free. */
  suggestedViewingSlots?: ViewingSlotSummary[];
  appointmentPrompt?: boolean;
  leadCaptured?: boolean;
  appointmentConfirmed?: boolean;
  appointmentConfirmationSource?: 'appointment_service' | 'local_demo';
}

export interface ViewingSlotSummary {
  id: string;
  propertyId: string | null;
  startTime: string;
  endTime: string;
  timeZone: string;
}

// ============================================================================
// 2. PROPERTY SEARCH API CONTRACTS
// ============================================================================

export interface PropertySearchFilters {
  listingType?: ListingType;
  propertyType?: PropertyType | PropertyType[];
  city?: string;
  community?: string;
  minPrice?: number;
  maxPrice?: number;
  currency?: string;
  minBedrooms?: number;
  maxBedrooms?: number;
  minBathrooms?: number;
  amenities?: string[];
  searchQuery?: string;
  /** Always present after Zod validation; defaults to 1. */
  page: number;
  /** Always present after Zod validation; defaults to 10. */
  limit: number;
}

export interface PropertySearchRequest {
  embedToken: string;
  filters: PropertySearchFilters;
}

export interface PropertySearchResponse {
  properties: Property[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

/** Aggregated eligible inventory metadata; contains no individual listing data. */
export interface InventoryFacetsResult {
  inventoryCount: number;
  cities: Array<{ name: string; count: number }>;
  neighbourhoods: Array<{ name: string; city: string; count: number }>;
  propertyTypes: Array<{ type: PropertyType; count: number }>;
}

// ============================================================================
// 3. LEAD CAPTURE API CONTRACTS
// ============================================================================

export interface LeadCaptureRequest {
  embedToken: string;
  sessionId?: string;
  conversationId?: string;
  idempotencyKey: string;
  contactConsent: LeadContactConsent;
  
  fullName?: string;
  email?: string;
  phone: string;
  preferredContactChannel?: PreferredContactChannel;
  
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

export interface LeadCaptureResponse {
  lead: Lead;
  qualificationStatus: LeadQualificationStatus;
  isNewLead: boolean;
}

// ============================================================================
// 4. APPOINTMENT BOOKING & RESCHEDULING API CONTRACTS
// ============================================================================

export interface BookAppointmentRequest {
  embedToken: string;
  leadId: string;
  propertyId?: string;
  conversationId?: string;
  appointmentType?: AppointmentType;
  
  /**
   * Start timestamp in ISO 8601 with explicit UTC offset (e.g. 2026-11-05T10:00:00+03:00 or Z).
   * Naive timestamps without an explicit offset will be rejected.
   */
  startTime: string;
  
  /**
   * End timestamp in ISO 8601 with explicit UTC offset.
   */
  endTime: string;
  
  meetingLocation?: string;
  notes?: string;
}

export interface RescheduleAppointmentRequest {
  embedToken: string;
  appointmentId: string;
  
  /**
   * New start timestamp in ISO 8601 with explicit UTC offset.
   */
  newStartTime: string;
  
  /**
   * New end timestamp in ISO 8601 with explicit UTC offset.
   */
  newEndTime: string;
  
  notes?: string;
}

export interface ConfirmAppointmentRequest {
  embedToken: string;
  appointmentId: string;
}

export interface CancelAppointmentRequest {
  embedToken: string;
  appointmentId: string;
  cancellationReason?: string;
}

export interface AppointmentActionResponse {
  appointment: Appointment;
  message: string;
}
