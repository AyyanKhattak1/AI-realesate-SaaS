/**
 * UqabAI Real Estate AI Assistant - Service Boundaries & Interfaces
 * 
 * Defines pure business service interfaces decoupled from HTTP route handlers.
 * Every method requires a verified TenantContext, guaranteeing that execution
 * is strictly isolated to that agency's dedicated database.
 */

import type {
  AppointmentActionResponse,
  BookAppointmentRequest,
  CancelAppointmentRequest,
  ChatRequest,
  ChatResponse,
  ConfirmAppointmentRequest,
  LeadCaptureRequest,
  LeadCaptureResponse,
  PropertySearchRequest,
  PropertySearchResponse,
  InventoryFacetsResult,
  RescheduleAppointmentRequest,
} from './api';
import type { ChatExecutionOptions } from './chat';
import type {
  Appointment,
  AvailabilitySchedule,
  Lead,
  Property,
} from './database';
import type { TenantContext } from './tenant';
import type { LeadQualificationRequest, LeadQualificationResponse } from './leads';
import type { AvailableViewingSlot, FindViewingSlotsRequest } from './appointments';

// ============================================================================
// 1. CHAT SERVICE
// ============================================================================

export interface IChatService {
  /**
   * Processes an incoming chat turn: retrieves session history, evaluates agency
   * instructions from agency_settings, invokes relevant real estate tools,
   * records messages, and returns a grounded response.
   */
  processChat(
    context: TenantContext,
    request: ChatRequest,
    options?: ChatExecutionOptions
  ): Promise<ChatResponse>;
}

// ============================================================================
// 2. PROPERTY SERVICE
// ============================================================================

export interface IPropertyService {
  /** Aggregates eligible catalog inventory for the already-resolved tenant. */
  getInventoryFacets(context: TenantContext, options?: { signal?: AbortSignal }): Promise<InventoryFacetsResult>;
  /**
   * Performs grounded search across the agency's listing catalog using
   * structured filters (listing type, property type, price, bedrooms, location).
   * ZERO HALLUCINATION RULE: All returned listings must exist in the agency DB.
   */
  searchProperties(
    context: TenantContext,
    request: PropertySearchRequest,
    options?: { signal?: AbortSignal }
  ): Promise<PropertySearchResponse>;

  /**
   * Retrieves a specific property by ID including images and detailed features.
   */
  getPropertyById(
    context: TenantContext,
    propertyId: string,
    options?: { signal?: AbortSignal }
  ): Promise<Property | null>;
}

// ============================================================================
// 3. LEAD SERVICE
// ============================================================================

export interface ILeadService {
  /**
   * Creates or updates contact-free qualification criteria for this server
   * session. This operation must not require or fabricate a phone number.
   */
  qualifyLead(
    context: TenantContext,
    request: LeadQualificationRequest,
    options?: { signal?: AbortSignal }
  ): Promise<LeadQualificationResponse>;

  /**
   * Captures or updates a prospect contact after explicit visitor consent.
   * Qualification criteria are recorded separately through qualifyLead().
   */
  captureLead(
    context: TenantContext,
    request: LeadCaptureRequest,
    options?: { signal?: AbortSignal }
  ): Promise<LeadCaptureResponse>;

  /**
   * Retrieves lead qualification status and captured criteria by ID.
   */
  getLeadById(
    context: TenantContext,
    leadId: string,
    options?: { signal?: AbortSignal }
  ): Promise<Lead | null>;
}

// ============================================================================
// 4. APPOINTMENT SERVICE
// ============================================================================

export interface IAppointmentService {
  /**
   * Returns only slots verified free against current schedules and booked
   * appointments. A schedule alone must never be returned as an open slot.
   */
  findAvailableSlots(
    context: TenantContext,
    request: FindViewingSlotsRequest,
    options?: { signal?: AbortSignal }
  ): Promise<AvailableViewingSlot[]>;

  /**
   * Books a viewing slot.
   * INVARIANT: Must execute strictly via the database stored procedure
   * `book_viewing_appointment()` to guarantee atomic schedule row locking,
   * slot boundary alignment, IANA timezone localization, and DST offset consistency.
   * Direct backend inserts into appointments are strictly prohibited.
   */
  bookViewing(
    context: TenantContext,
    request: BookAppointmentRequest,
    options: { idempotencyKey: string; signal?: AbortSignal }
  ): Promise<AppointmentActionResponse>;

  /**
   * Reschedules an existing viewing slot atomically.
   * INVARIANT: Must execute strictly via `reschedule_viewing_appointment()`.
   */
  rescheduleViewing(
    context: TenantContext,
    request: RescheduleAppointmentRequest,
    options: { idempotencyKey: string; signal?: AbortSignal }
  ): Promise<AppointmentActionResponse>;

  /** Confirms a pending reservation through confirm_viewing_appointment(). */
  confirmViewing(
    context: TenantContext,
    request: ConfirmAppointmentRequest,
    options: { idempotencyKey: string; signal?: AbortSignal }
  ): Promise<AppointmentActionResponse>;

  /** Cancels an eligible appointment through cancel_viewing_appointment(). */
  cancelViewing(
    context: TenantContext,
    request: CancelAppointmentRequest,
    options: { idempotencyKey: string; signal?: AbortSignal }
  ): Promise<AppointmentActionResponse>;

  /**
   * Retrieves active availability schedules for viewing slot calculation.
   */
  getActiveSchedules(
    context: TenantContext,
    options?: { signal?: AbortSignal }
  ): Promise<AvailabilitySchedule[]>;

  /**
   * Retrieves an appointment by ID within the agency database.
   */
  getAppointmentById(
    context: TenantContext,
    appointmentId: string,
    options?: { signal?: AbortSignal }
  ): Promise<Appointment | null>;
}
