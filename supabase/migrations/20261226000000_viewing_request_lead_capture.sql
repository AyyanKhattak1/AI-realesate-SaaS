-- Add viewing-request context to the existing atomic consent and email capture.
-- Apply after 20261128000000_tenant_lead_email_outbox.sql.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Follow the restricted-owner setup used by 20261128000000_tenant_lead_email_outbox.sql.
DO $$
DECLARE
  v_migration_role NAME := current_user;
  v_migration_is_superuser BOOLEAN;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'lead_contact_executor') THEN
    RAISE EXCEPTION 'lead_contact_executor role is missing';
  END IF;
  SELECT rolsuper INTO v_migration_is_superuser
  FROM pg_catalog.pg_roles WHERE rolname = v_migration_role;
  IF NOT v_migration_is_superuser THEN
    EXECUTE format(
      'GRANT lead_contact_executor TO %1$I WITH ADMIN FALSE, INHERIT FALSE, SET TRUE GRANTED BY %1$I',
      v_migration_role
    );
  END IF;
END
$$;

ALTER TABLE public.leads
  ADD COLUMN IF NOT EXISTS capture_purpose TEXT NOT NULL DEFAULT 'general_enquiry',
  ADD COLUMN IF NOT EXISTS property_id UUID REFERENCES public.properties(id) ON DELETE RESTRICT;

-- The executor already has SELECT on leads, but its UPDATE grants are
-- deliberately column-scoped. Add only the two columns this RPC now updates.
GRANT UPDATE (capture_purpose, property_id) ON TABLE public.leads TO lead_contact_executor;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.leads'::regclass AND conname = 'chk_leads_capture_purpose'
  ) THEN
    ALTER TABLE public.leads ADD CONSTRAINT chk_leads_capture_purpose
      CHECK (capture_purpose IN ('general_enquiry', 'viewing_request'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.leads'::regclass AND conname = 'chk_leads_viewing_property_required'
  ) THEN
    ALTER TABLE public.leads ADD CONSTRAINT chk_leads_viewing_property_required
      CHECK (capture_purpose <> 'viewing_request' OR property_id IS NOT NULL);
  END IF;
END
$$;

-- Replace the prior signature so positional legacy calls still use the new
-- defaults instead of becoming ambiguous with an overload.
DROP FUNCTION public.capture_lead_with_contact_consent_and_email_event(
  UUID, TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT
);

-- The previous migration creates this SECURITY DEFINER function while acting
-- as lead_contact_executor. Keep that ownership boundary for the replacement.
GRANT CREATE ON SCHEMA public TO lead_contact_executor;
SET LOCAL ROLE lead_contact_executor;

CREATE FUNCTION public.capture_lead_with_contact_consent_and_email_event(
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
  p_text TEXT,
  p_capture_purpose TEXT DEFAULT 'general_enquiry',
  p_property_id UUID DEFAULT NULL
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
  v_existing_purpose TEXT;
  v_existing_property_id UUID;
BEGIN
  IF p_capture_purpose IS NULL OR p_capture_purpose NOT IN ('general_enquiry', 'viewing_request') THEN
    RAISE EXCEPTION 'Lead capture purpose is invalid';
  END IF;
  IF p_capture_purpose = 'viewing_request' AND p_property_id IS NULL THEN
    RAISE EXCEPTION 'A viewing request requires a verified property';
  END IF;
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
    v_event_status := 'dead_letter'; v_reason := 'SETTINGS_NOT_CONFIGURED'; v_recipient := NULL;
  ELSIF v_settings_count <> 1 THEN
    v_event_status := 'dead_letter'; v_reason := 'SETTINGS_INVALID'; v_recipient := NULL;
  ELSIF v_recipient IS NULL OR btrim(v_recipient) = '' THEN
    v_event_status := 'dead_letter'; v_reason := 'RECIPIENT_NOT_CONFIGURED'; v_recipient := NULL;
  ELSIF NOT public.is_valid_notification_email(v_recipient) THEN
    v_event_status := 'dead_letter'; v_reason := 'RECIPIENT_INVALID'; v_recipient := NULL;
  END IF;

  SELECT * INTO STRICT v_capture
  FROM public.capture_lead_with_contact_consent(
    p_idempotency_key, p_session_id, p_conversation_id, p_notice_version,
    p_phone, p_contact_channel, p_full_name, p_email
  );

  IF v_capture.replayed THEN
    SELECT l.capture_purpose, l.property_id INTO v_existing_purpose, v_existing_property_id
    FROM public.leads l WHERE l.id = v_capture.lead_id;
    IF v_existing_purpose IS DISTINCT FROM p_capture_purpose
       OR v_existing_property_id IS DISTINCT FROM p_property_id THEN
      RAISE EXCEPTION 'Idempotency key reused with a different capture purpose or property';
    END IF;
  ELSE
    UPDATE public.leads
    SET capture_purpose = p_capture_purpose, property_id = p_property_id,
        updated_at = clock_timestamp()
    WHERE id = v_capture.lead_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Captured lead record is unavailable'; END IF;
  END IF;

  -- Preserve the CRM event contract and add the capture context for consumers.
  v_crm_event_key := 'crm-sync-' || p_idempotency_key::TEXT;
  v_crm_payload := jsonb_build_object(
    'lead_id', v_capture.lead_id,
    'phone', btrim(p_phone),
    'full_name', NULLIF(btrim(p_full_name), ''),
    'email', NULLIF(btrim(p_email), ''),
    'preferred_contact_channel', p_contact_channel,
    'notice_version', p_notice_version,
    'capture_purpose', p_capture_purpose,
    'property_id', p_property_id
  );
  INSERT INTO public.lead_events (
    lead_id, conversation_id, event_type, payload, status, attempt_count, max_attempts, idempotency_key
  ) VALUES (
    v_capture.lead_id, p_conversation_id, 'lead.captured', v_crm_payload, 'pending', 0, 5, v_crm_event_key
  ) ON CONFLICT (idempotency_key) DO NOTHING;
  IF NOT FOUND AND NOT EXISTS (
    SELECT 1 FROM public.lead_events existing
    WHERE existing.idempotency_key = v_crm_event_key AND existing.event_type = 'lead.captured'
      AND existing.lead_id = v_capture.lead_id AND existing.conversation_id = p_conversation_id
      AND (existing.payload = v_crm_payload OR (
        p_capture_purpose = 'general_enquiry' AND p_property_id IS NULL
        AND existing.payload = v_crm_payload - 'capture_purpose' - 'property_id'
      ))
  ) THEN RAISE EXCEPTION 'CRM outbox idempotency conflict'; END IF;

  v_event_key := 'lead-email-' || p_idempotency_key::TEXT;
  INSERT INTO public.lead_events (
    lead_id, conversation_id, event_type, payload, status, attempt_count, max_attempts, idempotency_key, last_error
  ) VALUES (
    v_capture.lead_id, p_conversation_id, 'lead.email_notification_requested',
    jsonb_build_object('recipient', v_recipient, 'sender', btrim(p_sender), 'subject', p_subject,
      'text', p_text, 'render_version', 1),
    v_event_status, 0, 5, v_event_key, v_reason
  ) ON CONFLICT (idempotency_key) DO NOTHING;
  IF NOT FOUND AND NOT EXISTS (
    SELECT 1 FROM public.lead_events existing
    WHERE existing.idempotency_key = v_event_key
      AND existing.event_type = 'lead.email_notification_requested'
      AND existing.lead_id = v_capture.lead_id AND existing.conversation_id = p_conversation_id
  ) THEN RAISE EXCEPTION 'Email outbox idempotency conflict'; END IF;

  RETURN QUERY SELECT v_capture.lead_id, v_capture.is_new_lead, v_capture.replayed;
END;
$$;

REVOKE ALL ON FUNCTION public.capture_lead_with_contact_consent_and_email_event(
  UUID, TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, UUID
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.capture_lead_with_contact_consent_and_email_event(
  UUID, TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, UUID
) TO service_role;

RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM lead_contact_executor;
DO $$
DECLARE
  v_migration_role NAME := current_user;
  v_migration_is_superuser BOOLEAN;
BEGIN
  SELECT rolsuper INTO v_migration_is_superuser
  FROM pg_catalog.pg_roles WHERE rolname = v_migration_role;
  IF NOT v_migration_is_superuser THEN
    EXECUTE format(
      'REVOKE lead_contact_executor FROM %1$I GRANTED BY %1$I',
      v_migration_role
    );
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
    WHERE p.oid = 'public.capture_lead_with_contact_consent_and_email_event(uuid,text,uuid,text,text,text,text,text,text,text,text,text,uuid)'::regprocedure
      AND p.prosecdef
      AND p.pronargs = 13
      AND p.pronargdefaults = 2
      AND r.rolname = 'lead_contact_executor'
  ) THEN
    RAISE EXCEPTION 'Viewing lead capture RPC has invalid identity or restricted owner';
  END IF;

  IF to_regprocedure('public.capture_lead_with_contact_consent_and_email_event(uuid,text,uuid,text,text,text,text,text,text,text,text)') IS NOT NULL THEN
    RAISE EXCEPTION 'Legacy lead capture RPC overload remains installed';
  END IF;

  IF NOT has_function_privilege(
       'service_role',
       'public.capture_lead_with_contact_consent_and_email_event(uuid,text,uuid,text,text,text,text,text,text,text,text,text,uuid)',
       'EXECUTE'
     )
     OR has_function_privilege(
       'anon',
       'public.capture_lead_with_contact_consent_and_email_event(uuid,text,uuid,text,text,text,text,text,text,text,text,text,uuid)',
       'EXECUTE'
     )
     OR has_function_privilege(
       'authenticated',
       'public.capture_lead_with_contact_consent_and_email_event(uuid,text,uuid,text,text,text,text,text,text,text,text,text,uuid)',
       'EXECUTE'
     ) THEN
    RAISE EXCEPTION 'Viewing lead capture RPC has invalid execution grants';
  END IF;

  IF has_table_privilege('lead_contact_executor', 'public.leads', 'UPDATE')
     OR NOT has_column_privilege('lead_contact_executor', 'public.leads', 'capture_purpose', 'UPDATE')
     OR NOT has_column_privilege('lead_contact_executor', 'public.leads', 'property_id', 'UPDATE')
     OR NOT has_column_privilege('lead_contact_executor', 'public.leads', 'updated_at', 'UPDATE') THEN
    RAISE EXCEPTION 'lead_contact_executor has invalid lead UPDATE privileges';
  END IF;
END
$$;
