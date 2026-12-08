/**
 * UqabAI Real Estate AI Assistant - Tenant Appointment Service
 *
 * Production tenant-scoped implementation of IAppointmentService.
 * Mediates all appointment bookings, reschedulings, confirmations, and cancellations
 * strictly through the database stored procedures defined in migration 20261108000000:
 *   - `book_viewing_appointment()`
 *   - `reschedule_viewing_appointment()`
 *   - `confirm_viewing_appointment()`
 *   - `cancel_viewing_appointment()`
 *
 * INVARIANTS:
 * - Direct table inserts/updates/deletes on `appointments` are blocked by database RLS
 *   and permission hardening; all mutations execute via SECURITY DEFINER procedures.
 * - Idempotency keys (UUIDv4) are mandatory for all mutation operations.
 * - Double bookings and slot capacity overruns are prevented by row locking and
 *   atomic counter checks inside PostgreSQL transactions.
 * - Timezones and Daylight Saving Time (DST) boundaries are preserved.
 * - Tenant isolation is enforced: queries execute through the tenant's scoped client.
 */
import 'server-only';

import crypto from 'node:crypto';
import { z } from 'zod';
import type { IAppointmentService } from '../../types/services.ts';
import type {
  AppointmentActionResponse,
  BookAppointmentRequest,
  CancelAppointmentRequest,
  ConfirmAppointmentRequest,
  RescheduleAppointmentRequest,
} from '../../types/api.ts';
import type { Appointment, AvailabilitySchedule } from '../../types/database.ts';
import type { AvailableViewingSlot, FindViewingSlotsRequest } from '../../types/appointments.ts';
import type { ITenantConnectionFactory, ITenantDatabaseClient, TenantContext } from '../../types/tenant.ts';
import { SupabaseTenantAgencySettingsRepository } from '../tenant/agency-settings-repository.ts';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const DB_ERROR = 'Appointment service is temporarily unavailable.';

const appointmentRowSchema = z.object({
  id: z.string().uuid(),
  lead_id: z.string().uuid(),
  property_id: z.string().uuid().nullable().optional(),
  conversation_id: z.string().uuid().nullable().optional(),
  appointment_type: z.enum(['in_person_viewing', 'virtual_viewing', 'agent_consultation', 'valuation_visit']),
  start_time: z.string(),
  end_time: z.string(),
  status: z.enum(['pending', 'confirmed', 'cancelled', 'rescheduled', 'completed', 'no_show']),
  pending_expires_at: z.string().nullable().optional(),
  meeting_location: z.string().nullable().optional(),
  meeting_link: z.string().nullable().optional(),
  cancellation_reason: z.string().nullable().optional(),
  rescheduled_from_appointment_id: z.string().uuid().nullable().optional(),
  notes: z.string().nullable().optional(),
  external_calendar_event_id: z.string().nullable().optional(),
  reminder_sent_at: z.string().nullable().optional(),
  created_at: z.string(),
  updated_at: z.string(),
}).strict();

const availabilityScheduleRowSchema = z.object({
  id: z.string().uuid(),
  day_of_week: z.number().int().min(0).max(6),
  start_time: z.string(),
  end_time: z.string(),
  slot_duration_minutes: z.number().int().positive(),
  max_bookings_per_slot: z.number().int().positive(),
  is_active: z.boolean(),
  created_at: z.string(),
}).strict();

function localDateTimeToInstant(dateStr: string, timeStr: string, timeZone: string): Date {
  const [year, month, day] = dateStr.split('-').map(Number);
  const [hour, minute] = timeStr.split(':').map(Number);
  const targetUtc = Date.UTC(year!, month! - 1, day!, hour!, minute!, 0);
  const target = new Date(targetUtc);
  if (target.toISOString().slice(0, 10) !== dateStr || target.toISOString().slice(11, 16) !== timeStr) {
    throw new Error('Invalid local appointment date or time.');
  }

  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const matches: Date[] = [];
  const offsets = new Set<number>();
  for (let delta = -36 * 60; delta <= 36 * 60; delta += 30) {
    const sample = new Date(targetUtc + delta * 60_000);
    const parts = Object.fromEntries(formatter.formatToParts(sample).map(({ type, value }) => [type, value]));
    const representedUtc = Date.UTC(Number(parts['year']), Number(parts['month']) - 1, Number(parts['day']), Number(parts['hour']), Number(parts['minute']), Number(parts['second']));
    offsets.add(representedUtc - Math.floor(sample.getTime() / 1000) * 1000);
  }

  for (const offset of offsets) {
    const candidate = new Date(targetUtc - offset);
    const parts = Object.fromEntries(formatter.formatToParts(candidate).map(({ type, value }) => [type, value]));
    if (`${parts['year']}-${parts['month']}-${parts['day']}` === dateStr && `${parts['hour']}:${parts['minute']}` === timeStr) {
      if (!matches.some((match) => match.getTime() === candidate.getTime())) matches.push(candidate);
    }
  }
  if (matches.length !== 1) {
    throw new Error(matches.length === 0 ? 'Local appointment time does not exist.' : 'Local appointment time is ambiguous.');
  }
  return matches[0]!;
}

function localToIsoWithOffset(dateStr: string, timeStr: string, timeZone: string): string {
  const instant = localDateTimeToInstant(dateStr, timeStr, timeZone);
  const [year, month, day] = dateStr.split('-').map(Number);
  const [hour, minute] = timeStr.split(':').map(Number);
  const targetUtc = Date.UTC(year!, month! - 1, day!, hour!, minute!, 0);
  const offsetMinutes = (targetUtc - instant.getTime()) / 60_000;
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const absoluteOffset = Math.abs(offsetMinutes);
  return `${dateStr}T${timeStr}:00${sign}${String(Math.floor(absoluteOffset / 60)).padStart(2, '0')}:${String(absoluteOffset % 60).padStart(2, '0')}`;
}

export interface TenantAppointmentServiceDependencies {
  client?: ITenantDatabaseClient;
  connectionFactory?: ITenantConnectionFactory;
}

export class TenantAppointmentService implements IAppointmentService {
  private readonly client?: ITenantDatabaseClient;
  private readonly connectionFactory?: ITenantConnectionFactory;

  constructor(dependencies: TenantAppointmentServiceDependencies = {}) {
    this.client = dependencies.client;
    this.connectionFactory = dependencies.connectionFactory;
  }

  private async getClient(context: TenantContext): Promise<ITenantDatabaseClient> {
    if (this.client) {
      if (this.client.agencyId !== context.agency.id) {
        throw new Error('Tenant database client mismatch: agency ID does not match execution context.');
      }
      return this.client;
    }
    if (this.connectionFactory) {
      return this.connectionFactory.getDatabaseClient(context);
    }
    throw new Error('TenantAppointmentService: neither a scoped client nor a connection factory was provided.');
  }

  /**
   * Retrieves active availability schedules for the agency.
   */
  async getActiveSchedules(
    context: TenantContext,
    options?: { signal?: AbortSignal }
  ): Promise<AvailabilitySchedule[]> {
    if (options?.signal?.aborted) {
      throw new Error('Get active schedules operation was aborted.');
    }

    const client = await this.getClient(context);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error }: any = await client
      .from('availability_schedules')
      .select('*')
      .eq('is_active', true)
      .order('day_of_week', { ascending: true });

    if (error) {
      throw new Error(DB_ERROR);
    }

    if (!Array.isArray(data)) {
      return [];
    }

    const schedules: AvailabilitySchedule[] = [];
    for (const item of data) {
      const parsed = availabilityScheduleRowSchema.safeParse(item);
      if (parsed.success) {
        schedules.push(parsed.data as AvailabilitySchedule);
      }
    }
    return schedules;
  }

  /**
   * Retrieves an appointment by ID.
   */
  async getAppointmentById(
    context: TenantContext,
    appointmentId: string,
    options?: { signal?: AbortSignal }
  ): Promise<Appointment | null> {
    if (options?.signal?.aborted) {
      throw new Error('Get appointment operation was aborted.');
    }

    if (!z.string().uuid().safeParse(appointmentId).success) {
      return null;
    }

    const client = await this.getClient(context);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error }: any = await client
      .from('appointments')
      .select('*')
      .eq('id', appointmentId)
      .maybeSingle();

    if (error) {
      throw new Error(DB_ERROR);
    }

    if (!data) {
      return null;
    }

    const parsed = appointmentRowSchema.safeParse(data);
    if (!parsed.success) {
      throw new Error(DB_ERROR);
    }

    return parsed.data as Appointment;
  }

  /**
   * Returns viewing slots verified available against schedules and existing bookings.
   */
  async findAvailableSlots(
    context: TenantContext,
    request: FindViewingSlotsRequest,
    options?: { signal?: AbortSignal }
  ): Promise<AvailableViewingSlot[]> {
    if (options?.signal?.aborted) {
      throw new Error('Find viewing slots operation was aborted.');
    }

    if (!DATE_REGEX.test(request.startDate) || !DATE_REGEX.test(request.endDate)) {
      throw new Error('startDate and endDate must be in YYYY-MM-DD format.');
    }

    const startDate = new Date(`${request.startDate}T00:00:00Z`);
    const finalDate = new Date(`${request.endDate}T00:00:00Z`);
    if (Number.isNaN(startDate.getTime()) || Number.isNaN(finalDate.getTime()) ||
        startDate.toISOString().slice(0, 10) !== request.startDate ||
        finalDate.toISOString().slice(0, 10) !== request.endDate || finalDate < startDate) {
      throw new Error('Invalid date range for viewing slot lookup.');
    }

    const inclusiveDays = (finalDate.getTime() - startDate.getTime()) / 86_400_000 + 1;
    if (inclusiveDays > 30) {
      throw new Error('Viewing slot search range cannot exceed 30 days.');
    }

    const client = await this.getClient(context);

    // 1. Resolve the authoritative business timezone from the tenant settings row.
    let timeZone: string;
    try {
      timeZone = (await new SupabaseTenantAgencySettingsRepository(client).getSettings(context)).timezone;
    } catch {
      throw new Error(DB_ERROR);
    }

    const exclusiveEndDate = new Date(finalDate.getTime() + 86_400_000).toISOString().slice(0, 10);
    const startInstant = localDateTimeToInstant(request.startDate, '00:00', timeZone);
    const endInstant = localDateTimeToInstant(exclusiveEndDate, '00:00', timeZone);

    // 2. Fetch Active Schedules
    const schedules = await this.getActiveSchedules(context, options);
    if (schedules.length === 0) {
      return [];
    }

    // 3. Query Existing Active Bookings in Range
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: bookedRows, error: bookedError }: any = await client
      .from('appointments')
      .select('id,property_id,start_time,end_time,status,pending_expires_at')
      .in('status', ['pending', 'confirmed'])
      .lt('start_time', endInstant.toISOString())
      .gt('end_time', startInstant.toISOString());

    if (bookedError) {
      throw new Error(DB_ERROR);
    }

    const now = Date.now();
    const activeBookings: Array<{ startTime: number; endTime: number; propertyId: string | null }> = [];
    if (Array.isArray(bookedRows)) {
      for (const row of bookedRows) {
        if (!row || typeof row !== 'object') continue;
        const status = row.status;
        const pendingExpiresAt = row.pending_expires_at ? new Date(row.pending_expires_at).getTime() : 0;
        if (status === 'confirmed' || (status === 'pending' && pendingExpiresAt > now)) {
          const s = new Date(row.start_time).getTime();
          const e = new Date(row.end_time).getTime();
          if (s < e) {
            activeBookings.push({
              startTime: s,
              endTime: e,
              propertyId: row.property_id ?? null,
            });
          }
        }
      }
    }

    // 4. Generate Slots Across Requested Days
    const slots: AvailableViewingSlot[] = [];
    const currentDate = new Date(startDate);

    while (currentDate.getTime() <= finalDate.getTime()) {
      const year = currentDate.getUTCFullYear();
      const month = String(currentDate.getUTCMonth() + 1).padStart(2, '0');
      const day = String(currentDate.getUTCDate()).padStart(2, '0');
      const dateStr = `${year}-${month}-${day}`;

      // Day of week (0: Sunday, 1: Monday, ... 6: Saturday)
      const dayOfWeek = currentDate.getUTCDay();

      const matchingSchedules = schedules.filter((s) => s.day_of_week === dayOfWeek);

      for (const schedule of matchingSchedules) {
        const [startH, startM] = schedule.start_time.split(':').map(Number);
        const [endH, endM] = schedule.end_time.split(':').map(Number);
        const startMinutes = (startH ?? 0) * 60 + (startM ?? 0);
        const endMinutes = (endH ?? 0) * 60 + (endM ?? 0);
        const duration = schedule.slot_duration_minutes;

        if (duration <= 0 || endMinutes <= startMinutes) continue;

        for (let m = startMinutes; m + duration <= endMinutes; m += duration) {
          const slotStartH = String(Math.floor(m / 60)).padStart(2, '0');
          const slotStartM = String(m % 60).padStart(2, '0');
          const slotEndH = String(Math.floor((m + duration) / 60)).padStart(2, '0');
          const slotEndM = String((m + duration) % 60).padStart(2, '0');

          let startTimeIso: string;
          let endTimeIso: string;
          try {
            startTimeIso = localToIsoWithOffset(dateStr, `${slotStartH}:${slotStartM}`, timeZone);
            endTimeIso = localToIsoWithOffset(dateStr, `${slotEndH}:${slotEndM}`, timeZone);
          } catch {
            // A DST gap or overlap is not a bookable local slot without an explicit disambiguation policy.
            continue;
          }

          const slotStartEpoch = new Date(startTimeIso).getTime();
          const slotEndEpoch = new Date(endTimeIso).getTime();

          // Only consider future slots
          if (slotStartEpoch <= now || slotEndEpoch <= slotStartEpoch) {
            continue;
          }

          // Count overlapping active bookings
          const overlappingCount = activeBookings.filter((b) => {
            const propertyMatches = !request.propertyId || !b.propertyId || b.propertyId === request.propertyId;
            const timeOverlaps = b.startTime < slotEndEpoch && b.endTime > slotStartEpoch;
            return propertyMatches && timeOverlaps;
          }).length;

          if (overlappingCount < schedule.max_bookings_per_slot) {
            slots.push({
              id: crypto.randomUUID(),
              propertyId: request.propertyId ?? null,
              startTime: startTimeIso,
              endTime: endTimeIso,
              timeZone,
            });
          }
        }
      }

      currentDate.setUTCDate(currentDate.getUTCDate() + 1);
    }

    return slots;
  }

  /**
   * Atomically books a viewing appointment via `book_viewing_appointment()` RPC.
   */
  async bookViewing(
    context: TenantContext,
    request: BookAppointmentRequest,
    options: { idempotencyKey: string; signal?: AbortSignal }
  ): Promise<AppointmentActionResponse> {
    if (options?.signal?.aborted) {
      throw new Error('Book viewing operation was aborted.');
    }

    if (!options.idempotencyKey || !UUID_V4.test(options.idempotencyKey)) {
      throw new Error('A valid UUIDv4 idempotency key is required to book a viewing.');
    }

    const client = await this.getClient(context);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error }: any = await client.rpc('book_viewing_appointment', {
      p_lead_id: request.leadId,
      p_start_time: request.startTime,
      p_end_time: request.endTime,
      p_idempotency_key: options.idempotencyKey,
      p_appointment_type: request.appointmentType ?? 'in_person_viewing',
      p_property_id: request.propertyId ?? null,
      p_conversation_id: request.conversationId ?? null,
      p_meeting_location: request.meetingLocation ?? null,
      p_notes: request.notes ?? null,
    });

    if (error) {
      throw new Error(error.message ?? DB_ERROR);
    }

    if (!data) {
      throw new Error(DB_ERROR);
    }

    const parsed = appointmentRowSchema.safeParse(data);
    if (!parsed.success) {
      throw new Error(DB_ERROR);
    }

    const appointment = parsed.data as Appointment;
    return {
      appointment,
      message:
        appointment.status === 'confirmed'
          ? 'Viewing booked and confirmed successfully.'
          : 'Viewing reserved pending agency confirmation.',
    };
  }

  /**
   * Atomically reschedules a viewing appointment via `reschedule_viewing_appointment()` RPC.
   */
  async rescheduleViewing(
    context: TenantContext,
    request: RescheduleAppointmentRequest,
    options: { idempotencyKey: string; signal?: AbortSignal }
  ): Promise<AppointmentActionResponse> {
    if (options?.signal?.aborted) {
      throw new Error('Reschedule viewing operation was aborted.');
    }

    if (!options.idempotencyKey || !UUID_V4.test(options.idempotencyKey)) {
      throw new Error('A valid UUIDv4 idempotency key is required to reschedule a viewing.');
    }

    const client = await this.getClient(context);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error }: any = await client.rpc('reschedule_viewing_appointment', {
      p_appointment_id: request.appointmentId,
      p_new_start_time: request.newStartTime,
      p_new_end_time: request.newEndTime,
      p_idempotency_key: options.idempotencyKey,
      p_notes: request.notes ?? null,
    });

    if (error) {
      throw new Error(error.message ?? DB_ERROR);
    }

    if (!data) {
      throw new Error(DB_ERROR);
    }

    const parsed = appointmentRowSchema.safeParse(data);
    if (!parsed.success) {
      throw new Error(DB_ERROR);
    }

    const appointment = parsed.data as Appointment;
    return {
      appointment,
      message: 'Viewing rescheduled successfully.',
    };
  }

  /**
   * Confirms a pending appointment via `confirm_viewing_appointment()` RPC.
   */
  async confirmViewing(
    context: TenantContext,
    request: ConfirmAppointmentRequest,
    options: { idempotencyKey: string; signal?: AbortSignal }
  ): Promise<AppointmentActionResponse> {
    if (options?.signal?.aborted) {
      throw new Error('Confirm viewing operation was aborted.');
    }

    if (!options.idempotencyKey || !UUID_V4.test(options.idempotencyKey)) {
      throw new Error('A valid UUIDv4 idempotency key is required to confirm a viewing.');
    }

    const client = await this.getClient(context);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error }: any = await client.rpc('confirm_viewing_appointment', {
      p_appointment_id: request.appointmentId,
      p_idempotency_key: options.idempotencyKey,
    });

    if (error) {
      throw new Error(error.message ?? DB_ERROR);
    }

    if (!data) {
      throw new Error(DB_ERROR);
    }

    const parsed = appointmentRowSchema.safeParse(data);
    if (!parsed.success) {
      throw new Error(DB_ERROR);
    }

    const appointment = parsed.data as Appointment;
    return {
      appointment,
      message: 'Viewing confirmed successfully.',
    };
  }

  /**
   * Cancels an appointment via `cancel_viewing_appointment()` RPC.
   */
  async cancelViewing(
    context: TenantContext,
    request: CancelAppointmentRequest,
    options: { idempotencyKey: string; signal?: AbortSignal }
  ): Promise<AppointmentActionResponse> {
    if (options?.signal?.aborted) {
      throw new Error('Cancel viewing operation was aborted.');
    }

    if (!options.idempotencyKey || !UUID_V4.test(options.idempotencyKey)) {
      throw new Error('A valid UUIDv4 idempotency key is required to cancel a viewing.');
    }

    const client = await this.getClient(context);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error }: any = await client.rpc('cancel_viewing_appointment', {
      p_appointment_id: request.appointmentId,
      p_idempotency_key: options.idempotencyKey,
      p_cancellation_reason: request.cancellationReason ?? null,
    });

    if (error) {
      throw new Error(error.message ?? DB_ERROR);
    }

    if (!data) {
      throw new Error(DB_ERROR);
    }

    const parsed = appointmentRowSchema.safeParse(data);
    if (!parsed.success) {
      throw new Error(DB_ERROR);
    }

    const appointment = parsed.data as Appointment;
    return {
      appointment,
      message: 'Viewing cancelled successfully.',
    };
  }
}
