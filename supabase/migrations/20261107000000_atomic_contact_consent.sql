-- Atomic contact capture and immutable consent notice registry.
-- Apply after 20261106000000_agency_persistence_hardening.sql.
-- The capture and withdrawal RPCs are the only service_role write path for
-- consent events. No visitor PII is copied into idempotency metadata.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
BEGIN
  IF to_regclass('public.leads') IS NULL
     OR to_regclass('public.conversations') IS NULL
     OR to_regclass('public.lead_contact_consent_events') IS NULL THEN
    RAISE EXCEPTION 'Agency schema and persistence hardening must be applied first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role')
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    RAISE EXCEPTION 'Expected Supabase roles are missing';
  END IF;
END
$$;

DO $$
DECLARE
  v_role RECORD;
  v_migration_role RECORD;
  v_role_created BOOLEAN := FALSE;
  v_membership_count INTEGER;
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_roles
    WHERE rolname = current_user
      AND (rolcreaterole OR rolsuper)
  ) THEN
    RAISE EXCEPTION 'Migration role % must have CREATEROLE to provision a restricted executor role', current_user;
  END IF;

  SELECT * INTO v_role
  FROM pg_catalog.pg_roles
  WHERE rolname = 'lead_contact_executor';

  IF FOUND THEN
    IF v_role.rolsuper OR v_role.rolcanlogin OR v_role.rolinherit
       OR v_role.rolcreatedb OR v_role.rolcreaterole
       OR v_role.rolreplication OR v_role.rolbypassrls THEN
      RAISE EXCEPTION 'Refusing to use lead_contact_executor with unsafe role attributes';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_auth_members
      WHERE roleid = v_role.oid OR member = v_role.oid
    ) THEN
      SELECT * INTO v_migration_role
      FROM pg_catalog.pg_roles
      WHERE rolname = current_user;
      SELECT count(*) INTO v_membership_count
      FROM pg_catalog.pg_auth_members
      WHERE roleid = v_role.oid OR member = v_role.oid;
      IF v_membership_count <> 1
         OR v_migration_role.rolsuper
         OR NOT v_migration_role.rolcreaterole
         OR NOT EXISTS (
           SELECT 1
           FROM pg_catalog.pg_auth_members m
           JOIN pg_catalog.pg_roles bootstrap_role ON bootstrap_role.oid = m.grantor
           WHERE m.member = v_migration_role.oid
             AND m.roleid = v_role.oid
             AND m.grantor = 10::OID
             AND bootstrap_role.rolsuper
             AND m.admin_option
             AND NOT m.inherit_option
             AND NOT m.set_option
         ) THEN
        RAISE EXCEPTION 'Refusing to use lead_contact_executor with unexpected role memberships';
      END IF;
    END IF;
    IF EXISTS (
      SELECT 1
      FROM pg_catalog.pg_shdepend d
      WHERE d.refclassid = 'pg_catalog.pg_authid'::regclass
        AND d.refobjid = v_role.oid
        AND d.deptype = 'o'
    ) THEN
      RAISE EXCEPTION 'Refusing to use lead_contact_executor because it owns existing database objects';
    END IF;
    IF EXISTS (
      SELECT 1
      FROM pg_catalog.pg_shdepend d
      WHERE d.refclassid = 'pg_catalog.pg_authid'::regclass
        AND d.refobjid = v_role.oid
        AND d.deptype = 'a'
    ) THEN
      RAISE EXCEPTION 'Refusing to use lead_contact_executor because it has existing object privileges';
    END IF;
  ELSE
    CREATE ROLE lead_contact_executor NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    v_role_created := TRUE;
  END IF;

  SELECT * INTO v_role
  FROM pg_catalog.pg_roles
  WHERE rolname = 'lead_contact_executor';
  IF NOT FOUND
     OR v_role.rolsuper OR v_role.rolcanlogin OR v_role.rolinherit
     OR v_role.rolcreatedb OR v_role.rolcreaterole
     OR v_role.rolreplication OR v_role.rolbypassrls THEN
    RAISE EXCEPTION 'lead_contact_executor was not created with restricted role attributes';
  END IF;
  SELECT * INTO v_migration_role
  FROM pg_catalog.pg_roles
  WHERE rolname = current_user;
  SELECT count(*) INTO v_membership_count
  FROM pg_catalog.pg_auth_members
  WHERE roleid = v_role.oid OR member = v_role.oid;
  IF v_membership_count > 1
     OR (v_membership_count = 1 AND (
       v_migration_role.rolsuper
       OR NOT v_migration_role.rolcreaterole
       OR NOT EXISTS (
         SELECT 1
         FROM pg_catalog.pg_auth_members m
         JOIN pg_catalog.pg_roles bootstrap_role ON bootstrap_role.oid = m.grantor
         WHERE m.member = v_migration_role.oid
           AND m.roleid = v_role.oid
           AND m.grantor = 10::OID
           AND bootstrap_role.rolsuper
           AND m.admin_option
           AND NOT m.inherit_option
           AND NOT m.set_option
       )
     ))
     OR (v_role_created AND v_migration_role.rolcreaterole
         AND NOT v_migration_role.rolsuper AND v_membership_count <> 1) THEN
    RAISE EXCEPTION 'lead_contact_executor has unexpected role memberships';
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO lead_contact_executor;
GRANT CREATE ON SCHEMA public TO lead_contact_executor;

CREATE TABLE public.lead_contact_consent_notices (
  notice_version TEXT PRIMARY KEY CHECK (length(btrim(notice_version)) BETWEEN 1 AND 64),
  purpose TEXT NOT NULL CHECK (purpose IN ('property_enquiry_follow_up')),
  notice_text TEXT NOT NULL CHECK (length(btrim(notice_text)) BETWEEN 1 AND 2000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

INSERT INTO public.lead_contact_consent_notices (notice_version, purpose, notice_text)
VALUES (
  'contact-follow-up-v1',
  'property_enquiry_follow_up',
  'I agree that the agency may use these details to respond to my property enquiry.'
);

CREATE FUNCTION public.reject_consent_notice_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'Consent notices are immutable; add a new notice version';
END
$$;

CREATE TRIGGER trg_consent_notices_immutable
  BEFORE UPDATE OR DELETE ON public.lead_contact_consent_notices
  FOR EACH ROW EXECUTE FUNCTION public.reject_consent_notice_mutation();

ALTER TABLE public.lead_contact_consent_notices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.leads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lead_contact_consent_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.lead_contact_consent_notices FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.lead_contact_consent_notices TO service_role, lead_contact_executor;
CREATE POLICY lead_contact_executor_reads_consent_notices
  ON public.lead_contact_consent_notices FOR SELECT TO lead_contact_executor USING (TRUE);

CREATE TABLE public.lead_contact_mutation_requests (
  idempotency_key UUID PRIMARY KEY
    CHECK (idempotency_key::TEXT ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  operation TEXT NOT NULL CHECK (operation IN ('capture', 'withdraw')),
  request_fingerprint CHAR(64) NOT NULL CHECK (request_fingerprint ~ '^[0-9a-f]{64}$'),
  conversation_id UUID NOT NULL REFERENCES public.conversations(id) ON DELETE RESTRICT,
  lead_id UUID REFERENCES public.leads(id) ON DELETE RESTRICT,
  consent_event_id UUID REFERENCES public.lead_contact_consent_events(id) ON DELETE RESTRICT,
  is_new_lead BOOLEAN,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CHECK (
    (lead_id IS NULL AND consent_event_id IS NULL AND is_new_lead IS NULL)
    OR (lead_id IS NOT NULL AND consent_event_id IS NOT NULL AND is_new_lead IS NOT NULL)
  )
);

ALTER TABLE public.lead_contact_mutation_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.lead_contact_mutation_requests FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.lead_contact_mutation_requests TO lead_contact_executor;
CREATE POLICY lead_contact_executor_manages_mutations
  ON public.lead_contact_mutation_requests FOR ALL TO lead_contact_executor
  USING (TRUE) WITH CHECK (TRUE);

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE public.lead_contact_consent_events FROM service_role;
GRANT SELECT ON TABLE public.lead_contact_consent_events TO service_role;
GRANT SELECT, INSERT ON TABLE public.lead_contact_consent_events TO lead_contact_executor;
CREATE POLICY lead_contact_executor_inserts_consent_events
  ON public.lead_contact_consent_events FOR INSERT TO lead_contact_executor WITH CHECK (TRUE);
CREATE POLICY lead_contact_executor_reads_consent_events
  ON public.lead_contact_consent_events FOR SELECT TO lead_contact_executor USING (TRUE);

GRANT SELECT, INSERT, UPDATE ON TABLE public.leads TO lead_contact_executor;
GRANT SELECT, UPDATE ON TABLE public.conversations TO lead_contact_executor;
GRANT EXECUTE ON FUNCTION public.update_timestamp_column() TO lead_contact_executor;
CREATE POLICY lead_contact_executor_manages_leads
  ON public.leads FOR ALL TO lead_contact_executor USING (TRUE) WITH CHECK (TRUE);
CREATE POLICY lead_contact_executor_links_conversations
  ON public.conversations FOR ALL TO lead_contact_executor USING (TRUE) WITH CHECK (TRUE);

GRANT EXECUTE ON FUNCTION extensions.digest(BYTEA, TEXT) TO lead_contact_executor;

REVOKE INSERT, UPDATE ON TABLE public.leads FROM service_role;
REVOKE DELETE, TRUNCATE ON TABLE public.leads FROM service_role;
REVOKE UPDATE ON TABLE public.conversations FROM service_role;
REVOKE DELETE, TRUNCATE ON TABLE public.conversations FROM service_role;
GRANT SELECT ON TABLE public.leads, public.conversations TO service_role;
GRANT UPDATE (initial_referrer, landing_page, status, summary, metadata)
  ON TABLE public.conversations TO service_role;

DO $$
DECLARE
  v_lead_columns TEXT;
BEGIN
  SELECT string_agg(format('%I', attname), ', ')
  INTO v_lead_columns
  FROM pg_catalog.pg_attribute
  WHERE attrelid = 'public.leads'::regclass
    AND attnum > 0 AND NOT attisdropped;
  EXECUTE format(
    'REVOKE INSERT (%1$s), UPDATE (%1$s) ON TABLE public.leads FROM service_role',
    v_lead_columns
  );
  REVOKE UPDATE (lead_id) ON TABLE public.conversations FROM service_role;
END
$$;

CREATE FUNCTION public.capture_lead_with_contact_consent(
  p_idempotency_key UUID,
  p_session_id TEXT,
  p_conversation_id UUID,
  p_notice_version TEXT,
  p_phone TEXT,
  p_contact_channel TEXT DEFAULT 'any',
  p_full_name TEXT DEFAULT NULL,
  p_email TEXT DEFAULT NULL
)
RETURNS TABLE (lead_id UUID, is_new_lead BOOLEAN, replayed BOOLEAN)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_fingerprint CHAR(64);
  v_inserted INTEGER;
  v_existing public.lead_contact_mutation_requests%ROWTYPE;
  v_lead_id UUID;
  v_is_new BOOLEAN;
  v_notice_valid BOOLEAN;
BEGIN
  IF p_idempotency_key IS NULL OR p_idempotency_key::TEXT !~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'A UUIDv4 idempotency key is required';
  END IF;
  IF p_session_id IS NULL OR btrim(p_session_id) = ''
     OR p_conversation_id IS NULL OR p_notice_version IS NULL
     OR p_phone IS NULL OR length(btrim(p_phone)) NOT BETWEEN 5 AND 32
     OR p_contact_channel NOT IN ('phone', 'email', 'whatsapp', 'any') THEN
    RAISE EXCEPTION 'Contact capture request is invalid';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.lead_contact_consent_notices n
    WHERE n.notice_version = p_notice_version
      AND n.purpose = 'property_enquiry_follow_up'
  ) INTO v_notice_valid;
  IF NOT v_notice_valid THEN
    RAISE EXCEPTION 'Consent notice version is missing or invalid';
  END IF;

  v_fingerprint := encode(extensions.digest(convert_to(jsonb_build_object(
    'operation', 'capture',
    'session_id', p_session_id,
    'conversation_id', p_conversation_id,
    'notice_version', p_notice_version,
    'phone', btrim(p_phone),
    'contact_channel', p_contact_channel,
    'full_name', NULLIF(btrim(p_full_name), ''),
    'email', NULLIF(btrim(p_email), '')
  )::TEXT, 'UTF8'), 'sha256'), 'hex');

  INSERT INTO public.lead_contact_mutation_requests (
    idempotency_key, operation, request_fingerprint, conversation_id
  )
  VALUES (p_idempotency_key, 'capture', v_fingerprint, p_conversation_id)
  ON CONFLICT (idempotency_key) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  IF v_inserted = 0 THEN
    SELECT * INTO v_existing
    FROM public.lead_contact_mutation_requests
    WHERE idempotency_key = p_idempotency_key
    FOR UPDATE;
    IF v_existing.operation <> 'capture'
       OR v_existing.request_fingerprint <> v_fingerprint
       OR v_existing.conversation_id <> p_conversation_id THEN
      RAISE EXCEPTION 'Idempotency key reused with a different contact request';
    END IF;
    IF v_existing.lead_id IS NULL OR v_existing.consent_event_id IS NULL THEN
      RAISE EXCEPTION 'Contact capture request is incomplete';
    END IF;
    RETURN QUERY SELECT v_existing.lead_id, v_existing.is_new_lead, TRUE;
    RETURN;
  END IF;

  PERFORM 1 FROM public.conversations c
  WHERE c.id = p_conversation_id AND c.session_id = p_session_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Conversation does not belong to the supplied session';
  END IF;

  SELECT c.lead_id INTO v_lead_id
  FROM public.conversations c
  WHERE c.id = p_conversation_id;

  IF v_lead_id IS NULL THEN
    INSERT INTO public.leads (full_name, email, phone, preferred_contact_channel)
    VALUES (NULLIF(btrim(p_full_name), ''), NULLIF(btrim(p_email), ''), btrim(p_phone), p_contact_channel)
    RETURNING id INTO v_lead_id;
    v_is_new := TRUE;
    UPDATE public.conversations SET lead_id = v_lead_id WHERE id = p_conversation_id;
  ELSE
    UPDATE public.leads
    SET full_name = NULLIF(btrim(p_full_name), ''),
        email = NULLIF(btrim(p_email), ''),
        phone = btrim(p_phone),
        preferred_contact_channel = p_contact_channel,
        updated_at = clock_timestamp()
    WHERE id = v_lead_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Conversation lead record is inconsistent';
    END IF;
    v_is_new := FALSE;
  END IF;

  INSERT INTO public.lead_contact_consent_events (
    lead_id, conversation_id, action, purpose, contact_channel,
    notice_version, occurred_at, captured_by
  )
  VALUES (
    v_lead_id, p_conversation_id, 'granted', 'property_enquiry_follow_up',
    p_contact_channel, p_notice_version, clock_timestamp(), 'visitor'
  )
  RETURNING id INTO v_existing.consent_event_id;

  UPDATE public.lead_contact_mutation_requests
  SET lead_id = v_lead_id, consent_event_id = v_existing.consent_event_id,
      is_new_lead = v_is_new
  WHERE idempotency_key = p_idempotency_key;

  RETURN QUERY SELECT v_lead_id, v_is_new, FALSE;
END
$$;

CREATE FUNCTION public.withdraw_lead_contact_consent(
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
  SET consent_event_id = v_event_id
  WHERE idempotency_key = p_idempotency_key;

  RETURN QUERY SELECT p_lead_id, FALSE;
END
$$;

REVOKE ALL ON FUNCTION public.reject_consent_notice_mutation()
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.capture_lead_with_contact_consent(UUID, TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.withdraw_lead_contact_consent(UUID, UUID, UUID, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.capture_lead_with_contact_consent(UUID, TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.withdraw_lead_contact_consent(UUID, UUID, UUID, TEXT, TEXT)
  TO service_role;

DO $$
DECLARE
  v_migration_role NAME := current_user;
  v_migration_is_superuser BOOLEAN;
BEGIN
  IF v_migration_role = 'lead_contact_executor' THEN
    RAISE EXCEPTION 'Migration role cannot be lead_contact_executor';
  END IF;

  SELECT rolsuper INTO v_migration_is_superuser
  FROM pg_catalog.pg_roles WHERE rolname = v_migration_role;
  IF NOT v_migration_is_superuser THEN
    -- Keep this migration's SET-capable grant distinct from the immutable
    -- bootstrap-superuser CREATEROLE membership created with the role.
    EXECUTE format(
      'GRANT lead_contact_executor TO %1$I WITH ADMIN FALSE, INHERIT FALSE, SET TRUE GRANTED BY %1$I',
      v_migration_role
    );
  END IF;
  EXECUTE 'ALTER FUNCTION public.capture_lead_with_contact_consent(UUID, TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT) OWNER TO lead_contact_executor';
  EXECUTE 'ALTER FUNCTION public.withdraw_lead_contact_consent(UUID, UUID, UUID, TEXT, TEXT) OWNER TO lead_contact_executor';
  IF NOT v_migration_is_superuser THEN
    EXECUTE format(
      'REVOKE lead_contact_executor FROM %1$I GRANTED BY %1$I',
      v_migration_role
    );
  END IF;
END
$$;
REVOKE CREATE ON SCHEMA public FROM lead_contact_executor;

DO $$
BEGIN
  IF has_table_privilege('service_role', 'public.leads', 'INSERT')
     OR has_table_privilege('service_role', 'public.leads', 'UPDATE')
     OR has_table_privilege('service_role', 'public.leads', 'DELETE')
     OR has_table_privilege('service_role', 'public.leads', 'TRUNCATE')
     OR has_any_column_privilege('service_role', 'public.leads', 'INSERT')
     OR has_any_column_privilege('service_role', 'public.leads', 'UPDATE')
     OR has_column_privilege('service_role', 'public.conversations', 'lead_id', 'UPDATE')
     OR has_table_privilege('service_role', 'public.conversations', 'DELETE')
     OR has_table_privilege('service_role', 'public.conversations', 'TRUNCATE')
     OR has_table_privilege('service_role', 'public.lead_contact_consent_events', 'INSERT')
     OR has_table_privilege('service_role', 'public.lead_contact_consent_events', 'UPDATE')
     OR has_table_privilege('service_role', 'public.lead_contact_consent_events', 'DELETE')
     OR has_table_privilege('service_role', 'public.lead_contact_consent_events', 'TRUNCATE')
     OR has_table_privilege('service_role', 'public.lead_contact_mutation_requests', 'INSERT')
     OR has_table_privilege('service_role', 'public.lead_contact_mutation_requests', 'UPDATE')
     OR has_table_privilege('service_role', 'public.lead_contact_mutation_requests', 'DELETE')
     OR has_table_privilege('service_role', 'public.lead_contact_mutation_requests', 'TRUNCATE')
     OR has_table_privilege('service_role', 'public.lead_contact_consent_notices', 'INSERT')
     OR has_table_privilege('service_role', 'public.lead_contact_consent_notices', 'UPDATE')
     OR has_table_privilege('service_role', 'public.lead_contact_consent_notices', 'DELETE')
     OR has_table_privilege('service_role', 'public.lead_contact_consent_notices', 'TRUNCATE')
     OR has_any_column_privilege('service_role', 'public.lead_contact_consent_events', 'INSERT')
     OR has_any_column_privilege('service_role', 'public.lead_contact_consent_events', 'UPDATE')
     OR has_any_column_privilege('service_role', 'public.lead_contact_mutation_requests', 'INSERT')
     OR has_any_column_privilege('service_role', 'public.lead_contact_mutation_requests', 'UPDATE')
     OR has_any_column_privilege('service_role', 'public.lead_contact_consent_notices', 'INSERT')
     OR has_any_column_privilege('service_role', 'public.lead_contact_consent_notices', 'UPDATE') THEN
    RAISE EXCEPTION 'service_role retains a direct contact or consent write path';
  END IF;
  IF NOT has_function_privilege(
    'service_role',
    'public.capture_lead_with_contact_consent(uuid,text,uuid,text,text,text,text,text)',
    'EXECUTE'
  ) OR NOT has_function_privilege(
    'service_role',
    'public.withdraw_lead_contact_consent(uuid,uuid,uuid,text,text)',
    'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'service_role cannot execute the contact consent procedures';
  END IF;
  IF has_function_privilege(
    'anon',
    'public.capture_lead_with_contact_consent(uuid,text,uuid,text,text,text,text,text)',
    'EXECUTE'
  ) OR has_function_privilege(
    'authenticated',
    'public.capture_lead_with_contact_consent(uuid,text,uuid,text,text,text,text,text)',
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
    RAISE EXCEPTION 'A public client role can execute a contact consent procedure';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
    WHERE p.oid IN (
      'public.capture_lead_with_contact_consent(uuid,text,uuid,text,text,text,text,text)'::regprocedure,
      'public.withdraw_lead_contact_consent(uuid,uuid,uuid,text,text)'::regprocedure
    )
      AND (
        NOT p.prosecdef
        OR r.rolname <> 'lead_contact_executor'
        OR p.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, public']::TEXT[]
      )
  ) THEN
    RAISE EXCEPTION 'Contact consent procedures do not have the required owner and fixed search_path';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM unnest(ARRAY['anon', 'authenticated']) AS r(role_name)
    CROSS JOIN unnest(ARRAY[
      'public.leads',
      'public.lead_contact_consent_events',
      'public.lead_contact_mutation_requests',
      'public.lead_contact_consent_notices'
    ]) AS t(table_name)
    WHERE has_table_privilege(r.role_name, t.table_name, 'INSERT')
       OR has_table_privilege(r.role_name, t.table_name, 'UPDATE')
       OR has_table_privilege(r.role_name, t.table_name, 'DELETE')
       OR has_table_privilege(r.role_name, t.table_name, 'TRUNCATE')
       OR has_any_column_privilege(r.role_name, t.table_name, 'INSERT')
       OR has_any_column_privilege(r.role_name, t.table_name, 'UPDATE')
  ) THEN
    RAISE EXCEPTION 'anon or authenticated retains direct contact/consent write privileges';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM unnest(ARRAY['anon', 'authenticated']) AS r(role_name)
    WHERE has_table_privilege(r.role_name, 'public.conversations', 'INSERT')
       OR has_table_privilege(r.role_name, 'public.conversations', 'UPDATE')
       OR has_table_privilege(r.role_name, 'public.conversations', 'DELETE')
       OR has_table_privilege(r.role_name, 'public.conversations', 'TRUNCATE')
       OR has_any_column_privilege(r.role_name, 'public.conversations', 'INSERT')
       OR has_any_column_privilege(r.role_name, 'public.conversations', 'UPDATE')
  )
     OR has_column_privilege('service_role', 'public.conversations', 'lead_id', 'UPDATE')
     OR has_table_privilege('service_role', 'public.conversations', 'DELETE')
     OR has_table_privilege('service_role', 'public.conversations', 'TRUNCATE') THEN
    RAISE EXCEPTION 'Unsafe direct conversation write privileges remain';
  END IF;
END
$$;
