/**
 * UqabAI Real Estate AI Assistant - Property Catalog Module
 * 
 * Responsible for grounded listing search, structured filtering, property detail
 * retrieval, and image resolution against the agency's dedicated database.
 * ZERO HALLUCINATION RULE: Operates strictly against verified catalog data.
 */

export type { IPropertyService } from '../../types/services.ts';
export { TenantPropertyService, type TenantPropertyServiceDependencies } from './tenant-property-service.ts';
