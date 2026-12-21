import 'server-only';

import { getDemoAgencyDatabaseConfig, getServerEnv, getSessionSigningConfig, getVaultEncryptionConfig, getZohoOAuthConfig, type DemoAgencyDatabaseConfig, type SessionSigningConfig, type VaultEncryptionConfig, type ZohoOAuthConfig } from '../../lib/env.ts';
import { createChatHandler } from '../../lib/api/chat-handler.ts';
import { createLeadContactHandler } from '../../lib/api/lead-contact-handler.ts';
import { createDemoSessionInitHandler } from '../../lib/api/demo-session-init-handler.ts';
import { createSessionRestoreHandler } from '../../lib/api/session-restore-handler.ts';
import { OriginValidator } from '../../lib/security/origin.ts';
import { ChatService } from '../chat/chat-service.ts';
import { AIEngine } from '../chat/ai-engine.ts';
import { TurnMutex } from '../chat/turn-mutex.ts';
import { GeminiProvider } from '../../providers/ai/gemini-provider.ts';
import { DemoPropertyService } from './demo-property-service.ts';
import { SupabaseConversationStore } from './supabase-conversation-store.ts';
import { SupabaseLeadService } from './supabase-lead-service.ts';
import { parseAgencySettingsRow } from '../tenant/agency-settings-repository.ts';
import { createSupabaseRestHeaders } from '../../lib/supabase-rest-headers.ts';
import { DEMO_AGENCY_EMBED_TOKEN, DEMO_AGENCY_ID } from './demo-agency-identity.ts';
import type { AgencySettings } from '../../types/database.ts';
import type { ChatResponse } from '../../types/api.ts';
import type { LeadContactCaptureResponse } from '../../types/leads.ts';
import type { IIdempotencyManager, IdempotencyCheckResult, IConversationStore } from '../../types/chat.ts';
import type { ILeadService, IAppointmentService } from '../../types/services.ts';
import type { ITenantResolver, TenantContext } from '../../types/tenant.ts';
import type { IAIProvider } from '../../types/providers.ts';

const AGENCY_SETTINGS_COLUMNS = [
  'id', 'is_singleton', 'agency_name', 'brand_color', 'logo_url', 'primary_contact_email',
  'primary_contact_phone', 'timezone', 'default_currency', 'assistant_name',
  'assistant_instructions', 'assistant_personality', 'operating_hours',
  'qualification_criteria', 'fallback_contact_info', 'created_at', 'updated_at',
].join(',');
const SETTINGS_ERROR = 'Demo Agency settings are temporarily unavailable.';
const RUNTIME_ERROR = 'The Fixed Demo Agency runtime is not configured.';

export interface DemoRuntimeOptions {
  databaseConfig?: DemoAgencyDatabaseConfig;
  appUrl?: string;
  signingConfig?: SessionSigningConfig;
  fetcher?: typeof fetch;
  provider?: IAIProvider;
  conversationStore?: IConversationStore;
  leadService?: ILeadService;
  vaultConfig?: VaultEncryptionConfig;
  zohoConfig?: ZohoOAuthConfig;
  getAgencySettings?: () => Promise<AgencySettings>;
  now?: () => number;
  nodeEnv?: string;
}

export interface DemoRuntime {
  appOrigin: string;
  signingConfig: SessionSigningConfig;
  conversationStore: IConversationStore;
  chatService: ChatService;
  tenantResolver: ITenantResolver;
  getAgencySettings(): Promise<AgencySettings>;
  handleSessionInit(request: Request): Promise<Response>;
  handleSessionRestore(request: Request): Promise<Response>;
  handleChat(request: Request): Promise<Response>;
  handleLeadContact(request: Request): Promise<Response>;
  handleOptions(request: Request): Response;
}

async function readAgencySettings(config: DemoAgencyDatabaseConfig, fetcher: typeof fetch): Promise<AgencySettings> {
  const hostname = (() => { try { return new URL(config.supabaseUrl).hostname; } catch { return ''; } })();
  const projectCandidate = hostname.split('.')[0] ?? '';
  const projectRef = /^[a-z0-9]{8,32}$/.test(projectCandidate) ? projectCandidate : null;
  const configFields = {
    urlConfigured: typeof config.supabaseUrl === 'string' && config.supabaseUrl.length > 0,
    serviceRoleKeyConfigured: typeof config.serviceRoleKey === 'string' && config.serviceRoleKey.length > 0,
    projectRef,
  };
  const diagnose = (category: string, status?: number) => console.error(JSON.stringify({
    event: 'demo_agency_settings_diagnostic', category, ...configFields,
    ...(typeof status === 'number' ? { status } : {}),
  }));
  const endpoint = new URL('/rest/v1/agency_settings', config.supabaseUrl);
  endpoint.searchParams.set('select', AGENCY_SETTINGS_COLUMNS);
  endpoint.searchParams.set('is_singleton', 'eq.true');
  endpoint.searchParams.set('limit', '2');
  let response: Response;
  try {
    response = await fetcher(endpoint, {
      method: 'GET',
      cache: 'no-store',
      headers: createSupabaseRestHeaders(config.serviceRoleKey, {
        Accept: 'application/json',
      }),
    });
  } catch {
    diagnose('fetch_exception');
    throw new Error(SETTINGS_ERROR);
  }
  if (!response.ok) {
    diagnose('http_error', response.status);
    throw new Error(SETTINGS_ERROR);
  }
  let payload: unknown;
  try {
    payload = await response.json() as unknown;
  } catch {
    diagnose('invalid_json');
    throw new Error(SETTINGS_ERROR);
  }
  if (!Array.isArray(payload) || payload.length !== 1) {
    diagnose('unexpected_row_count');
    throw new Error(SETTINGS_ERROR);
  }
  try {
    return parseAgencySettingsRow(payload[0]);
  } catch {
    diagnose('settings_schema_invalid');
    throw new Error(SETTINGS_ERROR);
  }
}

class StoreBackedIdempotencyManager implements IIdempotencyManager<ChatResponse> {
  private readonly store: IConversationStore;

  constructor(store: IConversationStore) {
    this.store = store;
  }

  async check(agencyId: string, conversationId: string, key: string, fingerprint: string): Promise<IdempotencyCheckResult<ChatResponse>> {
    const turn = await this.store.findTurnByIdempotencyKey(agencyId, conversationId, key);
    if (!turn) return { state: 'new' };
    if (turn.requestFingerprint !== fingerprint) return { state: 'mismatch' };
    if (turn.status === 'completed') {
      const cachedResponse = turn.response ?? turn.metadata?.response;
      return cachedResponse ? { state: 'completed', cachedResponse } : { state: 'mismatch' };
    }
    if (turn.status === 'recovery_required') return { state: 'recovery_required', reason: turn.recoveryReason ?? 'Manual recovery is required.' };
    return { state: 'in_flight' };
  }

  async reserve(agencyId: string, conversationId: string, key: string, fingerprint: string): Promise<boolean> {
    const reservation = await this.store.reserveTurn(agencyId, conversationId, key, fingerprint);
    return reservation.state === 'reserved';
  }

  async complete(agencyId: string, conversationId: string, key: string, fingerprint: string, response: ChatResponse): Promise<void> {
    const turn = await this.store.findTurnByIdempotencyKey(agencyId, conversationId, key);
    const persisted = turn?.response ?? turn?.metadata?.response;
    if (!turn || turn.status !== 'completed' || turn.requestFingerprint !== fingerprint ||
        !persisted || JSON.stringify(persisted) !== JSON.stringify(response)) {
      throw new Error('The durable conversation turn completion could not be verified.');
    }
  }

  async markRecoveryRequired(agencyId: string, conversationId: string, key: string, fingerprint: string, reason: string): Promise<void> {
    await this.store.markTurnRecoveryRequired(agencyId, conversationId, key, fingerprint, reason);
  }

  async release(agencyId: string, conversationId: string, key: string): Promise<void> {
    const turn = await this.store.findTurnByIdempotencyKey(agencyId, conversationId, key);
    if (turn?.status === 'in_flight') {
      await this.store.releaseTurn(agencyId, conversationId, key, turn.requestFingerprint);
    }
  }
}

/**
 * The consent RPC owns durable contact-capture idempotency. This adapter keeps
 * the generic HTTP handler contract without introducing a process-local source
 * of truth that could disagree across server instances.
 */
class DatabaseAuthoritativeContactIdempotency implements IIdempotencyManager<LeadContactCaptureResponse> {
  async check(): Promise<IdempotencyCheckResult<LeadContactCaptureResponse>> { return { state: 'new' }; }
  async reserve(): Promise<boolean> { return true; }
  async complete(): Promise<void> { /* The consent procedure committed the authoritative result. */ }
  async markRecoveryRequired(): Promise<void> { /* The next same-key call recovers through the consent procedure. */ }
  async release(): Promise<void> { /* No local reservation exists to release. */ }
}

function unavailableService<T extends object>(): T {
  const fail = async (): Promise<never> => { throw new Error('This workflow is not configured for the Fixed Demo Agency.'); };
  return new Proxy({}, { get: () => fail }) as T;
}

export function createDemoRuntime(options: DemoRuntimeOptions = {}): DemoRuntime {
  const diagnoseConfiguration = (category: 'missing_configuration' | 'invalid_configuration', url: string | undefined, keyConfigured: boolean) => {
    let projectRef: string | null = null;
    try {
      const candidate = new URL(url ?? '').hostname.split('.')[0] ?? '';
      if (/^[a-z0-9]{20}$/.test(candidate)) projectRef = candidate;
    } catch { /* Invalid configuration has no safe project reference. */ }
    console.error(JSON.stringify({ event: 'demo_agency_settings_diagnostic', category, urlConfigured: Boolean(url?.trim()), serviceRoleKeyConfigured: keyConfigured, projectRef }));
  };
  let env: ReturnType<typeof getServerEnv>;
  try {
    env = getServerEnv();
  } catch {
    const url = process.env.DEMO_AGENCY_SUPABASE_URL;
    const keyConfigured = Boolean(process.env.DEMO_AGENCY_SUPABASE_SERVICE_ROLE_KEY?.trim());
    const category = !url?.trim() || !keyConfigured ? 'missing_configuration' : 'invalid_configuration';
    diagnoseConfiguration(category, url, keyConfigured);
    throw new Error(RUNTIME_ERROR);
  }
  let databaseConfig: DemoAgencyDatabaseConfig | undefined;
  try {
    databaseConfig = options.databaseConfig ?? getDemoAgencyDatabaseConfig() ?? undefined;
  } catch {
    diagnoseConfiguration('invalid_configuration', env.DEMO_AGENCY_SUPABASE_URL, Boolean(env.DEMO_AGENCY_SUPABASE_SERVICE_ROLE_KEY?.trim()));
    throw new Error(RUNTIME_ERROR);
  }
  if (!databaseConfig) {
    diagnoseConfiguration('missing_configuration', env.DEMO_AGENCY_SUPABASE_URL, Boolean(env.DEMO_AGENCY_SUPABASE_SERVICE_ROLE_KEY?.trim()));
    throw new Error(RUNTIME_ERROR);
  }
  const geminiApiKey = env.GEMINI_API_KEY;
  if (!options.provider && !geminiApiKey?.trim()) throw new Error(RUNTIME_ERROR);
  const signingConfig = options.signingConfig ?? getSessionSigningConfig(env);
  const appUrl = options.appUrl ?? env.APP_URL;
  let parsedAppUrl: URL;
  try {
    parsedAppUrl = new URL(appUrl);
    if (!['http:', 'https:'].includes(parsedAppUrl.protocol) || parsedAppUrl.username || parsedAppUrl.password) throw new Error('invalid');
  } catch {
    throw new Error(RUNTIME_ERROR);
  }
  const appOrigin = parsedAppUrl.origin;
  const fetcher = options.fetcher ?? fetch;
  const getAgencySettings = options.getAgencySettings ?? (() => readAgencySettings(databaseConfig, fetcher));
  const conversationStore = options.conversationStore ?? new SupabaseConversationStore(databaseConfig, fetcher);

  // Resolve Zoho + vault config optionally; CRM sync fires best-effort if both are set.
  let vaultConfig: VaultEncryptionConfig | undefined;
  let zohoConfig: ZohoOAuthConfig | undefined;
  if (!options.leadService) {
    try { vaultConfig = options.vaultConfig ?? getVaultEncryptionConfig(); } catch { /* not configured */ }
    try { zohoConfig = options.zohoConfig ?? getZohoOAuthConfig(env); } catch { /* not configured */ }
  }

  const leadService = options.leadService ?? new SupabaseLeadService(databaseConfig, fetcher, { vaultConfig, zohoConfig });
  const propertyService = new DemoPropertyService(databaseConfig, fetcher);
  const provider = options.provider ?? new GeminiProvider();
  const aiEngine = new AIEngine(provider, {
    propertyService,
    leadService,
    qualificationMode: 'conversation_history',
    availabilityEnabled: false,
    appointmentService: unavailableService<IAppointmentService>(),
  });
  const chatService = new ChatService({
    aiEngine,
    conversationStore,
    turnMutex: new TurnMutex(),
    idempotencyManager: new StoreBackedIdempotencyManager(conversationStore),
    getAgencySettings,
    requireAgencySettings: true,
  });

  const fixedContext = (agencyName: string, timezone: string): TenantContext => ({
    agency: {
      id: DEMO_AGENCY_ID,
      slug: 'uqabai-demo-agency',
      name: agencyName,
      verifiedDomains: [parsedAppUrl.hostname],
      status: 'active',
      rateLimitRpm: 60,
      monthlyMessageQuota: 0,
      currentMonthMessageCount: 0,
      timezone,
    },
    resolvedAt: new Date(),
  });

  const tenantResolver: ITenantResolver = {
    async resolveTenant(request) {
      if (request.embedToken !== DEMO_AGENCY_EMBED_TOKEN) {
        return { success: false, code: 'TOKEN_INVALID', message: 'Demo agency identifier is invalid.' };
      }
      if (request.origin !== appOrigin) {
        return { success: false, code: 'DOMAIN_UNAUTHORIZED', message: 'This origin is not authorized for the Fixed Demo Agency.' };
      }
      try {
        const settings = await getAgencySettings();
        return { success: true, context: fixedContext(settings.agency_name, settings.timezone) };
      } catch {
        return { success: false, code: 'REGISTRY_UNAVAILABLE', message: SETTINGS_ERROR };
      }
    },
  };

  const handleSessionInit = createDemoSessionInitHandler({
    databaseConfig, appOrigin, signingConfig, getAgencySettings, fetcher, now: options.now,
  });
  const handleSessionRestore = createSessionRestoreHandler({
    tenantResolver,
    conversationStore,
    signingConfig,
    getAgencySettings: () => getAgencySettings(),
    originValidator: new OriginValidator(),
    nodeEnv: options.nodeEnv ?? env.NODE_ENV,
    now: options.now,
  });
  const handleChat = createChatHandler({
    tenantResolver,
    chatService,
    signingConfig,
    originValidator: new OriginValidator(),
    nodeEnv: options.nodeEnv ?? env.NODE_ENV,
    now: options.now,
  });
  const handleLeadContact = createLeadContactHandler({
    tenantResolver,
    leadService,
    idempotencyManager: new DatabaseAuthoritativeContactIdempotency(),
    signingConfig,
    originValidator: new OriginValidator(),
    nodeEnv: options.nodeEnv ?? env.NODE_ENV,
    now: options.now,
  });

  return {
    appOrigin, signingConfig, conversationStore, chatService, tenantResolver, getAgencySettings,
    handleSessionInit, handleSessionRestore, handleChat, handleLeadContact,
    handleOptions(request) {
      const origin = request.headers.get('origin');
      if (origin !== appOrigin) return new Response(null, { status: 204, headers: { Vary: 'Origin' } });
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': appOrigin,
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, X-Session-Token, Idempotency-Key, X-Idempotency-Key',
          'Access-Control-Max-Age': '86400',
          Vary: 'Origin',
        },
      });
    },
  };
}

let cachedDemoRuntime: DemoRuntime | null = null;

export function getDemoRuntime(): DemoRuntime {
  if (typeof window !== 'undefined') throw new Error(RUNTIME_ERROR);
  if (!cachedDemoRuntime) cachedDemoRuntime = createDemoRuntime();
  return cachedDemoRuntime;
}

export function resetDemoRuntimeForTesting(): void {
  cachedDemoRuntime = null;
}
