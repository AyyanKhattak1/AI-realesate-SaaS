/**
 * UqabAI Real Estate AI Assistant - Dedicated Agency Database Types
 * 
 * Accurately reflects the database schema defined in:
 * supabase/migrations/20261031000000_initial_agency_schema.sql
 * 
 * Invariant: Every agency has an isolated database. No cross-tenant agency_id columns exist.
 */

// ============================================================================
// ENUMS & DOMAIN VALUE LITERALS
// ============================================================================

export type PropertySourceType = 'website_scrape' | 'crm_feed' | 'manual' | 'api';
export type PropertySourceStatus = 'active' | 'paused' | 'error';

export type ListingType = 'sale' | 'rent';
export type PropertyType =
  | 'apartment'
  | 'villa'
  | 'townhouse'
  | 'penthouse'
  | 'duplex'
  | 'land'
  | 'commercial'
  | 'office'
  | 'other';
export type PropertyStatus =
  | 'available'
  | 'under_offer'
  | 'reserved'
  | 'sold'
  | 'rented'
  | 'off_market';
export type PropertyVerificationStatus = 'unknown' | 'verified' | 'conflicted' | 'withdrawn';
export type RentalFrequency = 'yearly' | 'monthly' | 'weekly' | 'daily';
export type AreaUnit = 'sqft' | 'sqm';

export type PreferredContactChannel = 'whatsapp' | 'phone' | 'email' | 'any';
export type LeadIntent = 'buy' | 'rent' | 'sell' | 'valuation' | 'general';
export type LeadQualificationStatus =
  | 'prospect'
  | 'in_progress'
  | 'qualified'
  | 'unqualified'
  | 'contacted'
  | 'closed';

export type ConversationStatus = 'active' | 'completed' | 'abandoned' | 'handed_over';
export type MessageRole = 'user' | 'assistant' | 'system' | 'tool';

export type AppointmentType =
  | 'in_person_viewing'
  | 'virtual_viewing'
  | 'agent_consultation'
  | 'valuation_visit';
export type AppointmentStatus =
  | 'pending'
  | 'confirmed'
  | 'cancelled'
  | 'rescheduled'
  | 'completed'
  | 'no_show';

export type IntegrationType =
  | 'n8n_webhook'
  | 'hubspot'
  | 'salesforce'
  | 'follow_up_boss'
  | 'google_calendar'
  | 'whatsapp_cloud'
  | 'custom_webhook'
  | 'zoho_crm';

export type LeadEventStatus =
  | 'pending'
  | 'processing'
  | 'dispatched'
  | 'failed'
  | 'dead_letter';

// ============================================================================
// DATABASE ENTITY INTERFACES
// ============================================================================

/**
 * 0. Schema Migration Version Tracking
 */
export interface SchemaMigration {
  version: string;
  name: string;
  applied_at: string; // ISO 8601 TIMESTAMPTZ
  checksum: string;
}

/**
 * 2. Agency Settings & Identity (Enforced Singleton)
 */
export interface AgencySettings {
  id: string; // UUID Primary Key
  is_singleton: true;
  agency_name: string;
  brand_color: string | null;
  logo_url: string | null;
  primary_contact_email: string | null;
  primary_contact_phone: string | null;
  timezone: string; // Full IANA timezone identifier (e.g., 'America/New_York', 'Europe/Istanbul')
  default_currency: string; // ISO 3-letter currency code (e.g., 'USD', 'AED')
  
  // Assistant Persona & Instructions
  assistant_name: string;
  assistant_instructions: string | null;
  assistant_personality: string | null;
  
  // Operational Rules
  operating_hours: Record<string, { start: string; end: string } | null>;
  qualification_criteria: Record<string, boolean>;
  fallback_contact_info: Record<string, unknown> | null;
  
  created_at: string; // TIMESTAMPTZ
  updated_at: string; // TIMESTAMPTZ
}

/**
 * 3. Property Sources (Extraction Targets & Feed Configurations)
 */
export interface PropertySource {
  id: string;
  source_name: string;
  source_type: PropertySourceType;
  source_url: string | null;
  config: Record<string, unknown>;
  sync_interval_hours: number;
  last_synced_at: string | null;
  status: PropertySourceStatus;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * 4. Properties (Grounded Real Estate Catalog)
 */
export interface Property {
  id: string;
  source_id: string | null;
  external_id: string | null;
  
  title: string;
  slug: string | null;
  description: string | null;
  listing_type: ListingType;
  property_type: PropertyType;
  status: PropertyStatus;
  
  price: number;
  currency: string;
  rental_frequency: RentalFrequency | null;
  
  bedrooms: number | null;
  bathrooms: number | null;
  area_value: number | null;
  area_unit: AreaUnit;
  
  address: string | null;
  city: string;
  community: string | null;
  sub_community: string | null;
  latitude: number | null;
  longitude: number | null;
  
  amenities: string[];
  features: Record<string, unknown>;
  listing_url: string;
  featured: boolean;
  
  last_synced_at: string | null;
  last_verified_at: string | null;
  /** Explicit inventory class; demo records must be labeled in every presentation. */
  is_demo_sample: boolean;
  /** Catalog verification state; freshness remains unknown without a defined policy. */
  verification_status: PropertyVerificationStatus;
  published_at: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * 5. Property Images (Normalized Visual Assets)
 */
export interface PropertyImage {
  id: string;
  property_id: string;
  image_url: string;
  caption: string | null;
  display_order: number;
  is_primary: boolean;
  created_at: string;
}

/**
 * 6. Leads (Captured Prospects & Qualification Parameters)
 */
export interface Lead {
  id: string;
  capture_purpose?: 'general_enquiry' | 'viewing_request';
  property_id?: string | null;
  full_name: string | null;
  email: string | null;
  phone: string | null;
  preferred_contact_channel: PreferredContactChannel | null;
  
  intent: LeadIntent | null;
  budget_min: number | null;
  budget_max: number | null;
  currency: string | null;
  target_locations: string[];
  target_property_types: string[];
  bedrooms_preference: number | null;
  timeline: string | null;
  financing_status: string | null;
  
  qualification_status: LeadQualificationStatus;
  qualification_score: number | null;
  qualification_notes: string | null;
  
  external_crm_lead_id: string | null;
  last_synced_to_crm_at: string | null;
  
  created_at: string;
  updated_at: string;
}

/**
 * 7. Conversations (Chat Sessions)
 */
export interface Conversation {
  id: string;
  session_id: string;
  lead_id: string | null;
  
  initial_referrer: string | null;
  landing_page: string | null;
  status: ConversationStatus;
  summary: string | null;
  metadata: Record<string, unknown>;
  
  created_at: string;
  updated_at: string;
}

/**
 * 8. Messages (Conversational Turn History & Tool Execution Logs)
 */
export interface Message {
  id: string;
  conversation_id: string;
  role: MessageRole;
  content: string;
  tool_calls: Record<string, unknown>[] | null;
  tool_call_id: string | null;
  metadata: Record<string, unknown>;
  turn_id: string | null;
  turn_ordinal: number | null;
  created_at: string;
}

export interface ConversationTurn {
  id: string;
  conversation_id: string;
  idempotency_key: string;
  request_fingerprint: string;
  status: 'in_flight' | 'completed' | 'recovery_required';
  response: Record<string, unknown> | null;
  recovery_reason: string | null;
  reserved_at: string;
  completed_at: string | null;
}

export interface LeadContactConsentEvent {
  id: string;
  lead_id: string;
  conversation_id: string | null;
  action: 'granted' | 'withdrawn';
  purpose: 'property_enquiry_follow_up';
  contact_channel: PreferredContactChannel;
  notice_version: string;
  occurred_at: string;
  captured_by: 'visitor' | 'support_agent' | 'system';
  created_at: string;
}

export interface LeadContactConsentNotice {
  notice_version: string;
  purpose: 'property_enquiry_follow_up';
  notice_text: string;
  created_at: string;
}

export interface AppointmentMutationRequest {
  idempotency_key: string;
  operation: 'book' | 'reschedule' | 'confirm' | 'cancel';
  request_fingerprint: string;
  appointment_id: string | null;
  created_at: string;
  completed_at: string | null;
}

/**
 * 9. Availability Schedules (Viewing Slots & Schedule Precision)
 */
export interface AvailabilitySchedule {
  id: string;
  day_of_week: number; // 0 (Sunday) to 6 (Saturday)
  start_time: string; // TIME format e.g. "09:00:00"
  end_time: string; // TIME format e.g. "18:00:00"
  slot_duration_minutes: number;
  max_bookings_per_slot: number;
  is_active: boolean;
  created_at: string;
}

/**
 * 10. Appointments (Viewing Bookings & Consultations)
 */
export interface Appointment {
  id: string;
  lead_id: string;
  property_id: string | null;
  conversation_id: string | null;
  
  appointment_type: AppointmentType;
  start_time: string; // TIMESTAMPTZ ISO 8601 string
  end_time: string; // TIMESTAMPTZ ISO 8601 string
  status: AppointmentStatus;
  pending_expires_at: string | null;
  
  meeting_location: string | null;
  meeting_link: string | null;
  cancellation_reason: string | null;
  rescheduled_from_appointment_id: string | null;
  notes: string | null;
  
  external_calendar_event_id: string | null;
  reminder_sent_at: string | null;
  
  created_at: string;
  updated_at: string;
}

/**
 * 13. Integrations (CRM, Webhooks & Notification Endpoints)
 */
export interface Integration {
  id: string;
  integration_type: IntegrationType;
  name: string;
  is_enabled: boolean;
  endpoint_url: string | null;
  
  credentials_encrypted: string | null;
  encryption_key_version: string;
  credentials_updated_at: string;
  
  config: Record<string, unknown>;
  last_dispatched_at: string | null;
  last_status: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * 14. Lead Events (Reliable Asynchronous Outbox)
 */
export interface LeadEvent {
  id: string;
  lead_id: string | null;
  conversation_id: string | null;
  event_type: string;
  payload: Record<string, unknown>;
  
  status: LeadEventStatus;
  attempt_count: number;
  max_attempts: number;
  next_retry_at: string;
  last_error: string | null;
  dispatched_at: string | null;
  
  locked_at: string | null;
  locked_by: string | null;
  lease_timeout_at: string | null;
  
  idempotency_key: string;
  created_at: string;
  updated_at: string;
}

// ============================================================================
// STORED PROCEDURE PARAMETERS & RETURN TYPES
// ============================================================================

export interface BookViewingAppointmentParams {
  p_lead_id: string;
  p_start_time: string; // Must be absolute ISO 8601 with explicit UTC offset
  p_end_time: string; // Must be absolute ISO 8601 with explicit UTC offset
  p_idempotency_key: string; // UUIDv4; durable and scoped by the agency database
  p_appointment_type?: AppointmentType;
  p_property_id?: string | null;
  p_conversation_id?: string | null;
  p_meeting_location?: string | null;
  p_notes?: string | null;
}

export interface RescheduleViewingAppointmentParams {
  p_appointment_id: string;
  p_new_start_time: string; // Must be absolute ISO 8601 with explicit UTC offset
  p_new_end_time: string; // Must be absolute ISO 8601 with explicit UTC offset
  p_idempotency_key: string; // UUIDv4; durable and scoped by the agency database
  p_notes?: string | null;
}
