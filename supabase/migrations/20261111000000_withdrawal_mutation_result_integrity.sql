-- Preserve the distinct result shape for completed capture and withdrawal
-- idempotency records, and finalize withdrawal records with their lead ID.
-- Apply after 20261110000000_executor_extensions_schema_usage.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
BEGIN
  IF to_regclass('public.lead_contact_mutation_requests') IS NULL THEN
    RAISE EXCEPTION 'Required table public.lead_contact_mutation_requests is missing';
  END IF;
  IF to_regprocedure('public.withdraw_lead_contact_consent(uuid,uuid,uuid,text,text)') IS NULL THEN
    RAISE EXCEPTION 'Required procedure public.withdraw_lead_contact_consent(uuid,uuid,uuid,text,text) is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    WHERE c.conrelid = 'public.lead_contact_mutation_requests'::regclass
      AND c.conname = 'lead_contact_mutation_requests_check'
      AND c.contype = 'c'
  ) THEN
    RAISE EXCEPTION 'Expected lead_contact_mutation_requests operation-result constraint is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'lead_contact_executor'
  ) THEN
    RAISE EXCEPTION 'Required role lead_contact_executor is missing';
  END IF;
END
$$;

ALTER TABLE public.lead_contact_mutation_requests
  DROP CONSTRAINT lead_contact_mutation_requests_check,
  ADD CONSTRAINT lead_contact_mutation_requests_check CHECK (
    (lead_id IS NULL AND consent_event_id IS NULL AND is_new_lead IS NULL)
    OR (
      operation = 'capture'
      AND lead_id IS NOT NULL
      AND consent_event_id IS NOT NULL
      AND is_new_lead IS NOT NULL
    )
    OR (
      operation = 'withdraw'
      AND lead_id IS NOT NULL
      AND consent_event_id IS NOT NULL
      AND is_new_lead IS NULL
    )
  );

DO $$
DECLARE
  v_migration_role NAME := current_user;
  v_migration_is_superuser BOOLEAN;
BEGIN
  IF v_migration_role = 'lead_contact_executor' THEN
    RAISE EXCEPTION 'Migration role cannot be lead_contact_executor';
  END IF;

  SELECT rolsuper INTO v_migration_is_superuser
  FROM pg_catalog.pg_roles
  WHERE rolname = v_migration_role;

  IF NOT v_migration_is_superuser THEN
    EXECUTE format(
      'GRANT lead_contact_executor TO %1$I WITH ADMIN FALSE, INHERIT FALSE, SET TRUE GRANTED BY %1$I',
      v_migration_role
    );
  END IF;
END
$$;

GRANT CREATE ON SCHEMA public TO lead_contact_executor;

SET LOCAL ROLE lead_contact_executor;

CREATE OR REPLACE FUNCTION public.withdraw_lead_contact_consent(
  p_idempotency_key UUID,
  p_conversation_id UUID,
  p_lead_id UUID,
  p_notice_version TEXT,
  p_contact_channel TEXT
)
RETURNS TABLE (lead_id UUID, replayed BOOLEAN)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_fingerprint CHAR(64);
  v_inserted INTEGER;
  v_existing public.lead_contact_mutation_requests%ROWTYPE;
  v_event_id UUID;
BEGIN
  IF p_idempotency_key IS NULL OR p_idempotency_key::TEXT !~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR p_conversation_id IS NULL OR p_lead_id IS NULL OR p_notice_version IS NULL
     OR p_contact_channel NOT IN ('phone', 'email', 'whatsapp', 'any') THEN
    RAISE EXCEPTION 'Consent withdrawal request is invalid';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.lead_contact_consent_notices n
    WHERE n.notice_version = p_notice_version
      AND n.purpose = 'property_enquiry_follow_up'
  ) THEN
    RAISE EXCEPTION 'Consent notice version is missing or invalid';
  END IF;

  v_fingerprint := encode(extensions.digest(convert_to(jsonb_build_object(
    'operation', 'withdraw',
    'conversation_id', p_conversation_id,
    'lead_id', p_lead_id,
    'notice_version', p_notice_version,
    'contact_channel', p_contact_channel
  )::TEXT, 'UTF8'), 'sha256'), 'hex');

  INSERT INTO public.lead_contact_mutation_requests (
    idempotency_key, operation, request_fingerprint, conversation_id
  )
  VALUES (p_idempotency_key, 'withdraw', v_fingerprint, p_conversation_id)
  ON CONFLICT (idempotency_key) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  IF v_inserted = 0 THEN
    SELECT * INTO v_existing
    FROM public.lead_contact_mutation_requests
    WHERE idempotency_key = p_idempotency_key
    FOR UPDATE;
    IF v_existing.operation <> 'withdraw'
       OR v_existing.request_fingerprint <> v_fingerprint
       OR v_existing.conversation_id <> p_conversation_id THEN
      RAISE EXCEPTION 'Idempotency key reused with a different consent request';
    END IF;
    IF v_existing.lead_id IS NULL OR v_existing.consent_event_id IS NULL THEN
      RAISE EXCEPTION 'Consent withdrawal request is incomplete';
    END IF;
    RETURN QUERY SELECT v_existing.lead_id, TRUE;
    RETURN;
  END IF;

  PERFORM 1 FROM public.conversations c
  WHERE c.id = p_conversation_id AND c.lead_id = p_lead_id
  FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Lead does not belong to the supplied conversation';
  END IF;
  PERFORM 1 FROM public.leads WHERE id = p_lead_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Lead does not exist'; END IF;

  INSERT INTO public.lead_contact_consent_events (
    lead_id, conversation_id, action, purpose, contact_channel,
    notice_version, occurred_at, captured_by
  )
  VALUES (
    p_lead_id, p_conversation_id, 'withdrawn', 'property_enquiry_follow_up',
    p_contact_channel, p_notice_version, clock_timestamp(), 'visitor'
  )
  RETURNING id INTO v_event_id;

  UPDATE public.lead_contact_mutation_requests
  SET lead_id = p_lead_id, consent_event_id = v_event_id
  WHERE idempotency_key = p_idempotency_key;

  RETURN QUERY SELECT p_lead_id, FALSE;
END
$$;

RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM lead_contact_executor;

DO $$
DECLARE
  v_migration_role NAME := current_user;
  v_migration_is_superuser BOOLEAN;
BEGIN
  SELECT rolsuper INTO v_migration_is_superuser
  FROM pg_catalog.pg_roles
  WHERE rolname = v_migration_role;

  IF NOT v_migration_is_superuser THEN
    EXECUTE format(
      'REVOKE lead_contact_executor FROM %1$I GRANTED BY %1$I',
      v_migration_role
    );
  END IF;

  IF has_schema_privilege('lead_contact_executor', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'lead_contact_executor retained CREATE on schema public';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
    WHERE p.oid = 'public.withdraw_lead_contact_consent(uuid,uuid,uuid,text,text)'::regprocedure
      AND p.prosecdef
      AND r.rolname = 'lead_contact_executor'
      AND p.proconfig IS NOT DISTINCT FROM ARRAY['search_path=pg_catalog, public']::TEXT[]
  ) THEN
    RAISE EXCEPTION 'Withdrawal procedure lost its executor ownership or security configuration';
  END IF;
  IF NOT has_function_privilege(
    'service_role',
    'public.withdraw_lead_contact_consent(uuid,uuid,uuid,text,text)',
    'EXECUTE'
  ) OR has_function_privilege(
    'anon',
    'public.withdraw_lead_contact_consent(uuid,uuid,uuid,text,text)',
    'EXECUTE'
  ) OR has_function_privilege(
    'authenticated',
    'public.withdraw_lead_contact_consent(uuid,uuid,uuid,text,text)',
    'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'Withdrawal procedure execution privileges changed unexpectedly';
  END IF;
END
$$;
