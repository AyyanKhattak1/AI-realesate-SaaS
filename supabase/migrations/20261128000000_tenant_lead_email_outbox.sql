-- Tenant email notification outbox. Additive: the existing Zoho claim RPC is untouched.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
DECLARE
  v_migration_role NAME := current_user;
  v_migration_is_superuser BOOLEAN;
BEGIN
  IF to_regclass('public.lead_events') IS NULL OR to_regclass('public.agency_settings') IS NULL THEN
    RAISE EXCEPTION 'Required tenant tables are missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'lead_contact_executor') THEN
    RAISE EXCEPTION 'lead_contact_executor role is missing';
  END IF;
  SELECT rolsuper INTO v_migration_is_superuser FROM pg_catalog.pg_roles WHERE rolname = v_migration_role;
  IF NOT v_migration_is_superuser THEN
    EXECUTE format('GRANT lead_contact_executor TO %1$I WITH ADMIN FALSE, INHERIT FALSE, SET TRUE GRANTED BY %1$I', v_migration_role);
  END IF;
END
$$;

GRANT SELECT ON TABLE public.agency_settings TO lead_contact_executor;
GRANT INSERT ON TABLE public.lead_events TO lead_contact_executor;
GRANT SELECT, UPDATE ON TABLE public.lead_events TO lead_contact_executor;
GRANT USAGE, CREATE ON SCHEMA public TO lead_contact_executor;
GRANT EXECUTE ON FUNCTION public.capture_lead_with_contact_consent(UUID, TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT)
  TO lead_contact_executor;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_policies
    WHERE schemaname = 'public' AND tablename = 'agency_settings'
      AND policyname = 'lead_contact_executor_reads_agency_settings'
  ) THEN
    CREATE POLICY lead_contact_executor_reads_agency_settings
      ON public.agency_settings FOR SELECT TO lead_contact_executor USING (TRUE);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_policies
    WHERE schemaname = 'public' AND tablename = 'lead_events'
      AND policyname = 'lead_contact_executor_manages_lead_events'
  ) THEN
    CREATE POLICY lead_contact_executor_manages_lead_events
      ON public.lead_events FOR ALL TO lead_contact_executor
      USING (TRUE) WITH CHECK (TRUE);
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_lead_events_email_claim
  ON public.lead_events (status, next_retry_at, lease_timeout_at, created_at)
  WHERE event_type = 'lead.email_notification_requested'
    AND status IN ('pending', 'processing', 'failed');

SET LOCAL ROLE lead_contact_executor;

-- Match the application's Zod 4 practical email rules, plus reject domain
-- labels ending in hyphens and enforce the existing 320-character limit.
CREATE OR REPLACE FUNCTION public.is_valid_notification_email(p_email TEXT)
RETURNS BOOLEAN
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = pg_catalog
AS $function$
  SELECT p_email IS NOT NULL
    AND length(p_email) <= 320
    AND p_email ~ $re$^([A-Za-z0-9_'+-]+\.)*[A-Za-z0-9_'+-]*[A-Za-z0-9_+-]@([A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z]{2,}$$re$;
$function$;
REVOKE ALL ON FUNCTION public.is_valid_notification_email(TEXT) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.capture_lead_with_contact_consent_and_email_event(
  p_idempotency_key UUID,
  p_session_id TEXT,
  p_conversation_id UUID,
  p_notice_version TEXT,
  p_phone TEXT,
  p_contact_channel TEXT,
  p_full_name TEXT,
  p_email TEXT,
  p_sender TEXT,
  p_subject TEXT,
  p_text TEXT
)
RETURNS TABLE (lead_id UUID, is_new_lead BOOLEAN, replayed BOOLEAN)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_capture RECORD;
  v_settings_count INTEGER;
  v_recipient TEXT;
  v_event_status TEXT := 'pending';
  v_reason TEXT;
  v_event_key TEXT;
  v_crm_event_key TEXT;
  v_crm_payload JSONB;
BEGIN
  IF p_sender IS NULL OR btrim(p_sender) = '' OR length(p_sender) > 320
     OR p_subject IS NULL OR btrim(p_subject) = '' OR length(p_subject) > 998
     OR p_text IS NULL OR btrim(p_text) = '' OR length(p_text) > 10000 THEN
    RAISE EXCEPTION 'Email notification snapshot is invalid';
  END IF;

  SELECT count(*)::INTEGER, min(s.primary_contact_email)
  INTO v_settings_count, v_recipient
  FROM public.agency_settings AS s
  WHERE s.is_singleton = TRUE;

  IF v_settings_count = 0 THEN
    v_event_status := 'dead_letter';
    v_reason := 'SETTINGS_NOT_CONFIGURED';
    v_recipient := NULL;
  ELSIF v_settings_count <> 1 THEN
    v_event_status := 'dead_letter';
    v_reason := 'SETTINGS_INVALID';
    v_recipient := NULL;
  ELSIF v_recipient IS NULL OR btrim(v_recipient) = '' THEN
    v_event_status := 'dead_letter';
    v_reason := 'RECIPIENT_NOT_CONFIGURED';
    v_recipient := NULL;
  ELSIF NOT public.is_valid_notification_email(v_recipient) THEN
    v_event_status := 'dead_letter';
    v_reason := 'RECIPIENT_INVALID';
    v_recipient := NULL;
  END IF;

  SELECT * INTO STRICT v_capture
  FROM public.capture_lead_with_contact_consent(
    p_idempotency_key, p_session_id, p_conversation_id, p_notice_version,
    p_phone, p_contact_channel, p_full_name, p_email
  );

  -- Preserve the existing CRM event contract exactly; insert it in this same
  -- transaction so either outbox failure rolls back capture and both events.
  v_crm_event_key := 'crm-sync-' || p_idempotency_key::TEXT;
  v_crm_payload := jsonb_build_object(
    'lead_id', v_capture.lead_id,
    'phone', btrim(p_phone),
    'full_name', NULLIF(btrim(p_full_name), ''),
    'email', NULLIF(btrim(p_email), ''),
    'preferred_contact_channel', p_contact_channel,
    'notice_version', p_notice_version
  );
  INSERT INTO public.lead_events (
    lead_id, conversation_id, event_type, payload, status, attempt_count,
    max_attempts, idempotency_key
  ) VALUES (
    v_capture.lead_id, p_conversation_id, 'lead.captured', v_crm_payload,
    'pending', 0, 5, v_crm_event_key
  ) ON CONFLICT (idempotency_key) DO NOTHING;
  IF NOT FOUND AND NOT EXISTS (
    SELECT 1 FROM public.lead_events AS existing
    WHERE existing.idempotency_key = v_crm_event_key
      AND existing.event_type = 'lead.captured'
      AND existing.lead_id = v_capture.lead_id
      AND existing.conversation_id = p_conversation_id
      AND existing.payload = v_crm_payload
  ) THEN
    RAISE EXCEPTION 'CRM outbox idempotency conflict';
  END IF;

  v_event_key := 'lead-email-' || p_idempotency_key::TEXT;
  INSERT INTO public.lead_events (
    lead_id, conversation_id, event_type, payload, status, attempt_count,
    max_attempts, idempotency_key, last_error
  ) VALUES (
    v_capture.lead_id,
    p_conversation_id,
    'lead.email_notification_requested',
    jsonb_build_object(
      'recipient', v_recipient,
      'sender', btrim(p_sender),
      'subject', p_subject,
      'text', p_text,
      'render_version', 1
    ),
    v_event_status,
    0,
    5,
    v_event_key,
    v_reason
  ) ON CONFLICT (idempotency_key) DO NOTHING;
  IF NOT FOUND AND NOT EXISTS (
    SELECT 1 FROM public.lead_events AS existing
    WHERE existing.idempotency_key = v_event_key
      AND existing.event_type = 'lead.email_notification_requested'
      AND existing.lead_id = v_capture.lead_id
      AND existing.conversation_id = p_conversation_id
  ) THEN
    RAISE EXCEPTION 'Email outbox idempotency conflict';
  END IF;

  RETURN QUERY SELECT v_capture.lead_id, v_capture.is_new_lead, v_capture.replayed;
END;
$$;

REVOKE ALL ON FUNCTION public.capture_lead_with_contact_consent_and_email_event(UUID, TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.capture_lead_with_contact_consent_and_email_event(UUID, TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT)
  TO service_role;

CREATE OR REPLACE FUNCTION public.claim_lead_email_events(
  p_batch_size INT DEFAULT 10,
  p_lease_seconds INT DEFAULT 60
)
RETURNS SETOF public.lead_events
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_now TIMESTAMPTZ := clock_timestamp();
  v_batch_size INT := greatest(1, least(coalesce(p_batch_size, 10), 50));
  v_lease_seconds INT := greatest(10, least(coalesce(p_lease_seconds, 60), 600));
  v_owner TEXT := 'email-' || gen_random_uuid()::TEXT;
BEGIN
  UPDATE public.lead_events
  SET status = 'dead_letter',
      last_error = coalesce(last_error, 'ATTEMPTS_EXHAUSTED'),
      locked_at = NULL, locked_by = NULL, lease_timeout_at = NULL, updated_at = v_now
  WHERE event_type = 'lead.email_notification_requested'
    AND status = 'processing' AND lease_timeout_at <= v_now
    AND attempt_count >= max_attempts;

  RETURN QUERY
  WITH claimable AS (
    SELECT id FROM public.lead_events
    WHERE event_type = 'lead.email_notification_requested'
      AND ((status IN ('pending', 'failed') AND next_retry_at <= v_now)
        OR (status = 'processing' AND lease_timeout_at <= v_now))
      AND attempt_count < max_attempts
    ORDER BY created_at ASC
    LIMIT v_batch_size
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.lead_events e
  SET status = 'processing', attempt_count = e.attempt_count + 1,
      locked_at = v_now, locked_by = v_owner,
      lease_timeout_at = v_now + (v_lease_seconds || ' seconds')::INTERVAL,
      updated_at = v_now
  FROM claimable c WHERE e.id = c.id
  RETURNING e.*;
END;
$$;

CREATE OR REPLACE FUNCTION public.finish_lead_email_event(
  p_event_id UUID,
  p_lease_owner TEXT,
  p_outcome TEXT,
  p_error_code TEXT DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_now TIMESTAMPTZ := clock_timestamp();
  v_status TEXT;
  v_retry_at TIMESTAMPTZ;
BEGIN
  IF p_outcome IS NULL OR p_outcome NOT IN ('success', 'retryable_failure', 'permanent_failure') THEN
    RETURN FALSE;
  END IF;
  IF p_outcome = 'success' THEN
    UPDATE public.lead_events SET status = 'dispatched', dispatched_at = v_now,
      last_error = NULL, locked_at = NULL, locked_by = NULL, lease_timeout_at = NULL, updated_at = v_now
    WHERE id = p_event_id AND event_type = 'lead.email_notification_requested'
      AND status = 'processing' AND locked_by = p_lease_owner AND lease_timeout_at > v_now;
    RETURN FOUND;
  END IF;

  UPDATE public.lead_events
  SET status = CASE WHEN p_outcome = 'permanent_failure' OR attempt_count >= max_attempts
                    THEN 'dead_letter' ELSE 'failed' END,
      next_retry_at = v_now + (power(attempt_count::NUMERIC, 3) * 30) * INTERVAL '1 second',
      last_error = left(coalesce(nullif(p_error_code, ''), 'DELIVERY_FAILED'), 100),
      locked_at = NULL, locked_by = NULL, lease_timeout_at = NULL, updated_at = v_now
  WHERE id = p_event_id AND event_type = 'lead.email_notification_requested'
    AND status = 'processing' AND locked_by = p_lease_owner AND lease_timeout_at > v_now;
  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_lead_email_events(INT, INT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finish_lead_email_event(UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_lead_email_events(INT, INT) TO service_role;
GRANT EXECUTE ON FUNCTION public.finish_lead_email_event(UUID, TEXT, TEXT, TEXT) TO service_role;

RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM lead_contact_executor;
DO $$
DECLARE
  v_migration_role NAME := current_user;
  v_migration_is_superuser BOOLEAN;
BEGIN
  SELECT rolsuper INTO v_migration_is_superuser FROM pg_catalog.pg_roles WHERE rolname = v_migration_role;
  IF NOT v_migration_is_superuser THEN
    EXECUTE format('REVOKE lead_contact_executor FROM %1$I GRANTED BY %1$I', v_migration_role);
  END IF;
END
$$;
