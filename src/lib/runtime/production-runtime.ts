/**
 * UqabAI Real Estate AI Assistant - Production Runtime Composition Root
 *
 * Server-only factory that constructs all services needed to serve a real
 * tenant request. Stateless infrastructure singletons are created once per
 * process (via `createProductionInfrastructure`). Per-request services are
 * composed fresh for each request (via `createProductionRequestServices`).
 *
 * ARCHITECTURE INVARIANTS:
 * - Every tenant context MUST originate from trusted server-side resolution.
 *   Never accept an agency ID or database credential from browser input.
 * - Dedicated agency databases have NO `agency_id` column in business tables.
 * - Service role key and direct Postgres password are distinct credentials;
 *   never conflate them.
 * - Demo modules MUST NOT be imported here.
 * - This module MUST NOT be imported from client-side code.
 * - Required configuration failures are reported eagerly (fail-closed).
 * - No process-global caches of tenant clients or resolved credentials.
 *
 * DEPENDENCY GAPS (as of Phase 9K.1):
 * Production implementations of IPropertyService, ILeadService, and
 * IAppointmentService do NOT exist. Callers must supply them when available,
 * or refuse to serve requests that require those tool services. Silently
 * substituting demo implementations is prohibited by this contract.
 */
import 'server-only';

import {
  getCentralRegistryDatabaseConfig,
  getSessionSigningConfig,
} from '../env.ts';
import { createDeploymentTenantDatabaseCredentialKeySource } from '../security/tenant-database-credential-key-source.ts';
import {
  createCentralRegistryDistributedRateLimiter,
  type IDistributedRateLimiter,
} from '../security/distributed-rate-limiter.ts';
import { CentralRegistryTenantRepository } from '../../modules/tenant/central-registry-tenant-repository.ts';
import {
  CentralRegistryTenantCredentialResolver,
  createCentralRegistryTenantCredentialResolver,
} from '../../modules/tenant/central-registry-tenant-credential-resolver.ts';
import {
  SupabaseTenantConnectionFactory,
  createSupabaseTenantConnectionFactory,
} from '../../modules/tenant/supabase-tenant-connection-factory.ts';
import {
  SupabaseTenantConversationStore,
  TenantConversationIdempotencyManager,
} from '../../modules/tenant/supabase-tenant-conversation-store.ts';
import {
  TenantSessionService,
  SupabaseTenantSessionRepository,
} from '../../modules/tenant/tenant-session-service.ts';
import {
  TenantLeadConsentService,
  SupabaseTenantLeadConsentRepository,
} from '../../modules/tenant/tenant-lead-consent-service.ts';
import { RegistryTenantResolver } from '../../modules/tenant/registry-tenant-resolver.ts';
import {
  createCentralRegistryAgencyMessageQuotaRepository,
  type IAgencyMessageQuotaRepository,
} from '../../modules/tenant/central-registry-agency-message-quota.ts';
import { GeminiProvider } from '../../providers/ai/gemini-provider.ts';
import { createAIEngine } from '../../modules/chat/ai-engine.ts';
import { ChatService } from '../../modules/chat/chat-service.ts';
import { TurnMutex } from '../../modules/chat/turn-mutex.ts';
import { TenantPropertyService } from '../../modules/properties/tenant-property-service.ts';
import { TenantLeadService } from '../../modules/leads/tenant-lead-service.ts';
import { TenantAppointmentService } from '../../modules/appointments/tenant-appointment-service.ts';
import { SupabaseTenantAgencySettingsRepository } from '../../modules/tenant/agency-settings-repository.ts';
import type { ITenantConnectionFactory, ITenantDatabaseClient, TenantContext } from '../../types/tenant.ts';
import type {
  IPropertyService,
  ILeadService,
  IAppointmentService,
  IChatService,
} from '../../types/services.ts';
import type { IAIProvider } from '../../types/providers.ts';
import type { ToolExecutorServices } from '../../modules/chat/tool-executor.ts';

// ============================================================================
// PROCESS-GLOBAL INFRASTRUCTURE (safe to share across requests)
// ============================================================================

/**
 * Stateless infrastructure singletons that are safe to reuse across requests.
 * No tenant-scoped state is held here. Create once per process.
 */
export interface ProductionInfrastructure {
  /** Central Registry read-only repository for tenant record lookup. */
  registry: CentralRegistryTenantRepository;
  /** Resolves encrypted tenant database credentials from the Central Registry vault. */
  credentialResolver: CentralRegistryTenantCredentialResolver;
  /** Constructs a fresh, scoped tenant database client per resolved tenant context. */
  connectionFactory: SupabaseTenantConnectionFactory;
  /** Active platform-wide AI provider (Google Gemini). */
  aiProvider: IAIProvider;
  /** Platform-wide Gemini AI provider. */
  geminiProvider?: GeminiProvider;
  /** Distributed rate limiter backed by Central Registry RPC storage. */
  rateLimiter: IDistributedRateLimiter;
  /** Idempotent monthly message quota reservation repository. */
  quotaRepository: IAgencyMessageQuotaRepository;
  /**
   * Process-local per-conversation turn serialization.
   * Process-global by design; shared safely across requests.
   */
  turnMutex: TurnMutex;
  /** Resolves a TenantContext from an embed token and request origin. */
  tenantResolver: RegistryTenantResolver;
}

/**
 * Constructs all stateless production infrastructure.
 *
 * Calls `getCentralRegistryDatabaseConfig()` eagerly to fail fast if required
 * environment variables are missing or malformed.
 *
 * Safe to call once at module or cold-start time and reuse the result.
 */
export function createProductionInfrastructure(options?: {
  aiProvider?: IAIProvider;
  geminiProvider?: GeminiProvider;
}): ProductionInfrastructure {
  // Eagerly validate required Central Registry config; throws if missing.
  getCentralRegistryDatabaseConfig();

  // Tenant database credential key source (reads TENANT_DB_CREDENTIAL_KEYRING).
  const tenantDbKeySource = createDeploymentTenantDatabaseCredentialKeySource();

  // Central Registry tenant record repository (stateless; uses getCentralRegistryDatabaseConfig lazily).
  const registry = new CentralRegistryTenantRepository();

  // Credential resolver: decrypts Supabase service-role key from vault records.
  const credentialResolver = createCentralRegistryTenantCredentialResolver(
    registry,
    { keySource: tenantDbKeySource },
  );

  // Connection factory: composes registry + credentials to produce a fresh
  // scoped database client per tenant context (no caching).
  const connectionFactory = createSupabaseTenantConnectionFactory(
    registry,
    credentialResolver,
  );

  // Active AI provider: Google Gemini is instantiated directly as the exclusive production AI provider.
  // Options allow injecting test doubles/stubs.
  let aiProvider: IAIProvider;
  let geminiProvider: GeminiProvider | undefined = options?.geminiProvider;

  if (options?.aiProvider) {
    aiProvider = options.aiProvider;
    if (options.aiProvider instanceof GeminiProvider) {
      geminiProvider = options.aiProvider;
    }
  } else if (options?.geminiProvider) {
    aiProvider = options.geminiProvider;
    geminiProvider = options.geminiProvider;
  } else {
    // Exclusive production provider: Google Gemini
    geminiProvider = new GeminiProvider();
    aiProvider = geminiProvider;
  }
  // Distributed rate limiter backed by Central Registry RPC.
  const rateLimiter = createCentralRegistryDistributedRateLimiter();

  // Monthly message quota reservation repository.
  const quotaRepository = createCentralRegistryAgencyMessageQuotaRepository();

  // Process-local per-conversation turn serialization mutex.
  const turnMutex = new TurnMutex();

  // Registry-backed tenant resolver.
  const tenantResolver = new RegistryTenantResolver({ repository: registry });

  return {
    registry,
    credentialResolver,
    connectionFactory,
    aiProvider,
    ...(geminiProvider ? { geminiProvider } : {}),
    rateLimiter,
    quotaRepository,
    turnMutex,
    tenantResolver,
  };
}

// ============================================================================
// PER-REQUEST SERVICES
// ============================================================================

/**
 * Per-request services constructed fresh for each tenant request.
 * None of these may be reused across requests or tenants.
 */
export interface ProductionRequestServices {
  /** The primary conversational AI service for this request. */
  chatService: IChatService;
  /** Tenant session initialization, validation, and revocation. */
  sessionService: TenantSessionService;
  /** Verified lead capture with session validation and explicit consent. */
  leadConsentService: TenantLeadConsentService;
  /**
   * The shared connection factory, exposed for route handlers that need to
   * obtain additional tenant-scoped database clients within the same request.
   * Must not be used to bypass tenant resolution.
   */
  connectionFactory: ITenantConnectionFactory;
}

/**
 * Production tool service dependencies.
 *
 * Implemented in Phase 9K.2 via `TenantPropertyService`, `TenantLeadService`,
 * and `TenantAppointmentService`.
 */
export interface ProductionToolServiceDependencies {
  /** Property search and detail retrieval scoped to the agency database. */
  propertyService: IPropertyService;

  /** Lead qualification and consent-compliant contact capture. */
  leadService: ILeadService;

  /** Viewing slot discovery, atomic booking, rescheduling, and cancellation. */
  appointmentService: IAppointmentService;
}

/**
 * Constructs production tenant-scoped tool services for a resolved database client.
 */
export function createProductionToolServices(
  dbClient: ITenantDatabaseClient,
): ProductionToolServiceDependencies {
  return {
    propertyService: new TenantPropertyService({ client: dbClient }),
    leadService: new TenantLeadService({ client: dbClient }),
    appointmentService: new TenantAppointmentService({ client: dbClient }),
  };
}

/**
 * Constructs per-request production services for a single tenant request.
 *
 * Calls `connectionFactory.getDatabaseClient(context)` to obtain a fresh
 * scoped tenant database client. This re-validates registry and credentials
 * on every call — no caching across requests.
 *
 * If `toolDeps` are not supplied, concrete production services are constructed
 * using `createProductionToolServices(dbClient)`. Callers may supply partial
 * or complete overrides for testing or stubbing.
 *
 * @param context  - Trusted TenantContext resolved server-side from registry.
 * @param infra    - Stateless infrastructure singletons from `createProductionInfrastructure`.
 * @param toolDeps - Optional overrides for tool dependencies.
 */
export async function createProductionRequestServices(
  context: TenantContext,
  infra: ProductionInfrastructure,
  toolDeps?: Partial<ProductionToolServiceDependencies>,
): Promise<ProductionRequestServices> {
  // 1. Obtain a fresh, request-scoped tenant database client.
  //    Re-resolves registry + credentials each call. Never reused across requests.
  const dbClient = await infra.connectionFactory.getDatabaseClient(context);
  const agencySettingsRepository = new SupabaseTenantAgencySettingsRepository(dbClient);

  // 2. Conversation persistence: scoped to this request's db client.
  const conversationStore = new SupabaseTenantConversationStore(dbClient);

  // 3. Durable idempotency: wraps the conversation store.
  const idempotencyManager = new TenantConversationIdempotencyManager(conversationStore);

  // 4. Compose tool executor services.
  //    Defaults to concrete production tenant services unless explicitly overridden.
  const defaultTools = createProductionToolServices(dbClient);
  const resolvedTools: ProductionToolServiceDependencies = {
    propertyService: toolDeps?.propertyService ?? defaultTools.propertyService,
    leadService: toolDeps?.leadService ?? defaultTools.leadService,
    appointmentService: toolDeps?.appointmentService ?? defaultTools.appointmentService,
  };

  const toolExecutorServices: ToolExecutorServices = {
    propertyService: resolvedTools.propertyService,
    leadService: resolvedTools.leadService,
    appointmentService: resolvedTools.appointmentService,
    qualificationMode: 'conversation_history',
  };

  // 5. Create AIEngine with the active platform AI provider.
  const aiProvider = infra.aiProvider ?? infra.geminiProvider;
  if (!aiProvider) {
    throw new Error('ProductionInfrastructure is missing an AI provider.');
  }
  const aiEngine = createAIEngine(aiProvider, toolExecutorServices);

  // 6. Compose ChatService with request-scoped store + idempotency and the
  //    process-global TurnMutex (shared safely across concurrent requests).
  const chatService = new ChatService({
    aiEngine,
    conversationStore,
    turnMutex: infra.turnMutex,
    idempotencyManager,
    getAgencySettings: (resolvedContext) => agencySettingsRepository.getSettings(resolvedContext),
    requireAgencySettings: true,
  });

  // 9. Session signing config — eagerly validated from env on every call.
  //    Throws if SESSION_SIGNING_KEYS or SESSION_ACTIVE_KID is missing.
  const signingConfig = getSessionSigningConfig();

  // 10. Tenant session service (session init, validation, revocation).
  //     Uses the shared connection factory; constructs a fresh db client per operation.
  const sessionRepository = new SupabaseTenantSessionRepository();
  const sessionService = new TenantSessionService({
    connectionFactory: infra.connectionFactory,
    repository: sessionRepository,
    rateLimiter: infra.rateLimiter,
    signingConfig,
  });

  // 11. Lead consent service (verified capture with session validation).
  const leadConsentRepository = new SupabaseTenantLeadConsentRepository();
  const leadConsentService = new TenantLeadConsentService({
    connectionFactory: infra.connectionFactory,
    sessions: sessionService,
    repository: leadConsentRepository,
  });

  return {
    chatService,
    sessionService,
    leadConsentService,
    connectionFactory: infra.connectionFactory,
  };
}

// ============================================================================
// LAZY SINGLETON INFRASTRUCTURE ACCESSOR
// ============================================================================

let sharedProductionInfrastructure: ProductionInfrastructure | null = null;

/**
 * Returns the process-global ProductionInfrastructure singleton, creating it lazily
 * on first access. Throws if Central Registry configuration is missing from env.
 */
export function getProductionInfrastructure(): ProductionInfrastructure {
  if (!sharedProductionInfrastructure) {
    sharedProductionInfrastructure = createProductionInfrastructure();
  }
  return sharedProductionInfrastructure;
}

/**
 * Resets the cached singleton (for tests).
 */
export function resetProductionInfrastructure(): void {
  sharedProductionInfrastructure = null;
}
