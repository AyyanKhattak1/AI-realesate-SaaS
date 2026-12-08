/**
 * UqabAI Real Estate AI Assistant - Property Source Provider Abstraction
 * 
 * Defines provider contracts for property data extraction (website scrapers,
 * CRM feeds, MLS APIs), keeping connector implementation separate from the catalog.
 */

export type {
  ExtractedPropertyListing,
  ExtractionJobConfig,
  ExtractionResult,
  IPropertyDataSource,
} from '../../types/providers';

