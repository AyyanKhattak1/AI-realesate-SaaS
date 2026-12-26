/** Server-only resolver for a viewing property's trusted conversation evidence. */
import 'server-only';

import { ConversationContext } from '../chat/conversation-context.ts';
import type { VerifiedPropertyEvidence } from '../../types/property-evidence.ts';
import type { TenantContext, ITenantConnectionFactory, ITenantDatabaseClient } from '../../types/tenant.ts';
import type { TenantSessionService } from './tenant-session-service.ts';
import { SupabaseTenantConversationStore } from './supabase-tenant-conversation-store.ts';

export type ViewingPropertyContextResult =
  | { outcome: 'resolved'; agencyId: string; sessionId: string; conversationId: string; property: VerifiedPropertyEvidence }
  | { outcome: 'invalid_session' | 'unavailable' | 'property_missing' | 'property_ambiguous' | 'property_untrusted' };

export interface TenantViewingPropertyContextResolverDependencies {
  sessions: Pick<TenantSessionService, 'validate'>;
  connectionFactory: ITenantConnectionFactory;
  conversationStoreFactory?: (client: ITenantDatabaseClient) => Pick<SupabaseTenantConversationStore, 'getHistory'>;
}

export class TenantViewingPropertyContextResolver {
  private readonly sessions: Pick<TenantSessionService, 'validate'>;
  private readonly connectionFactory: ITenantConnectionFactory;
  private readonly conversationStoreFactory: NonNullable<TenantViewingPropertyContextResolverDependencies['conversationStoreFactory']>;

  constructor(dependencies: TenantViewingPropertyContextResolverDependencies) {
    this.sessions = dependencies.sessions;
    this.connectionFactory = dependencies.connectionFactory;
    this.conversationStoreFactory = dependencies.conversationStoreFactory ?? ((client) => new SupabaseTenantConversationStore(client));
  }

  async resolve(context: TenantContext, origin: string, sessionToken: string, propertySelector?: string): Promise<ViewingPropertyContextResult> {
    const session = await this.sessions.validate(context, origin, sessionToken, 'lead_contact');
    if (session.outcome !== 'valid') return session.outcome === 'invalid_session' || session.outcome === 'origin_unauthorized' ? { outcome: 'invalid_session' } : { outcome: 'unavailable' };
    const { sid, cid, aid, ori } = session.payload;
    if (aid !== context.agency.id || ori !== origin) return { outcome: 'invalid_session' };
    try {
      const client = await this.connectionFactory.getDatabaseClient(context);
      if (client.agencyId !== aid) return { outcome: 'invalid_session' };
      const history = await this.conversationStoreFactory(client).getHistory(aid, cid);
      const conversation = new ConversationContext(aid, cid);
      conversation.loadHistory(history);
      const candidateIds = new Set<string>();
      for (const message of history) {
        if (message.role !== 'tool' || (message.name !== 'search_properties' && message.name !== 'get_property_details')) continue;
        try {
          const result = JSON.parse(message.content) as { success?: unknown; data?: { properties?: unknown; property?: unknown } };
          if (result.success !== true) continue;
          const raw = Array.isArray(result.data?.properties) ? result.data?.properties : result.data?.property ? [result.data.property] : [];
          for (const value of raw) if (value && typeof value === 'object' && typeof (value as { id?: unknown }).id === 'string') candidateIds.add((value as { id: string }).id);
        } catch { /* The conversation context's evidence validator ignores malformed tool results. */ }
      }
      const evidence = conversation.getVerifiedPropertyEvidence([...candidateIds]);
      const candidates = [...new Map(evidence.map((property) => [property.id, property])).values()];
      if (propertySelector !== undefined) {
        const selected = candidates.filter((property) => property.id === propertySelector);
        if (selected.length !== 1) return { outcome: 'property_untrusted' };
        return { outcome: 'resolved', agencyId: aid, sessionId: sid, conversationId: cid, property: selected[0] };
      }
      if (candidates.length === 0) return { outcome: 'property_missing' };
      if (candidates.length !== 1) return { outcome: 'property_ambiguous' };
      return { outcome: 'resolved', agencyId: aid, sessionId: sid, conversationId: cid, property: candidates[0] };
    } catch {
      return { outcome: 'unavailable' };
    }
  }
}
