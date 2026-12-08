/**
 * UqabAI Real Estate AI Assistant - Lead Qualification Module
 * 
 * Responsible for prospect profile capture, qualification state tracking,
 * budget & location preference scoring, and event emission to the outbox.
 */

export type { ILeadService } from '../../types/services.ts';
export { TenantLeadService, type TenantLeadServiceDependencies } from './tenant-lead-service.ts';
