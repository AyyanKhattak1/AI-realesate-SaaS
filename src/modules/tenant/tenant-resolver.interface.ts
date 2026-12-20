/**
 * UqabAI Real Estate AI Assistant - Tenant Resolver Interface & Public Identifier Semantics
 * 
 * Defines the contract for resolving an incoming request to an isolated agency context.
 * 
 * ============================================================================
 * PUBLIC WIDGET IDENTIFIER SPECIFICATION (embedToken):
 * ============================================================================
 * 1. WHAT IT IDENTIFIES:
 *    - The `embedToken` (e.g. 'uqab_live_pk_9a8f2...') is a public routing identifier.
 *    - It identifies which agency tenant record to look up in the Central Tenant Registry.
 * 
 * 2. WHAT IT IS ALLOWED TO REVEAL:
 *    - Allows the backend to retrieve public, embed-safe agency presentation data
 *      (agency name, logo URL, brand color, assistant name, operating hours)
 *      required for the chat widget UI to render on the agency's website.
 *    - It NEVER reveals database connection strings, Supabase service-role keys,
 *      direct PostgreSQL passwords, vault encryption keys, or private agency credentials.
 * 
 * 3. WHAT AUTHORIZATION IT DOES NOT PROVIDE:
 *    - The embedToken is NOT an administrative credential, API secret, or user session.
 *    - It does NOT authenticate agency staff or grant access to administrative routes.
 *    - It does NOT grant direct access to the agency's Supabase database.
 *    - It does NOT permit modifying agency settings, viewing other sessions, or cross-tenant querying.
 *    - Never trust a tenant ID or agency ID supplied freely in a request body as proof
 *      of authorization; resolution must always anchor authoritatively to the verified token.
 * 
 * 4. HOW IT IS CHECKED AGAINST THE CENTRAL REGISTRY:
 *    - Server queries `central_agency_registry` matching `public_embed_token`.
 *    - Verifies agency `status = 'active'` (rejects `'suspended'`, `'revoked'`, `'pending_setup'`).
 *    - Verifies `current_month_message_count < monthly_message_quota`.
 *    - Verifies caller Origin matches `verified_domains`.
 * 
 * 5. ERROR HANDLING FOR UNKNOWN, REVOKED, OR SUSPENDED IDENTIFIERS:
 *    - Unknown / malformed token -> Rejected with `TOKEN_INVALID` (HTTP 404).
 *    - Revoked token -> Rejected with `TOKEN_REVOKED` (HTTP 403).
 *    - Suspended agency -> Rejected with `AGENCY_SUSPENDED` (HTTP 403).
 *    - Quota exceeded -> Rejected with `QUOTA_EXCEEDED` (attaches trusted `agencyId` and `verifiedDomains`).
 *    - Unconfigured/unavailable registry -> Rejected with `REGISTRY_UNAVAILABLE` (HTTP 503).
 *    - Generic client error responses avoid leaking registry schema details or database topology.
 * 
 * 6. IMPLEMENTATION STATUS (MILESTONE 2):
 *    - The Central Tenant Registry database does not exist yet.
 *    - Therefore, live tenant verification is NOT operational.
 *    - `DeferredTenantResolver` implements the interface contract and explicitly returns
 *      `REGISTRY_UNAVAILABLE` without pretending to be operational or inventing mock authentication.
 */

import type {
  ITenantResolver,
  ResolveTenantOptions,
  TenantResolutionResult,
  TenantEmbedPolicyResult,
} from '../../types/tenant';

export type { ITenantResolver, ResolveTenantOptions, TenantResolutionResult, TenantEmbedPolicyResult };

/**
 * Deferred Tenant Resolver Contract
 * 
 * Explicitly documents that live Central Tenant Registry resolution is deferred.
 * Throws or returns REGISTRY_UNAVAILABLE when invoked, preventing any fake or simulated
 * operational state before the actual database is connected.
 */
export class DeferredTenantResolver implements ITenantResolver {
  async resolveEmbedPolicy(embedToken: string): Promise<TenantEmbedPolicyResult> {
    void embedToken;
    return { success: false, code: 'REGISTRY_UNAVAILABLE', message: 'Central Tenant Registry is unavailable.', diagnosticReason: 'registry_unexpected_failure' };
  }

  async resolveTenant(options: ResolveTenantOptions): Promise<TenantResolutionResult> {
    void options; // Explicitly consumed to satisfy unused variable linters while preserving interface contract
    return {
      success: false,
      code: 'REGISTRY_UNAVAILABLE',
      message:
        'Central Tenant Registry is not yet provisioned. Tenant resolution will be connected in future milestones.',
    };
  }
}
