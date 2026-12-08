/**
 * UqabAI Real Estate AI Assistant - Appointment Booking Module
 * 
 * Responsible for booking and rescheduling viewing appointments.
 * CRITICAL INVARIANT: All bookings and reschedulings execute strictly through
 * the database stored procedures `book_viewing_appointment()` and
 * `reschedule_viewing_appointment()`. Direct table inserts are strictly prohibited.
 */

export type { IAppointmentService } from '../../types/services.ts';
export { TenantAppointmentService, type TenantAppointmentServiceDependencies } from './tenant-appointment-service.ts';
