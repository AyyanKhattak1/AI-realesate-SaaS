/**
 * UqabAI Real Estate AI Assistant - Tool Executor
 *
 * Dispatches validated tool calls to the appropriate business-service methods.
 * All execution is strictly mediated through the service interfaces — the executor
 * never queries a database directly and never accesses database credentials.
 *
 * INVARIANTS:
 * - Inputs must already be validated by ToolRegistry before reaching the executor.
 * - Service errors are caught and returned as ToolErrorResult (no stack traces exposed).
 * - Property results carry a provenance source tag.
 * - Unavailable services return ToolUnavailableResult — never false success.
 * - Cancel is handled by rescheduling service as a status change (invariant-safe).
 */

import type { TenantContext } from '../../types/tenant';
import type { IPropertyService, ILeadService, IAppointmentService } from '../../types/services';
import type { Property } from '../../types/database';
import type { PropertyComparison } from '../../types/property-evidence.ts';
import type { ConversationContext } from './conversation-context.ts';
import { isoTimestampWithOffsetSchema } from '../../lib/validation/api.ts';
import { inventoryFacetsSchema } from '../../lib/validation/chat-response.ts';
import { comparePropertyEvidence, projectPropertyEvidence, projectPropertyEvidenceList } from './property-evidence.ts';
import {
  applyConversationPreferenceUpdate,
  createEmptyConversationPreferencesSnapshot,
  mergePreferencesWithSearchFilters,
} from './conversation-preferences.ts';
import {
  TOOL_NAMES,
  MUTATION_TOOLS,
  qualifyLeadInputSchema,
  type ComparePropertiesInput,
  type CancelViewingInput,
  type FindViewingSlotsInput,
  type GetPropertyDetailsInput,
  type GetInventoryFacetsInput,
  type BookViewingInput,
  type QualifyLeadInput,
  type RescheduleViewingInput,
  type SearchPropertiesInput,
  type UpdateConversationPreferencesInput,
  type ToolResult,
} from './tool-registry.ts';

// ============================================================================
// SERVICE DEPENDENCIES (injected — no direct DB access)
// ============================================================================

export interface ToolExecutorServices {
  propertyService: Pick<IPropertyService, 'searchProperties' | 'getPropertyById'> & Partial<Pick<IPropertyService, 'getInventoryFacets'>>;
  leadService: ILeadService;
  /** False for fixed demo runtimes without a verified appointment provider. */
  availabilityEnabled?: boolean;
  /** Demo mode stores structured qualification in the durable conversation transcript. */
  qualificationMode?: 'lead_service' | 'conversation_history';
  appointmentService: Omit<IAppointmentService, 'confirmViewing' | 'cancelViewing'> &
    Partial<Pick<IAppointmentService, 'confirmViewing' | 'cancelViewing'>>;
}

export interface ToolExecutionWorkflowContext {
  sessionId: string;
  conversationId: string;
  idempotencyKey?: string;
  conversationContext: ConversationContext;
  currentUserMessage?: string;
  selectedViewingSlotId?: string;
  onMutationStarted?: (toolName: string) => void;
}

function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone });
    return true;
  } catch {
    return false;
  }
}

// ============================================================================
// HELPER — safe error message sanitization
// ============================================================================

/**
 * Sanitizes service-layer errors before exposing them in model-facing tool results.
 * Strictly prevents leaking database connection strings, credentials, SQL queries,
 * hostnames, or internal stack traces to the LLM or conversational history.
 */
export function sanitizeServiceError(err: unknown, operationFallback: string): string {
  if (!err) return operationFallback;

  const rawMessage = err instanceof Error ? err.message : String(err);

  // Dangerous pattern detection: DB connection URLs, SQL commands, stack traces, credentials
  const hasDangerousPattern =
    /postgres(?:ql)?:\/\/|mongodb:\/\/|mysql:\/\/|select\s+|insert\s+|update\s+|delete\s+|drop\s+|create\s+|table\s+|at\s+[\w\s.]+\([\w/\\.:]+\)|supabase|secret|key|password|jwt|bearer\s+|service_role|pg_temp/i.test(
      rawMessage
    );

  if (hasDangerousPattern) {
    // If the message contains technical/sensitive diagnostics, return purely the safe fallback
    return operationFallback;
  }

  // Map verified business-level keywords to clean, helpful guidance
  const lower = rawMessage.toLowerCase();
  if (
    lower.includes('capacity') ||
    lower.includes('taken') ||
    lower.includes('unavailable') ||
    lower.includes('fully booked') ||
    lower.includes('conflict') ||
    lower.includes('overlap')
  ) {
    return 'The requested time slot is not available or has reached full capacity. Please offer the user alternative viewing times.';
  }

  if (lower.includes('timezone') || lower.includes('dst') || lower.includes('offset')) {
    return 'The requested booking time falls on an invalid daylight-saving transition or time zone boundary. Please select a different time slot.';
  }

  if (lower.includes('phone') && (lower.includes('invalid') || lower.includes('digits') || lower.includes('format'))) {
    return 'The provided phone number format could not be verified. Please ask the user for a valid phone number.';
  }

  if (lower.includes('not found') || lower.includes('does not exist')) {
    return 'The requested property or record could not be found.';
  }

  // Default to the clean domain fallback if no safe business keyword matched
  return operationFallback;
}

/**
 * Checks whether an error is a recognized business/domain rejection where no
 * state mutation occurred (e.g., record not found, capacity full, invalid format).
 * Technical, unexpected, or connection errors return false, ensuring they are treated
 * as uncertain outcomes when a mutation was dispatched.
 */
export function isDomainServiceRejection(err: unknown): boolean {
  if (!err) return false;
  const rawMessage = err instanceof Error ? err.message : String(err);
  const hasDangerousPattern =
    /postgres(?:ql)?:\/\/|mongodb:\/\/|mysql:\/\/|select\s+|insert\s+|update\s+|delete\s+|drop\s+|create\s+|table\s+|at\s+[\w\s.]+\([\w/\\.:]+\)|supabase|secret|key|password|jwt|bearer\s+|service_role|pg_temp/i.test(
      rawMessage
    );
  if (hasDangerousPattern) return false;
  const lower = rawMessage.toLowerCase();
  return (
    lower.includes('capacity') ||
    lower.includes('taken') ||
    lower.includes('unavailable') ||
    lower.includes('fully booked') ||
    lower.includes('conflict') ||
    lower.includes('overlap') ||
    lower.includes('timezone') ||
    lower.includes('dst') ||
    lower.includes('offset') ||
    (lower.includes('phone') && (lower.includes('invalid') || lower.includes('digits') || lower.includes('format'))) ||
    lower.includes('not found') ||
    lower.includes('does not exist')
  );
}

// ============================================================================
// TOOL EXECUTOR CLASS
// ============================================================================

export class ToolExecutor {
  private readonly services: ToolExecutorServices;

  get isAvailabilityEnabled(): boolean {
    return this.services.availabilityEnabled !== false;
  }

  constructor(services: ToolExecutorServices) {
    this.services = services;
  }

  /**
   * Executes an already-validated tool call.
   *
   * @param toolName  - The registered tool name.
   * @param validArgs - The already-validated (Zod-parsed) arguments.
   * @param context   - The verified tenant context (no credentials).
   * @param signal    - Optional cancellation signal.
   * @returns         A ToolResult with success/error and data/provenance.
   */
  async execute(
    toolName: string,
    validArgs: unknown,
    context: TenantContext,
    signal?: AbortSignal,
    workflow?: ToolExecutionWorkflowContext
  ): Promise<ToolResult> {
    if (signal?.aborted) {
      throw new Error(`Tool execution of '${toolName}' aborted prior to execution.`);
    }

    try {
      switch (toolName) {
        case TOOL_NAMES.SEARCH_PROPERTIES:
          return await this.searchProperties(validArgs as SearchPropertiesInput, context, signal, workflow);

        case TOOL_NAMES.GET_INVENTORY_FACETS:
          return await this.getInventoryFacets(validArgs as GetInventoryFacetsInput, context, signal);

        case TOOL_NAMES.GET_PROPERTY_DETAILS:
          return await this.getPropertyDetails(validArgs as GetPropertyDetailsInput, context, signal);

        case TOOL_NAMES.COMPARE_PROPERTIES:
          return await this.compareProperties(validArgs as ComparePropertiesInput, context, workflow);

        case TOOL_NAMES.UPDATE_CONVERSATION_PREFERENCES:
          return this.updateConversationPreferences(validArgs as UpdateConversationPreferencesInput, context, workflow);

        case TOOL_NAMES.QUALIFY_LEAD:
          return await this.qualifyLead(validArgs as QualifyLeadInput, context, signal, workflow);

        case TOOL_NAMES.FIND_VIEWING_SLOTS:
          return await this.findViewingSlots(validArgs as FindViewingSlotsInput, context, signal);

        case TOOL_NAMES.BOOK_VIEWING:
          return await this.bookViewing(validArgs as BookViewingInput, context, signal, workflow);

        case TOOL_NAMES.RESCHEDULE_VIEWING:
          return await this.rescheduleViewing(validArgs as RescheduleViewingInput, context, signal, workflow);

        case TOOL_NAMES.CANCEL_VIEWING:
          return await this.cancelViewing(validArgs as CancelViewingInput, context, signal, workflow);

        default:
          return {
            success: false,
            error: `Unknown tool: '${toolName}'`,
            code: 'INVALID_ARGUMENTS',
          };
      }
    } catch (err) {
      if (signal?.aborted || (MUTATION_TOOLS.has(toolName) && !isDomainServiceRejection(err))) {
        throw err;
      }
      // Catch any unexpected errors and return a safe, opaque message
      return {
        success: false,
        error: `Tool '${toolName}' encountered an unexpected error. Please try again.`,
        code: 'SERVICE_UNAVAILABLE',
      };
    }
  }

  // --------------------------------------------------------------------------
  // PROPERTY TOOLS
  // --------------------------------------------------------------------------

  private async getInventoryFacets(_args: GetInventoryFacetsInput, context: TenantContext, signal?: AbortSignal): Promise<ToolResult> {
    try {
      if (!this.services.propertyService.getInventoryFacets) {
        return { success: false, error: 'Inventory discovery is not available for this property service.', code: 'SERVICE_UNAVAILABLE' };
      }
      const rawData: unknown = await this.services.propertyService.getInventoryFacets(context, { signal });
      const parsed = inventoryFacetsSchema.safeParse(rawData);
      if (!parsed.success) {
        console.warn(JSON.stringify({ event: 'tenant_inventory_diagnostic', stage: 'tool_schema', category: 'invalid_data' }));
        return { success: false, error: 'Inventory facets could not be verified.', code: 'SERVICE_UNAVAILABLE' };
      }
      return { success: true, source: 'agency_catalog', data: {
        ...parsed.data,
        snapshotAt: new Date().toISOString(),
        provenance: 'Aggregated eligible inventory from this agency catalog; counts are a snapshot and do not verify individual listings.',
      } };
    } catch (err) {
      return { success: false, error: `Inventory discovery is temporarily unavailable: ${sanitizeServiceError(err, 'Service error occurred.')}`, code: 'SERVICE_UNAVAILABLE' };
    }
  }

  private async searchProperties(
    args: SearchPropertiesInput,
    context: TenantContext,
    signal?: AbortSignal,
    workflow?: ToolExecutionWorkflowContext
  ): Promise<ToolResult> {
    try {
      const preferences = workflow?.conversationContext
        ? workflow.conversationContext.getLatestConversationPreferences()
        : createEmptyConversationPreferencesSnapshot(context.agency.id, workflow?.conversationId ?? context.agency.id);
      const qualified = workflow?.conversationContext.getLatestQualificationCriteria() ?? {};
      const merged = mergePreferencesWithSearchFilters({
        preferences,
        qualifiedCriteria: qualified,
        searchArgs: args,
      });
      if (!merged.ok) {
        return {
          success: false,
          error: merged.error,
          code: merged.code,
          ...(merged.code === 'PREFERENCE_CONFLICT' ? { details: { conflicts: merged.conflicts } } : {}),
        };
      }

      const response = await this.services.propertyService.searchProperties(
        context,
        {
          embedToken: context.agency.id, // resolved context — no user-facing token needed here
          filters: merged.filters,
        },
        { signal }
      );

      const properties = projectPropertyEvidenceList(response.properties as unknown[], context.agency.id);
      return {
        success: true,
        source: 'agency_catalog',
        data: {
          properties,
          total: response.total,
          page: response.page,
          limit: response.limit,
          totalPages: response.totalPages,
          // Provenance note for the model
          provenance: 'Results retrieved from agency property catalog. Only present these properties to the user.',
        },
      };
    } catch (err) {
      return {
        success: false,
        error: `Property search is temporarily unavailable: ${sanitizeServiceError(err, 'Service error occurred.')}`,
        code: 'SERVICE_UNAVAILABLE',
      };
    }
  }

  private async getPropertyDetails(
    args: GetPropertyDetailsInput,
    context: TenantContext,
    signal?: AbortSignal
  ): Promise<ToolResult> {
    try {
      const property: Property | null = await this.services.propertyService.getPropertyById(
        context,
        args.propertyId,
        { signal }
      );

      if (!property) {
        return {
          success: false,
          error: `Property with ID '${args.propertyId}' was not found in this agency's catalog.`,
          code: 'NOT_FOUND',
        };
      }

      const evidence = projectPropertyEvidence(property, context.agency.id);
      if (!evidence) {
        return { success: false, error: 'This catalog record could not be verified for the current agency.', code: 'SERVICE_UNAVAILABLE' };
      }

      return {
        success: true,
        source: 'agency_catalog',
        data: {
          property: evidence,
          provenance: 'Property details retrieved from agency catalog. Present only these details to the user.',
        },
      };
    } catch (err) {
      return {
        success: false,
        error: `Property details are temporarily unavailable: ${sanitizeServiceError(err, 'Service error occurred.')}`,
        code: 'SERVICE_UNAVAILABLE',
      };
    }
  }

  private async compareProperties(
    args: ComparePropertiesInput,
    context: TenantContext,
    workflow?: ToolExecutionWorkflowContext
  ): Promise<ToolResult<PropertyComparison>> {
    if (!workflow) return { success: false, error: 'Verified conversation evidence is unavailable for comparison.', code: 'VALIDATION_ERROR' };
    workflow.conversationContext.assertOwnership(context.agency.id, workflow.conversationId);
    const evidence = workflow.conversationContext.getVerifiedPropertyEvidence(args.propertyIds);
    if (evidence.length !== args.propertyIds.length || evidence.some((item) => item.evidence.agencyId !== context.agency.id)) {
      return { success: false, error: 'Only properties retrieved in this agency conversation can be compared.', code: 'VALIDATION_ERROR' };
    }
    return { success: true, source: 'property_comparison', data: comparePropertyEvidence(evidence) };
  }

  private updateConversationPreferences(
    args: UpdateConversationPreferencesInput,
    context: TenantContext,
    workflow?: ToolExecutionWorkflowContext
  ): ToolResult {
    if (!workflow?.conversationContext) {
      return {
        success: false,
        error: 'Conversation preference workflow context is unavailable.',
        code: 'VALIDATION_ERROR',
      };
    }
    workflow.conversationContext.assertOwnership(context.agency.id, workflow.conversationId);
    const previousSnapshot = workflow.conversationContext.getLatestConversationPreferences();
    const update = applyConversationPreferenceUpdate({
      previousSnapshot,
      rawInput: args,
      currentUserMessage: workflow.currentUserMessage,
      agencyId: context.agency.id,
      conversationId: workflow.conversationId,
    });
    if (!update.success) {
      return {
        success: false,
        error: update.error,
        code: update.code,
      };
    }
    return {
      success: true,
      source: 'conversation_preferences',
      data: {
        snapshot: update.snapshot,
        updatedFields: update.updatedFields,
        clearedFields: update.clearedFields,
        persistence: 'conversation_history',
      },
    };
  }

  // --------------------------------------------------------------------------
  // LEAD TOOLS
  // --------------------------------------------------------------------------

  private async qualifyLead(
    args: QualifyLeadInput,
    context: TenantContext,
    signal?: AbortSignal,
    workflow?: ToolExecutionWorkflowContext
  ): Promise<ToolResult> {
    let mutationDispatched = false;
    try {
      if (!workflow) throw new Error('Qualification workflow context is unavailable.');
      const previousCriteria = workflow.conversationContext.getLatestQualificationCriteria();
      const updatesBudget = args.budgetMin !== undefined || args.budgetMax !== undefined || args.currency !== undefined;
      const mergedCriteria = {
        ...(updatesBudget ? { ...previousCriteria, budgetMin: undefined, budgetMax: undefined, currency: undefined } : previousCriteria),
        ...args,
      };
      const validatedCriteria = qualifyLeadInputSchema.safeParse(mergedCriteria);
      if (!validatedCriteria.success) {
        return { success: false, error: 'Those property preferences are inconsistent. Please clarify your criteria.', code: 'VALIDATION_ERROR' };
      }
      if (this.services.qualificationMode === 'conversation_history') {
        return {
          success: true,
          source: 'conversation_qualification',
          data: {
            savedCriteria: validatedCriteria.data,
            persistence: 'conversation_history',
          },
        };
      }
      mutationDispatched = true;
      workflow.onMutationStarted?.(TOOL_NAMES.QUALIFY_LEAD);
      const response = await this.services.leadService.qualifyLead(
        context,
        {
          sessionId: workflow.sessionId,
          conversationId: workflow.conversationId,
          ...validatedCriteria.data,
        },
        { signal }
      );

      return {
        success: true,
        source: 'service',
        data: {
          leadId: response.leadId,
          qualificationStatus: response.qualificationStatus,
          isNewLead: response.isNewLead,
          savedCriteria: response.savedCriteria,
        },
      };
    } catch (err) {
      if (signal?.aborted || (mutationDispatched && !isDomainServiceRejection(err))) {
        throw err;
      }
      return {
        success: false,
        error: `Lead qualification could not be recorded: ${sanitizeServiceError(err, 'Lead qualification service error.')}`,
        code: 'LEAD_CAPTURE_FAILED',
      };
    }
  }

  // --------------------------------------------------------------------------
  // APPOINTMENT TOOLS
  // --------------------------------------------------------------------------

  private async findViewingSlots(
    args: FindViewingSlotsInput,
    context: TenantContext,
    signal?: AbortSignal
  ): Promise<ToolResult> {
    if (!this.isAvailabilityEnabled) {
      return { success: false, error: 'Viewing availability is unavailable in the demo.', code: 'SERVICE_UNAVAILABLE' };
    }
    try {
      const candidates = await this.services.appointmentService.findAvailableSlots(context, args, { signal });
      const seen = new Set<string>();
      const slots = candidates.filter((slot) => {
        if (!slot || typeof slot !== 'object' || typeof slot.id !== 'string' || seen.has(slot.id)) return false;
        const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
        const valid = idPattern.test(slot.id) &&
          (slot.propertyId === null || idPattern.test(slot.propertyId)) &&
          (!args.propertyId || args.propertyId === slot.propertyId) &&
          isoTimestampWithOffsetSchema.safeParse(slot.startTime).success &&
          isoTimestampWithOffsetSchema.safeParse(slot.endTime).success &&
          new Date(slot.endTime).getTime() > new Date(slot.startTime).getTime() &&
          isValidTimeZone(slot.timeZone);
        if (valid) seen.add(slot.id);
        return valid;
      }).slice(0, 20);
      return { success: true, source: 'appointment_availability', data: { slots } };
    } catch {
      return { success: false, error: 'Viewing availability could not be verified right now.', code: 'SERVICE_UNAVAILABLE' };
    }
  }

  private async bookViewing(
    args: BookViewingInput,
    context: TenantContext,
    signal?: AbortSignal,
    workflow?: ToolExecutionWorkflowContext
  ): Promise<ToolResult> {
    let mutationDispatched = false;
    try {
      if (!workflow || workflow.selectedViewingSlotId !== args.slotId) {
        return { success: false, error: 'Choose a viewing time from the verified availability options first.', code: 'VALIDATION_ERROR' };
      }
      if (!workflow.idempotencyKey) {
        return { success: false, error: 'This booking request could not be secured for retry.', code: 'VALIDATION_ERROR' };
      }
      const slot = workflow.conversationContext.getVerifiedViewingSlot(args.slotId);
      if (!slot) {
        return { success: false, error: 'That viewing time is no longer available. Please request current options.', code: 'BOOKING_FAILED' };
      }
      const leadId = workflow.conversationContext.getLatestQualifiedLeadId();
      if (!leadId) {
        return { success: false, error: 'Please share your property preferences before booking a viewing.', code: 'LEAD_CAPTURE_FAILED' };
      }
      const lead = await this.services.leadService.getLeadById(context, leadId, { signal });
      if (!lead || (!lead.phone && !lead.email)) {
        return { success: false, error: 'Use the optional contact form before booking so the agency can confirm your viewing.', code: 'LEAD_CAPTURE_FAILED' };
      }

      const date = slot.startTime.slice(0, 10);
      const freshSlots = await this.services.appointmentService.findAvailableSlots(
        context,
        { propertyId: slot.propertyId ?? undefined, startDate: date, endDate: date },
        { signal }
      );
      const freshSlot = freshSlots.find((candidate) => candidate.id === slot.id &&
        candidate.startTime === slot.startTime && candidate.endTime === slot.endTime &&
        candidate.timeZone === slot.timeZone);
      if (!freshSlot) {
        return { success: false, error: 'That viewing time was just taken. Please choose another available time.', code: 'BOOKING_FAILED' };
      }

      mutationDispatched = true;
      workflow.onMutationStarted?.(TOOL_NAMES.BOOK_VIEWING);

      const response = await this.services.appointmentService.bookViewing(
        context,
        {
          embedToken: context.agency.id,
          leadId,
          propertyId: slot.propertyId ?? undefined,
          conversationId: workflow.conversationId,
          appointmentType: args.appointmentType,
          startTime: freshSlot.startTime,
          endTime: freshSlot.endTime,
        },
        { signal, idempotencyKey: workflow.idempotencyKey }
      );

      return {
        success: true,
        source: 'service',
        data: {
          appointment: response.appointment,
          confirmationMessage: response.appointment.status === 'confirmed'
            ? 'The agency appointment service confirmed the selected time.'
            : 'The agency appointment service reserved the selected time pending confirmation.',
          slot: freshSlot,
          bookingConfirmed: response.appointment.status === 'confirmed',
        },
      };
    } catch (err) {
      if (signal?.aborted || (mutationDispatched && !isDomainServiceRejection(err))) {
        throw err;
      }
      const reason = sanitizeServiceError(err, 'The requested viewing slot could not be booked.');
      return {
        success: false,
        error: `Viewing booking failed: ${reason} The appointment was NOT booked.`,
        code: 'BOOKING_FAILED',
      };
    }
  }

  private async rescheduleViewing(
    args: RescheduleViewingInput,
    context: TenantContext,
    signal?: AbortSignal,
    workflow?: ToolExecutionWorkflowContext
  ): Promise<ToolResult> {
    let mutationDispatched = false;
    try {
      const cancelViewing = this.services.appointmentService.cancelViewing;
      if (!cancelViewing) {
        return {
          success: false,
          error: 'Appointment cancellation is not yet available through the assistant. Please contact the agency directly.',
          code: 'SERVICE_UNAVAILABLE',
        };
      }
      if (!workflow?.idempotencyKey) {
        return { success: false, error: 'This reschedule request could not be secured for retry.', code: 'VALIDATION_ERROR' };
      }
      mutationDispatched = true;
      workflow.onMutationStarted?.(TOOL_NAMES.RESCHEDULE_VIEWING);

      const response = await this.services.appointmentService.rescheduleViewing(
        context,
        {
          embedToken: context.agency.id,
          appointmentId: args.appointmentId,
          newStartTime: args.newStartTime,
          newEndTime: args.newEndTime,
          notes: args.notes,
        },
        { signal, idempotencyKey: workflow.idempotencyKey }
      );

      return {
        success: true,
        source: 'service',
        data: {
          appointment: response.appointment,
          confirmationMessage: response.message,
          rescheduleConfirmed: true,
        },
      };
    } catch (err) {
      if (signal?.aborted || (mutationDispatched && !isDomainServiceRejection(err))) {
        throw err;
      }
      const reason = sanitizeServiceError(err, 'The requested viewing slot could not be rescheduled.');
      return {
        success: false,
        error: `Rescheduling failed: ${reason} The appointment was NOT rescheduled.`,
        code: 'BOOKING_FAILED',
      };
    }
  }

  private async cancelViewing(
    args: CancelViewingInput,
    context: TenantContext,
    signal?: AbortSignal,
    workflow?: ToolExecutionWorkflowContext
  ): Promise<ToolResult> {
    let mutationDispatched = false;
    try {
      const cancelViewing = this.services.appointmentService.cancelViewing;
      if (!cancelViewing) {
        return {
          success: false,
          error: 'Appointment cancellation is not yet available through the assistant. Please contact the agency directly.',
          code: 'SERVICE_UNAVAILABLE',
        };
      }
      if (!workflow?.idempotencyKey) {
        return {
          success: false,
          error: 'This cancellation request could not be secured for retry.',
          code: 'VALIDATION_ERROR',
        };
      }
      mutationDispatched = true;
      workflow.onMutationStarted?.(TOOL_NAMES.CANCEL_VIEWING);

      const response = await cancelViewing(
        context,
        {
          embedToken: context.agency.id,
          appointmentId: args.appointmentId,
        },
        { signal, idempotencyKey: workflow.idempotencyKey }
      );
      return {
        success: true,
        source: 'service',
        data: {
          appointment: response.appointment,
          confirmationMessage: response.message,
          cancellationConfirmed: response.appointment.status === 'cancelled',
        },
      };
    } catch (err) {
      if (signal?.aborted || (mutationDispatched && !isDomainServiceRejection(err))) {
        throw err;
      }
      const reason = sanitizeServiceError(err, 'The cancellation could not be processed.');
      return {
        success: false,
        error: `Cancellation failed: ${reason} The appointment was NOT cancelled.`,
        code: 'BOOKING_FAILED',
      };
    }
  }
}
