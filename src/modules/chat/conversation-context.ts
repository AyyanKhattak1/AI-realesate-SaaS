/**
 * UqabAI Real Estate AI Assistant - Conversation Context Manager
 *
 * Manages the message history for a single chat session. Scoped strictly
 * to one agency and one conversation — never shared across sessions or tenants.
 *
 * INVARIANTS:
 * - Context is in-memory only. It does not persist across server restarts.
 * - Credentials, encryption keys, and internal configuration must never appear
 *   in model messages.
 * - Sensitive tool result fields (credentials, internal tokens) are stripped
 *   before adding tool results to history.
 * - Message history is capped to prevent context window exhaustion.
 * - Tool result messages are always paired with a preceding assistant tool-call
 *   message. Orphan tool results are rejected.
 */

import type { AIMessage, AIToolCall } from '../../types/providers';
import type { AvailableViewingSlot } from '../../types/appointments.ts';
import type { LeadQualificationCriteria } from '../../types/leads.ts';
import type { ConversationPreferencesSnapshot } from '../../types/preferences.ts';
import type { VerifiedPropertyEvidence } from '../../types/property-evidence.ts';
import {
  cloneConversationPreferencesSnapshot,
  createEmptyConversationPreferencesSnapshot,
  extractValidPreferencesSnapshotFromToolMessage,
  reconstructLatestConversationPreferences,
} from './conversation-preferences.ts';
import { validateProjectedPropertyEvidence } from './property-evidence.ts';
import { normalizeIso4217Currency } from '../../lib/validation/iso4217-currency.ts';

// ============================================================================
// CONTEXT CONFIGURATION
// ============================================================================

export interface ConversationContextConfig {
  /**
   * Maximum number of messages (user + assistant + tool) to retain.
   * When the limit is reached, the oldest non-system messages are dropped
   * in pairs (user + response) to preserve coherence.
   * Default: 40.
   */
  maxMessages?: number;
}

const DEFAULT_MAX_MESSAGES = 40;

// ============================================================================
// SENSITIVE FIELD STRIPPING
// ============================================================================

/**
 * Normalizes a field key for sensitive pattern matching.
 * Converts to lowercase and removes underscores, hyphens, and whitespace.
 */
export function normalizeSensitiveKey(key: string): string {
  return key.toLowerCase().replace(/[-_\s]/g, '');
}

/**
 * Checks whether an object key represents a sensitive field.
 * Handles mixed-case, snake_case, kebab-case, and composite variations.
 */
export function isSensitiveField(key: string): boolean {
  const norm = normalizeSensitiveKey(key);

  const exactMatches = new Set([
    'supabaseurl',
    'supabaseservicerolekey',
    'servicerolekey',
    'servicerole',
    'databasepassword',
    'dbpassword',
    'databaseurl',
    'dburl',
    'encryptionkey',
    'vaultkey',
    'apikey',
    'secret',
    'clientsecret',
    'privatekey',
    'credentials',
    'password',
    'passwd',
    'authorization',
    'accesstoken',
    'refreshtoken',
    'authtoken',
    'sessiontoken',
    'bearer',
    'connectionstring',
  ]);

  if (exactMatches.has(norm)) return true;

  // Substring checks for unequivocally sensitive tokens
  if (norm.endsWith('password') || norm.startsWith('password')) return true;
  if (norm.endsWith('secret') || norm.startsWith('secret')) return true;
  if (norm.endsWith('apikey') || norm.startsWith('apikey')) return true;
  if (norm.endsWith('privatekey') || norm.startsWith('privatekey')) return true;
  if (norm.includes('servicerole')) return true;
  if (norm.includes('encryptionkey')) return true;
  if (
    norm === 'token' ||
    (norm.endsWith('token') &&
      (norm.includes('access') ||
        norm.includes('auth') ||
        norm.includes('refresh') ||
        norm.includes('secret') ||
        norm.includes('session') ||
        norm.includes('bearer')))
  ) {
    return true;
  }

  return false;
}

/**
 * Redacts database connection strings and bearer tokens embedded in strings.
 */
function sanitizeStringValue(str: string): string {
  // Redact postgres/mysql/database connection URIs with passwords
  let sanitized = str.replace(
    /((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?):\/\/[^:\s]+:)([^@\s]+)(@)/gi,
    '$1[REDACTED]$3'
  );
  // Redact Bearer tokens
  sanitized = sanitized.replace(/(Bearer\s+)[A-Za-z0-9\-._~+/]+=*/gi, '$1[REDACTED]');
  return sanitized;
}

/**
 * Recursively strips sensitive fields and string secrets from a tool result
 * before it is added to the model message history.
 */
export function stripSensitiveFields(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>()
): unknown {
  if (depth > 10) return '[nested]'; // Guard against excessive recursion
  if (value === null || value === undefined) return value;

  if (typeof value === 'string') {
    return sanitizeStringValue(value);
  }

  if (typeof value !== 'object') {
    return value;
  }

  if (seen.has(value)) {
    return '[CIRCULAR]';
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => stripSensitiveFields(item, depth + 1, seen));
  }

  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveField(k)) {
      cleaned[k] = '[REDACTED]';
    } else {
      cleaned[k] = stripSensitiveFields(v, depth + 1, seen);
    }
  }
  return cleaned;
}

// ============================================================================
// CONVERSATION CONTEXT CLASS
// ============================================================================

export class ConversationContext {
  /** Owning agency ID — enforces cross-tenant isolation */
  public readonly agencyId: string;
  /** Unique conversation ID */
  public readonly conversationId: string;

  private readonly maxMessages: number;
  private messages: AIMessage[] = [];
  private historicalPreferencesBaseline: ConversationPreferencesSnapshot;
  /**
   * Tracks messages generated exclusively during the currently active turn.
   * Completely immune to historical message trimming.
   */
  private activeTurnMessages: AIMessage[] = [];

  constructor(
    agencyId: string,
    conversationId: string,
    config: ConversationContextConfig = {}
  ) {
    if (!agencyId || agencyId.trim() === '') {
      throw new Error('ConversationContext: agencyId must not be empty');
    }
    if (!conversationId || conversationId.trim() === '') {
      throw new Error('ConversationContext: conversationId must not be empty');
    }

    this.agencyId = agencyId.trim();
    this.conversationId = conversationId.trim();
    this.maxMessages = config.maxMessages ?? DEFAULT_MAX_MESSAGES;
    this.historicalPreferencesBaseline = createEmptyConversationPreferencesSnapshot(
      this.agencyId,
      this.conversationId
    );
  }

  // --------------------------------------------------------------------------
  // MESSAGE ACCESSORS
  // --------------------------------------------------------------------------

  /**
   * Returns a read-only snapshot of the current message history.
   * Does not include the system prompt (that is passed separately to the provider).
   */
  getMessages(): readonly AIMessage[] {
    return this.messages.map((m) => ({ ...m, metadata: m.metadata ? JSON.parse(JSON.stringify(m.metadata)) as Record<string, unknown> : undefined }));
  }

  /**
   * Reads only server-persisted, successful availability tool results. Client
   * history is never loaded, so a browser cannot manufacture a selectable slot.
   */
  getVerifiedViewingSlot(slotId: string): AvailableViewingSlot | null {
    for (let index = this.messages.length - 1; index >= 0; index--) {
      const message = this.messages[index];
      if (message.role !== 'tool' || message.name !== 'find_viewing_slots') continue;
      try {
        const result = JSON.parse(message.content) as {
          success?: unknown;
          source?: unknown;
          data?: { slots?: unknown };
        };
        if (result.success !== true || result.source !== 'appointment_availability' || !Array.isArray(result.data?.slots)) continue;
        const match = result.data.slots.find((value): value is AvailableViewingSlot => {
          if (!value || typeof value !== 'object') return false;
          const slot = value as Partial<AvailableViewingSlot>;
          return slot.id === slotId && typeof slot.startTime === 'string' &&
            typeof slot.endTime === 'string' && typeof slot.timeZone === 'string' &&
            (slot.propertyId === null || typeof slot.propertyId === 'string');
        });
        if (match) return match;
      } catch {
        // Malformed persisted tool output is ignored and cannot authorize booking.
      }
    }
    return null;
  }

  /** Retrieves property evidence only from successful catalog tools owned by this context's agency. */
  getVerifiedPropertyEvidence(propertyIds: readonly string[]): VerifiedPropertyEvidence[] {
    return this.findVerifiedPropertyEvidence(this.messages, propertyIds);
  }

  /** Retrieves evidence only from successful catalog tools produced in the active turn. */
  getCurrentTurnVerifiedPropertyEvidence(propertyIds: readonly string[]): VerifiedPropertyEvidence[] {
    return this.findVerifiedPropertyEvidence(this.activeTurnMessages, propertyIds);
  }

  private findVerifiedPropertyEvidence(messages: readonly AIMessage[], propertyIds: readonly string[]): VerifiedPropertyEvidence[] {
    const requested = new Set(propertyIds);
    const found = new Map<string, VerifiedPropertyEvidence>();
    const conflicted = new Set<string>();
    for (const message of messages) {
      if (message.role !== 'tool' || !['search_properties', 'get_property_details'].includes(message.name ?? '')) continue;
      try {
        const result = JSON.parse(message.content) as {
          success?: unknown;
          source?: unknown;
          data?: { properties?: unknown; property?: unknown };
        };
        if (result.success !== true || result.source !== 'agency_catalog' || !result.data) continue;
        const candidates = Array.isArray(result.data.properties)
          ? result.data.properties
          : result.data.property ? [result.data.property] : [];
        for (const candidate of candidates) {
          if (!candidate || typeof candidate !== 'object') continue;
          const evidence = validateProjectedPropertyEvidence(candidate, this.agencyId);
          if (!evidence || !requested.has(evidence.id)) continue;
          if (conflicted.has(evidence.id)) continue;
          const existing = found.get(evidence.id);
          const candidateEvidence = evidence;
          if (existing) {
            const facts = (item: VerifiedPropertyEvidence) => JSON.stringify({
              title: item.title, description: item.description, listingType: item.listingType, propertyType: item.propertyType,
              status: item.status, isDemoSample: item.isDemoSample, price: item.price, currency: item.currency, rentalFrequency: item.rentalFrequency,
              bedrooms: item.bedrooms, bathrooms: item.bathrooms, areaValue: item.areaValue, areaUnit: item.areaUnit,
              city: item.city, community: item.community, subCommunity: item.subCommunity, address: item.address,
              amenities: item.amenities, listingUrl: item.listingUrl, lastVerifiedAt: item.lastVerifiedAt,
            });
            if (facts(existing) !== facts(candidateEvidence)) {
              found.delete(evidence.id);
              conflicted.add(evidence.id);
              continue;
            }
          }
          found.set(evidence.id, candidateEvidence);
        }
      } catch {
        // Malformed historical tool output never enters a comparison.
      }
    }
    return [...found.values()];
  }

  /** Reads a selectable availability slot only when it was returned during the active turn. */
  getCurrentTurnVerifiedViewingSlot(slotId: string): AvailableViewingSlot | null {
    for (let index = this.activeTurnMessages.length - 1; index >= 0; index--) {
      const message = this.activeTurnMessages[index];
      if (message.role !== 'tool' || message.name !== 'find_viewing_slots') continue;
      try {
        const result = JSON.parse(message.content) as { success?: unknown; source?: unknown; data?: { slots?: unknown } };
        if (result.success !== true || result.source !== 'appointment_availability' || !Array.isArray(result.data?.slots)) continue;
        const match = result.data.slots.find((value): value is AvailableViewingSlot => {
          if (!value || typeof value !== 'object') return false;
          const slot = value as Partial<AvailableViewingSlot>;
          return slot.id === slotId && typeof slot.startTime === 'string' && typeof slot.endTime === 'string' &&
            typeof slot.timeZone === 'string' && (slot.propertyId === null || typeof slot.propertyId === 'string');
        });
        if (match) return match;
      } catch {
        // Malformed current-turn tool output is never selectable for a response.
      }
    }
    return null;
  }

  /** Latest server-owned booking outcome in this turn, if any. */
  getCurrentTurnBookingOutcome(): { status: 'confirmed' | 'pending' | 'failed' | 'unavailable' | 'rescheduled' | 'cancelled'; slotId?: string } | null {
    for (let index = this.activeTurnMessages.length - 1; index >= 0; index--) {
      const message = this.activeTurnMessages[index];
      if (message.role !== 'tool' || !['book_viewing', 'reschedule_viewing', 'cancel_viewing'].includes(message.name ?? '')) continue;
      try {
        const result = JSON.parse(message.content) as {
          success?: unknown; code?: unknown; data?: {
            bookingConfirmed?: unknown; rescheduleConfirmed?: unknown; cancellationConfirmed?: unknown;
            slot?: { id?: unknown };
          };
        };
        if (result.success === true && result.data) {
          if (message.name === 'reschedule_viewing') {
            return result.data.rescheduleConfirmed === true ? { status: 'rescheduled' } : { status: 'pending' };
          }
          if (message.name === 'cancel_viewing') {
            return result.data.cancellationConfirmed === true ? { status: 'cancelled' } : { status: 'pending' };
          }
          return {
            status: result.data.bookingConfirmed === true ? 'confirmed' : 'pending',
            ...(typeof result.data.slot?.id === 'string' ? { slotId: result.data.slot.id } : {}),
          };
        }
        return { status: result.code === 'SERVICE_UNAVAILABLE' ? 'unavailable' : 'failed' };
      } catch {
        return { status: 'unavailable' };
      }
    }
    return null;
  }

  /** Returns the latest qualified lead ID from a successful server tool result. */
  getLatestQualifiedLeadId(): string | null {
    for (let index = this.messages.length - 1; index >= 0; index--) {
      const message = this.messages[index];
      if (message.role !== 'tool' || message.name !== 'qualify_lead') continue;
      try {
        const result = JSON.parse(message.content) as { success?: unknown; data?: { leadId?: unknown } };
        if (result.success === true && typeof result.data?.leadId === 'string') return result.data.leadId;
      } catch {
        // Ignore malformed persisted tool output.
      }
    }
    return null;
  }

  /** Returns only validated criteria from a successful server-side qualification result. */
  getLatestQualificationCriteria(): LeadQualificationCriteria {
    for (let index = this.messages.length - 1; index >= 0; index--) {
      const message = this.messages[index];
      if (message.role !== 'tool' || message.name !== 'qualify_lead') continue;
      try {
        const result = JSON.parse(message.content) as {
          success?: unknown;
          data?: { savedCriteria?: unknown };
        };
        // A newer failed qualification can represent an invalid budget update
        // rejected before the executor ran. Do not fall back to older monetary
        // criteria after that attempted update.
        if (result.success !== true) return {};
        if (!result.data?.savedCriteria || typeof result.data.savedCriteria !== 'object') continue;
        const raw = result.data.savedCriteria as Record<string, unknown>;
        const criteria: LeadQualificationCriteria = {};
        if (['buy', 'rent', 'sell', 'valuation', 'general'].includes(String(raw.intent))) {
          criteria.intent = raw.intent as LeadQualificationCriteria['intent'];
        }
        const currency = normalizeIso4217Currency(raw.currency);
        if (currency) {
          if (typeof raw.budgetMin === 'number' && Number.isFinite(raw.budgetMin) && raw.budgetMin >= 0) criteria.budgetMin = raw.budgetMin;
          if (typeof raw.budgetMax === 'number' && Number.isFinite(raw.budgetMax) && raw.budgetMax >= 0) criteria.budgetMax = raw.budgetMax;
          if (criteria.budgetMin !== undefined || criteria.budgetMax !== undefined) criteria.currency = currency;
        }
        if (Array.isArray(raw.targetLocations)) {
          criteria.targetLocations = raw.targetLocations.filter((value): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= 100).slice(0, 10);
        }
        const propertyTypes = ['apartment', 'villa', 'townhouse', 'penthouse', 'duplex', 'land', 'commercial', 'office', 'other'];
        if (Array.isArray(raw.targetPropertyTypes)) {
          criteria.targetPropertyTypes = raw.targetPropertyTypes.filter((value): value is NonNullable<LeadQualificationCriteria['targetPropertyTypes']>[number] => typeof value === 'string' && propertyTypes.includes(value)).slice(0, 5);
        }
        if (typeof raw.bedroomsPreference === 'number' && Number.isInteger(raw.bedroomsPreference) && raw.bedroomsPreference >= 0 && raw.bedroomsPreference <= 20) criteria.bedroomsPreference = raw.bedroomsPreference;
        if (typeof raw.timeline === 'string' && raw.timeline.length <= 100) criteria.timeline = raw.timeline;
        if (typeof raw.notes === 'string' && raw.notes.length <= 500) criteria.notes = raw.notes;
        return criteria;
      } catch {
        // Malformed prior tool output cannot influence current qualification.
      }
    }
    return {};
  }

  /**
   * Reconstructs the latest valid versioned conversation preference snapshot
   * persisted by server-verified `update_conversation_preferences` tool results.
   * Failed or malformed entries never erase an older valid snapshot.
   */
  getLatestConversationPreferences(): ConversationPreferencesSnapshot {
    for (let index = this.messages.length - 1; index >= 0; index--) {
      const snapshot = extractValidPreferencesSnapshotFromToolMessage(
        this.messages[index],
        this.agencyId,
        this.conversationId
      );
      if (snapshot) return snapshot;
    }
    return cloneConversationPreferencesSnapshot(this.historicalPreferencesBaseline);
  }

  /** Number of messages currently in context */
  get messageCount(): number {
    return this.messages.length;
  }

  /**
   * Loads server-authoritative historical messages into this context.
   * Deep-clones messages to prevent external caller mutation of internal state.
   */
  loadHistory(historicalMessages: readonly AIMessage[]): void {
    if (!Array.isArray(historicalMessages)) {
      throw new Error('ConversationContext.loadHistory: historicalMessages must be an array');
    }
    this.messages = historicalMessages.map((m) => ({
      role: m.role,
      content: m.content,
      metadata: m.metadata ? JSON.parse(JSON.stringify(m.metadata)) as Record<string, unknown> : undefined,
      toolCallId: m.toolCallId,
      name: m.name,
      toolCalls: m.toolCalls
        ? m.toolCalls.map((tc: AIToolCall) => ({
            id: tc.id,
            name: tc.name,
            arguments: tc.arguments ? JSON.parse(JSON.stringify(tc.arguments)) : {},
            ...(tc.providerMetadata ? { providerMetadata: JSON.parse(JSON.stringify(tc.providerMetadata)) } : {}),
          }))
        : undefined,
    }));
    this.historicalPreferencesBaseline = reconstructLatestConversationPreferences(
      this.messages,
      this.agencyId,
      this.conversationId
    );
    this.activeTurnMessages = [];
  }

  /**
   * Returns a safe clone of the messages produced exclusively during the current active turn.
   * This is guaranteed to be unaffected by historical message eviction/trimming.
   */
  getActiveTurnMessages(): AIMessage[] {
    return this.activeTurnMessages.map((m) => ({
      role: m.role,
      content: m.content,
      metadata: m.metadata ? JSON.parse(JSON.stringify(m.metadata)) as Record<string, unknown> : undefined,
      toolCallId: m.toolCallId,
      name: m.name,
      toolCalls: m.toolCalls
        ? m.toolCalls.map((tc: AIToolCall) => ({
            id: tc.id,
            name: tc.name,
            arguments: tc.arguments ? JSON.parse(JSON.stringify(tc.arguments)) : {},
            ...(tc.providerMetadata ? { providerMetadata: JSON.parse(JSON.stringify(tc.providerMetadata)) } : {}),
          }))
        : undefined,
    }));
  }

  /**
   * Clears the current active turn buffer.
   */
  clearActiveTurn(): void {
    this.activeTurnMessages = [];
  }

  // --------------------------------------------------------------------------
  // ADD USER MESSAGE
  // --------------------------------------------------------------------------

  /**
   * Appends a user message to the context.
   * Content is validated to be non-empty.
   * Enforces history trimming against completed historical turns.
   */
  addUserMessage(content: string): void {
    const trimmed = content.trim();
    if (!trimmed) {
      throw new Error('ConversationContext: user message content cannot be empty');
    }
    const msg: AIMessage = { role: 'user', content: trimmed };
    this.push(msg);
    // Explicitly begin the new active turn with this user message
    this.activeTurnMessages = [msg];
    this.trimHistory();
  }

  // --------------------------------------------------------------------------
  // ADD ASSISTANT MESSAGE (with optional tool calls)
  // --------------------------------------------------------------------------

  /**
   * Appends an assistant message to the context.
   * If toolCalls are provided, they are validated to have non-empty IDs and names.
   */
  addAssistantMessage(content: string, toolCalls?: AIToolCall[], metadata?: Record<string, unknown>): void {
    if (toolCalls && toolCalls.length > 0) {
      for (const tc of toolCalls) {
        if (!tc.id || !tc.name) {
          throw new Error(
            'ConversationContext: each tool call must have a non-empty id and name'
          );
        }
      }
    }
    const msg: AIMessage = {
      role: 'assistant',
      content,
      ...(metadata ? { metadata: JSON.parse(JSON.stringify(metadata)) as Record<string, unknown> } : {}),
      ...(toolCalls && toolCalls.length > 0 ? { toolCalls } : {}),
    };
    this.push(msg);
    if (this.activeTurnMessages.length > 0) {
      this.activeTurnMessages.push(msg);
    }
  }

  // --------------------------------------------------------------------------
  // ADD TOOL RESULT
  // --------------------------------------------------------------------------

  /**
   * Appends a tool result message to the context.
   *
   * Validates:
   * - toolCallId must correspond to a tool call in the preceding assistant message.
   * - Result content is serialized and sensitive fields are stripped.
   */
  addToolResult(
    toolCallId: string,
    toolName: string,
    result: unknown
  ): void {
    if (!toolCallId || !toolName) {
      throw new Error(
        'ConversationContext: toolCallId and toolName are required for tool results'
      );
    }

    // Validate that the toolCallId was actually requested by the last assistant message
    const lastAssistant = [...this.messages]
      .reverse()
      .find((m) => m.role === 'assistant');

    if (!lastAssistant?.toolCalls || lastAssistant.toolCalls.length === 0) {
      throw new Error(
        `ConversationContext: cannot add tool result for '${toolName}' — no preceding assistant tool-call message found`
      );
    }

    const matchingCall = lastAssistant.toolCalls.find((tc) => tc.id === toolCallId);
    if (!matchingCall) {
      throw new Error(
        `ConversationContext: toolCallId '${toolCallId}' was not requested by the preceding assistant message`
      );
    }

    // Strip sensitive fields and serialize the result
    const sanitized = stripSensitiveFields(result);
    const content =
      typeof sanitized === 'string'
        ? sanitized
        : JSON.stringify(sanitized, null, 2);

    const toolMsg: AIMessage = {
      role: 'tool',
      content,
      toolCallId,
      name: toolName,
    };
    this.push(toolMsg);
    if (this.activeTurnMessages.length > 0) {
      this.activeTurnMessages.push(toolMsg);
    }
  }

  // --------------------------------------------------------------------------
  // HISTORY MANAGEMENT
  // --------------------------------------------------------------------------

  private push(message: AIMessage): void {
    this.messages.push(message);
  }

  /**
   * Trims message history to enforce maxMessages safely.
   *
   * SAFE TRIMMING INVARIANTS:
   * 1. Deferral: Trimming is deferred until a complete assistant turn has
   *    finished or when a new user turn begins. It never executes midway
   *    through an ongoing tool-call round.
   * 2. Atomic Tool Groups: An assistant message with toolCalls is always evicted
   *    atomically together with all of its following tool result messages.
   * 3. No Orphan Tool Results: A tool result message is never retained without
   *    its preceding assistant tool-call message.
   * 4. Active Turn Protection: If the most recent turn (from the last user message
   *    onward) exceeds maxMessages on its own, it is preserved in full rather than
   *    partially truncated, preventing corrupted active tool-call relationships.
   */
  trimHistory(): void {
    if (this.messages.length <= this.maxMessages) return;

    // Locate the start of the active turn (most recent user message)
    let activeTurnStartIndex = -1;
    for (let i = this.messages.length - 1; i >= 0; i--) {
      if (this.messages[i].role === 'user') {
        activeTurnStartIndex = i;
        break;
      }
    }

    // If there are no prior historical turns (active turn is all that exists),
    // do not corrupt the active turn; allow it to temporarily hold the turn's messages.
    if (activeTurnStartIndex <= 0) {
      return;
    }

    while (this.messages.length > this.maxMessages) {
      const lastUserIdx = this.messages.map((m) => m.role).lastIndexOf('user');
      if (lastUserIdx <= 0) {
        // Only the active turn remains; stop trimming
        break;
      }

      const oldest = this.messages[0];
      if (oldest.role === 'assistant' && oldest.toolCalls && oldest.toolCalls.length > 0) {
        // Remove assistant message and all of its associated tool results atomically
        this.messages.shift();
        while (this.messages.length > 0 && this.messages[0].role === 'tool') {
          const evictedTool = this.messages.shift()!;
          const evictedSnapshot = extractValidPreferencesSnapshotFromToolMessage(
            evictedTool,
            this.agencyId,
            this.conversationId
          );
          if (evictedSnapshot) {
            this.historicalPreferencesBaseline = evictedSnapshot;
          }
        }
      } else {
        this.messages.shift();
      }

      // Safeguard against any stray orphan tool results at index 0
      while (this.messages.length > 0 && this.messages[0].role === 'tool') {
        const evictedTool = this.messages.shift()!;
        const evictedSnapshot = extractValidPreferencesSnapshotFromToolMessage(
          evictedTool,
          this.agencyId,
          this.conversationId
        );
        if (evictedSnapshot) {
          this.historicalPreferencesBaseline = evictedSnapshot;
        }
      }
    }
  }

  // --------------------------------------------------------------------------
  // CONTEXT ISOLATION VERIFICATION
  // --------------------------------------------------------------------------

  /**
   * Asserts that this context belongs to the expected agency.
   * Throws if a mismatch is detected — prevents cross-tenant contamination.
   */
  assertOwnership(expectedAgencyId: string, expectedConversationId: string): void {
    if (this.agencyId !== expectedAgencyId) {
      throw new Error(
        `ConversationContext: agency ID mismatch. Expected '${expectedAgencyId}', got '${this.agencyId}'. Cross-tenant context reuse is forbidden.`
      );
    }
    if (this.conversationId !== expectedConversationId) {
      throw new Error(
        `ConversationContext: conversation ID mismatch. Expected '${expectedConversationId}', got '${this.conversationId}'. Context mixing is forbidden.`
      );
    }
  }

  /**
   * Returns a plain summary for debugging (no message content, just counts).
   */
  getSummary(): { agencyId: string; conversationId: string; messageCount: number; maxMessages: number } {
    return {
      agencyId: this.agencyId,
      conversationId: this.conversationId,
      messageCount: this.messages.length,
      maxMessages: this.maxMessages,
    };
  }
}

