import { randomUUID } from 'node:crypto';
import { tenantFrameAncestorSources } from './tenant-frame-policy.ts';
import type { TenantEmbedPolicyDiagnosticReason } from '../../types/tenant.ts';

export type EmbedPolicyDecision =
  | { allowed: true; frameAncestorSources: string[] }
  | { allowed: false; status: 404 | 503 };

type EmbedPolicyResolver = { resolveEmbedPolicy(embedToken: string): Promise<unknown> };
export type EmbedPolicyDiagnosticEvent = { correlationId: string; reason: TenantEmbedPolicyDiagnosticReason };
type EmbedPolicyDiagnostic = (event: EmbedPolicyDiagnosticEvent) => void;

const EMBED_POLICY_DIAGNOSTIC_REASONS = [
  'deployment_configuration_invalid',
  'registry_configuration_unavailable',
  'registry_fetch_failed',
  'registry_http_error',
  'registry_response_invalid',
  'registry_record_invalid',
  'registry_unexpected_failure',
  'token_invalid',
  'frame_ancestor_policy_invalid',
] as const satisfies readonly TenantEmbedPolicyDiagnosticReason[];
const EMBED_POLICY_DIAGNOSTIC_REASON_SET = new Set<string>(EMBED_POLICY_DIAGNOSTIC_REASONS);

const CORRELATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((domain: unknown): domain is string => typeof domain === 'string');
}

function isDiagnosticReason(value: unknown): value is TenantEmbedPolicyDiagnosticReason {
  return typeof value === 'string' && EMBED_POLICY_DIAGNOSTIC_REASON_SET.has(value);
}

function safeDiagnosticReason(value: unknown): TenantEmbedPolicyDiagnosticReason {
  return isDiagnosticReason(value) ? value : 'registry_unexpected_failure';
}

function emitSafeDiagnostic(
  emitDiagnostic: EmbedPolicyDiagnostic,
  correlationId: string,
  reason: unknown,
): void {
  try {
    emitDiagnostic({ correlationId, reason: safeDiagnosticReason(reason) });
  } catch {
    // A logging failure must not change the generic, fail-closed response.
  }
}

/** Production log payload is deliberately limited to a generated ID and fixed reason code. */
export function logEmbedPolicyDiagnostic(event: { correlationId: string; reason: unknown }): void {
  const correlationId = CORRELATION_ID_PATTERN.test(event.correlationId) ? event.correlationId : randomUUID();
  console.warn('embed_policy_denied', { correlationId, reason: safeDiagnosticReason(event.reason) });
}

/** Evaluates the fail-closed embed gate and emits only fixed reason codes plus a generated ID. */
export async function evaluateEmbedPolicy(
  embedToken: string,
  policyResolver: EmbedPolicyResolver,
  emitDiagnostic: EmbedPolicyDiagnostic,
  correlationId: string = randomUUID(),
): Promise<EmbedPolicyDecision> {
  const safeCorrelationId = CORRELATION_ID_PATTERN.test(correlationId) ? correlationId : randomUUID();
  let policy: unknown;
  try {
    policy = await policyResolver.resolveEmbedPolicy(embedToken);
  } catch {
    emitSafeDiagnostic(emitDiagnostic, safeCorrelationId, 'registry_unexpected_failure');
    return { allowed: false, status: 503 };
  }

  try {
    if (!isRecord(policy)) {
      emitSafeDiagnostic(emitDiagnostic, safeCorrelationId, 'registry_unexpected_failure');
      return { allowed: false, status: 503 };
    }
    if (policy.success === false) {
      const reason = safeDiagnosticReason(policy.diagnosticReason);
      const validFailure = typeof policy.message === 'string' &&
        (policy.code === 'TOKEN_INVALID' || policy.code === 'REGISTRY_UNAVAILABLE');
      if (!validFailure) {
        emitSafeDiagnostic(emitDiagnostic, safeCorrelationId, 'registry_unexpected_failure');
        return { allowed: false, status: 503 };
      }
      emitSafeDiagnostic(emitDiagnostic, safeCorrelationId, reason);
      return { allowed: false, status: policy.code === 'TOKEN_INVALID' && reason === 'token_invalid' ? 404 : 503 };
    }

    if (policy.success !== true) {
      emitSafeDiagnostic(emitDiagnostic, safeCorrelationId, 'registry_unexpected_failure');
      return { allowed: false, status: 503 };
    }

    let frameAncestorSources: string[] | null;
    if (!isStringArray(policy.verifiedDomains)) {
      emitSafeDiagnostic(emitDiagnostic, safeCorrelationId, 'registry_unexpected_failure');
      return { allowed: false, status: 503 };
    }
    frameAncestorSources = tenantFrameAncestorSources(policy.verifiedDomains);
    if (!frameAncestorSources) {
      emitSafeDiagnostic(emitDiagnostic, safeCorrelationId, 'frame_ancestor_policy_invalid');
      return { allowed: false, status: 503 };
    }
    return { allowed: true, frameAncestorSources };
  } catch {
    emitSafeDiagnostic(emitDiagnostic, safeCorrelationId, 'registry_unexpected_failure');
    return { allowed: false, status: 503 };
  }
}

/** Keep the public policy-gate failure body and security headers generic and unchanged. */
export function createEmbedPolicyDeniedResponse(status: 404 | 503): Response {
  return new Response(status === 404 ? 'Not found' : 'Widget policy is temporarily unavailable.', {
    status,
    headers: {
      'Content-Security-Policy': "frame-ancestors 'none'; object-src 'none'; base-uri 'none'",
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
