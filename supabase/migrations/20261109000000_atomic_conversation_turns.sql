-- Durable conversation turn reservation, completion, and recovery operations.
-- Apply after 20261108000000_appointment_lifecycle.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
BEGIN
  IF to_regclass('public.conversation_turns') IS NULL
     OR to_regclass('public.messages') IS NULL
     OR to_regclass('public.conversations') IS NULL THEN
    RAISE EXCEPTION 'Agency persistence hardening must be applied first';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'messages'
      AND column_name = 'turn_ordinal'
  ) THEN
    RAISE EXCEPTION 'Message turn ordering columns are missing';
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
  WHERE rolname = 'conversation_turn_executor';

  IF FOUND THEN
    IF v_role.rolsuper OR v_role.rolcanlogin OR v_role.rolinherit
       OR v_role.rolcreatedb OR v_role.rolcreaterole
       OR v_role.rolreplication OR v_role.rolbypassrls THEN
      RAISE EXCEPTION 'Refusing to use conversation_turn_executor with unsafe role attributes';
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
        RAISE EXCEPTION 'Refusing to use conversation_turn_executor with unexpected role memberships';
      END IF;
    END IF;
    IF EXISTS (
      SELECT 1
      FROM pg_catalog.pg_shdepend d
      WHERE d.refclassid = 'pg_catalog.pg_authid'::regclass
        AND d.refobjid = v_role.oid
        AND d.deptype = 'o'
    ) THEN
      RAISE EXCEPTION 'Refusing to use conversation_turn_executor because it owns existing database objects';
    END IF;
    IF EXISTS (
      SELECT 1
      FROM pg_catalog.pg_shdepend d
      WHERE d.refclassid = 'pg_catalog.pg_authid'::regclass
        AND d.refobjid = v_role.oid
        AND d.deptype = 'a'
    ) THEN
      RAISE EXCEPTION 'Refusing to use conversation_turn_executor because it has existing object privileges';
    END IF;
  ELSE
    CREATE ROLE conversation_turn_executor NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    v_role_created := TRUE;
  END IF;

  SELECT * INTO v_role
  FROM pg_catalog.pg_roles
  WHERE rolname = 'conversation_turn_executor';
  IF NOT FOUND
     OR v_role.rolsuper OR v_role.rolcanlogin OR v_role.rolinherit
     OR v_role.rolcreatedb OR v_role.rolcreaterole
     OR v_role.rolreplication OR v_role.rolbypassrls THEN
    RAISE EXCEPTION 'conversation_turn_executor was not created with restricted role attributes';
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
    RAISE EXCEPTION 'conversation_turn_executor has unexpected role memberships';
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO conversation_turn_executor;
GRANT CREATE ON SCHEMA public TO conversation_turn_executor;

ALTER TABLE public.conversation_turns ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.messages ENABLE ROW LEVEL SECURITY;

CREATE POLICY conversation_executor_manages_turns
  ON public.conversation_turns FOR ALL TO conversation_turn_executor
  USING (TRUE) WITH CHECK (TRUE);
CREATE POLICY conversation_executor_reads_conversations
  ON public.conversations FOR SELECT TO conversation_turn_executor USING (TRUE);
CREATE POLICY conversation_executor_reads_messages
  ON public.messages FOR SELECT TO conversation_turn_executor USING (TRUE);
CREATE POLICY conversation_executor_inserts_messages
  ON public.messages FOR INSERT TO conversation_turn_executor WITH CHECK (TRUE);

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.conversation_turns TO conversation_turn_executor;
GRANT SELECT, INSERT ON TABLE public.messages TO conversation_turn_executor;
GRANT SELECT ON TABLE public.conversations TO conversation_turn_executor;
GRANT EXECUTE ON FUNCTION public.update_timestamp_column() TO conversation_turn_executor;
REVOKE ALL PRIVILEGES ON TABLE public.conversation_turns, public.messages
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.conversation_turns, public.messages TO service_role;
REVOKE DELETE, TRUNCATE ON TABLE public.conversations FROM service_role;

CREATE FUNCTION public.reserve_conversation_turn(
  p_conversation_id UUID,
  p_idempotency_key UUID,
  p_request_fingerprint TEXT
)
RETURNS public.conversation_turns
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_turn public.conversation_turns%ROWTYPE;
  v_inserted INTEGER;
BEGIN
  IF p_idempotency_key IS NULL
     OR p_idempotency_key::TEXT !~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR p_request_fingerprint IS NULL
     OR p_request_fingerprint !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Conversation turn identity is invalid';
  END IF;

  PERFORM 1 FROM public.conversations
  WHERE id = p_conversation_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Conversation does not exist'; END IF;

  INSERT INTO public.conversation_turns (
    conversation_id, idempotency_key, request_fingerprint, status
  )
  VALUES (p_conversation_id, p_idempotency_key, p_request_fingerprint, 'in_flight')
  ON CONFLICT (conversation_id, idempotency_key) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;

  SELECT * INTO v_turn FROM public.conversation_turns
  WHERE conversation_id = p_conversation_id
    AND idempotency_key = p_idempotency_key
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Conversation turn reservation could not be read'; END IF;
  IF v_turn.request_fingerprint <> p_request_fingerprint THEN
    RAISE EXCEPTION 'Idempotency key reused with a different conversation request';
  END IF;
  RETURN v_turn;
END
$$;

CREATE FUNCTION public.complete_conversation_turn(
  p_conversation_id UUID,
  p_idempotency_key UUID,
  p_request_fingerprint TEXT,
  p_messages JSONB,
  p_response JSONB
)
RETURNS public.conversation_turns
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_turn public.conversation_turns%ROWTYPE;
  v_first_role TEXT;
  v_last_role TEXT;
  v_first_content TEXT;
  v_last_content TEXT;
BEGIN
  IF p_request_fingerprint IS NULL OR p_request_fingerprint !~ '^[0-9a-f]{64}$'
     OR p_messages IS NULL OR jsonb_typeof(p_messages) IS DISTINCT FROM 'array'
     OR p_response IS NULL OR jsonb_typeof(p_response) IS DISTINCT FROM 'object'
     OR jsonb_typeof(p_response->'message') IS DISTINCT FROM 'string'
     OR btrim(p_response->>'message') = '' THEN
    RAISE EXCEPTION 'Completed conversation turn payload is invalid';
  END IF;
  IF jsonb_array_length(p_messages) < 2 THEN
    RAISE EXCEPTION 'A completed conversation turn needs user and assistant messages';
  END IF;

  SELECT m->>'role', m->>'content'
  INTO v_first_role, v_first_content
  FROM jsonb_array_elements(p_messages) WITH ORDINALITY AS turn_message(m, ordinality)
  ORDER BY ordinality LIMIT 1;
  SELECT m->>'role', m->>'content'
  INTO v_last_role, v_last_content
  FROM jsonb_array_elements(p_messages) WITH ORDINALITY AS turn_message(m, ordinality)
  ORDER BY ordinality DESC LIMIT 1;

  IF v_first_role IS DISTINCT FROM 'user' OR btrim(COALESCE(v_first_content, '')) = ''
     OR v_last_role IS DISTINCT FROM 'assistant'
     OR v_last_content IS DISTINCT FROM p_response->>'message'
     OR EXISTS (
       SELECT 1 FROM jsonb_array_elements(p_messages) AS turn_message(m)
       WHERE jsonb_typeof(m) IS DISTINCT FROM 'object'
          OR m->>'role' IS NULL
          OR m->>'role' NOT IN ('user', 'assistant', 'tool', 'system')
          OR (m ? 'content' AND jsonb_typeof(m->'content') NOT IN ('string', 'null'))
     ) THEN
    RAISE EXCEPTION 'Turn messages are incomplete, unordered, or inconsistent with the final response';
  END IF;

  SELECT * INTO v_turn FROM public.conversation_turns
  WHERE conversation_id = p_conversation_id
    AND idempotency_key = p_idempotency_key
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Conversation turn was not reserved'; END IF;
  IF v_turn.request_fingerprint <> p_request_fingerprint THEN
    RAISE EXCEPTION 'Idempotency key reused with a different conversation request';
  END IF;
  IF v_turn.status = 'completed' THEN RETURN v_turn; END IF;
  IF v_turn.status <> 'in_flight' THEN
    RAISE EXCEPTION 'Conversation turn is not eligible for completion';
  END IF;

  INSERT INTO public.messages (
    conversation_id, role, content, tool_calls, tool_call_id, metadata, turn_id, turn_ordinal
  )
  SELECT
    p_conversation_id,
    m->>'role',
    COALESCE(m->>'content', ''),
    COALESCE(m->'tool_calls', m->'toolCalls'),
    COALESCE(m->>'tool_call_id', m->>'toolCallId'),
    COALESCE(m->'metadata', '{}'::JSONB),
    v_turn.id,
    ordinality::INTEGER - 1
  FROM jsonb_array_elements(p_messages) WITH ORDINALITY AS turn_message(m, ordinality)
  ORDER BY ordinality;

  UPDATE public.conversation_turns
  SET status = 'completed', response = p_response,
      recovery_reason = NULL, completed_at = clock_timestamp()
  WHERE id = v_turn.id
  RETURNING * INTO v_turn;
  RETURN v_turn;
END
$$;

CREATE FUNCTION public.mark_conversation_turn_recovery_required(
  p_conversation_id UUID,
  p_idempotency_key UUID,
  p_request_fingerprint TEXT,
  p_recovery_reason TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_turn public.conversation_turns%ROWTYPE;
BEGIN
  IF p_recovery_reason IS NULL OR length(btrim(p_recovery_reason)) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'A bounded recovery reason is required';
  END IF;
  SELECT * INTO v_turn FROM public.conversation_turns
  WHERE conversation_id = p_conversation_id AND idempotency_key = p_idempotency_key
  FOR UPDATE;
  IF NOT FOUND OR v_turn.request_fingerprint <> p_request_fingerprint THEN
    RAISE EXCEPTION 'Conversation turn recovery identity does not match';
  END IF;
  IF v_turn.status = 'completed' THEN RETURN FALSE; END IF;
  IF v_turn.status = 'recovery_required' THEN RETURN TRUE; END IF;
  UPDATE public.conversation_turns
  SET status = 'recovery_required', recovery_reason = btrim(p_recovery_reason)
  WHERE id = v_turn.id;
  RETURN TRUE;
END
$$;

CREATE FUNCTION public.release_conversation_turn(
  p_conversation_id UUID,
  p_idempotency_key UUID,
  p_request_fingerprint TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_deleted INTEGER;
BEGIN
  DELETE FROM public.conversation_turns
  WHERE conversation_id = p_conversation_id
    AND idempotency_key = p_idempotency_key
    AND request_fingerprint = p_request_fingerprint
    AND status = 'in_flight';
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted = 1;
END
$$;

REVOKE ALL ON FUNCTION public.reserve_conversation_turn(UUID, UUID, TEXT)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.complete_conversation_turn(UUID, UUID, TEXT, JSONB, JSONB)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.mark_conversation_turn_recovery_required(UUID, UUID, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.release_conversation_turn(UUID, UUID, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_conversation_turn(UUID, UUID, TEXT)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.complete_conversation_turn(UUID, UUID, TEXT, JSONB, JSONB)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.mark_conversation_turn_recovery_required(UUID, UUID, TEXT, TEXT)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.release_conversation_turn(UUID, UUID, TEXT)
  TO service_role;

DO $$
DECLARE
  v_migration_role NAME := current_user;
  v_migration_is_superuser BOOLEAN;
BEGIN
  IF v_migration_role = 'conversation_turn_executor' THEN
    RAISE EXCEPTION 'Migration role cannot be conversation_turn_executor';
  END IF;

  SELECT rolsuper INTO v_migration_is_superuser
  FROM pg_catalog.pg_roles WHERE rolname = v_migration_role;
  IF NOT v_migration_is_superuser THEN
    -- Keep this migration's SET-capable grant distinct from the immutable
    -- bootstrap-superuser CREATEROLE membership created with the role.
    EXECUTE format(
      'GRANT conversation_turn_executor TO %1$I WITH ADMIN FALSE, INHERIT FALSE, SET TRUE GRANTED BY %1$I',
      v_migration_role
    );
  END IF;
  EXECUTE 'ALTER FUNCTION public.reserve_conversation_turn(UUID, UUID, TEXT) OWNER TO conversation_turn_executor';
  EXECUTE 'ALTER FUNCTION public.complete_conversation_turn(UUID, UUID, TEXT, JSONB, JSONB) OWNER TO conversation_turn_executor';
  EXECUTE 'ALTER FUNCTION public.mark_conversation_turn_recovery_required(UUID, UUID, TEXT, TEXT) OWNER TO conversation_turn_executor';
  EXECUTE 'ALTER FUNCTION public.release_conversation_turn(UUID, UUID, TEXT) OWNER TO conversation_turn_executor';
  IF NOT v_migration_is_superuser THEN
    EXECUTE format(
      'REVOKE conversation_turn_executor FROM %1$I GRANTED BY %1$I',
      v_migration_role
    );
  END IF;
END
$$;
REVOKE CREATE ON SCHEMA public FROM conversation_turn_executor;

DO $$
BEGIN
  IF has_table_privilege('service_role', 'public.conversation_turns', 'INSERT')
     OR has_table_privilege('service_role', 'public.conversation_turns', 'UPDATE')
     OR has_table_privilege('service_role', 'public.conversation_turns', 'DELETE')
     OR has_table_privilege('service_role', 'public.conversation_turns', 'TRUNCATE')
     OR has_any_column_privilege('service_role', 'public.conversation_turns', 'INSERT')
     OR has_any_column_privilege('service_role', 'public.conversation_turns', 'UPDATE')
     OR has_table_privilege('service_role', 'public.messages', 'INSERT')
     OR has_table_privilege('service_role', 'public.messages', 'UPDATE')
     OR has_table_privilege('service_role', 'public.messages', 'DELETE')
     OR has_table_privilege('service_role', 'public.messages', 'TRUNCATE')
     OR has_table_privilege('service_role', 'public.conversations', 'DELETE')
     OR has_table_privilege('service_role', 'public.conversations', 'TRUNCATE')
     OR has_any_column_privilege('service_role', 'public.messages', 'INSERT')
     OR has_any_column_privilege('service_role', 'public.messages', 'UPDATE') THEN
    RAISE EXCEPTION 'service_role retains direct conversation turn/message write privileges';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
    WHERE p.oid IN (
      'public.reserve_conversation_turn(uuid,uuid,text)'::regprocedure,
      'public.complete_conversation_turn(uuid,uuid,text,jsonb,jsonb)'::regprocedure,
      'public.mark_conversation_turn_recovery_required(uuid,uuid,text,text)'::regprocedure,
      'public.release_conversation_turn(uuid,uuid,text)'::regprocedure
    )
      AND (
        NOT p.prosecdef
        OR r.rolname <> 'conversation_turn_executor'
        OR p.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, public']::TEXT[]
      )
  ) THEN
    RAISE EXCEPTION 'Conversation turn procedures do not have the required owner and fixed search_path';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc p
    WHERE p.oid IN (
      'public.reserve_conversation_turn(uuid,uuid,text)'::regprocedure,
      'public.complete_conversation_turn(uuid,uuid,text,jsonb,jsonb)'::regprocedure,
      'public.mark_conversation_turn_recovery_required(uuid,uuid,text,text)'::regprocedure,
      'public.release_conversation_turn(uuid,uuid,text)'::regprocedure
    )
      AND (
        has_function_privilege('anon', p.oid, 'EXECUTE')
        OR has_function_privilege('authenticated', p.oid, 'EXECUTE')
      )
  ) THEN
    RAISE EXCEPTION 'A public client role can execute a conversation turn procedure';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM unnest(ARRAY['anon', 'authenticated']) AS r(role_name)
    CROSS JOIN unnest(ARRAY[
      'public.conversation_turns',
      'public.messages'
    ]) AS t(table_name)
    WHERE has_table_privilege(r.role_name, t.table_name, 'INSERT')
       OR has_table_privilege(r.role_name, t.table_name, 'UPDATE')
       OR has_table_privilege(r.role_name, t.table_name, 'DELETE')
       OR has_table_privilege(r.role_name, t.table_name, 'TRUNCATE')
       OR has_any_column_privilege(r.role_name, t.table_name, 'INSERT')
       OR has_any_column_privilege(r.role_name, t.table_name, 'UPDATE')
  ) THEN
    RAISE EXCEPTION 'anon or authenticated retains direct conversation/message write privileges';
  END IF;
  IF NOT has_function_privilege(
    'service_role',
    'public.reserve_conversation_turn(uuid,uuid,text)',
    'EXECUTE'
  ) OR NOT has_function_privilege(
    'service_role',
    'public.complete_conversation_turn(uuid,uuid,text,jsonb,jsonb)',
    'EXECUTE'
  ) OR NOT has_function_privilege(
    'service_role',
    'public.mark_conversation_turn_recovery_required(uuid,uuid,text,text)',
    'EXECUTE'
  ) OR NOT has_function_privilege(
    'service_role',
    'public.release_conversation_turn(uuid,uuid,text)',
    'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'service_role cannot execute all conversation turn procedures';
  END IF;
END
$$;
