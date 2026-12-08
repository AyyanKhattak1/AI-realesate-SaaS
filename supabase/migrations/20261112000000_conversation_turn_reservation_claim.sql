-- Expose whether this invocation won a durable conversation-turn reservation.
-- Apply after 20261111000000_withdrawal_mutation_result_integrity.sql.
-- Supabase CLI owns transaction boundaries; apply once in migration order.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
DECLARE
  v_executor pg_catalog.pg_roles%ROWTYPE;
  v_membership_count INTEGER;
BEGIN
  IF to_regclass('public.conversation_turns') IS NULL
     OR to_regclass('public.conversations') IS NULL THEN
    RAISE EXCEPTION 'Conversation persistence schema is missing';
  END IF;
  IF to_regprocedure('public.reserve_conversation_turn(uuid,uuid,text)') IS NULL THEN
    RAISE EXCEPTION 'Original conversation reservation procedure is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'conversation_turn_executor'
  ) THEN
    RAISE EXCEPTION 'Required role conversation_turn_executor is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'service_role'
  ) THEN
    RAISE EXCEPTION 'Required role service_role is missing';
  END IF;

  SELECT * INTO v_executor
  FROM pg_catalog.pg_roles
  WHERE rolname = 'conversation_turn_executor';
  IF v_executor.rolsuper OR v_executor.rolcanlogin OR v_executor.rolinherit
     OR v_executor.rolcreatedb OR v_executor.rolcreaterole
     OR v_executor.rolreplication OR v_executor.rolbypassrls THEN
    RAISE EXCEPTION 'conversation_turn_executor has unsafe role attributes';
  END IF;

  SELECT count(*) INTO v_membership_count
  FROM pg_catalog.pg_auth_members
  WHERE roleid = v_executor.oid OR member = v_executor.oid;
  IF v_membership_count > 1 OR (v_membership_count = 1 AND NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles member_role ON member_role.oid = m.member
    JOIN pg_catalog.pg_roles granted_role ON granted_role.oid = m.roleid
    JOIN pg_catalog.pg_roles bootstrap_role ON bootstrap_role.oid = m.grantor
    WHERE m.roleid = v_executor.oid
      AND m.member <> v_executor.oid
      AND member_role.rolcreaterole
      AND NOT member_role.rolsuper
      AND member_role.rolname = current_user
      AND granted_role.rolname = 'conversation_turn_executor'
      AND m.grantor = 10::OID
      AND bootstrap_role.rolsuper
      AND m.admin_option
      AND NOT m.inherit_option
      AND NOT m.set_option
  )) THEN
    RAISE EXCEPTION 'conversation_turn_executor has unexpected role memberships';
  END IF;
END
$$;

CREATE FUNCTION public.reserve_conversation_turn_v2(
  p_conversation_id UUID,
  p_idempotency_key UUID,
  p_request_fingerprint TEXT
)
RETURNS JSONB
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
  RETURN jsonb_build_object(
    'reservation_claimed', v_inserted = 1,
    'turn', to_jsonb(v_turn)
  );
END
$$;

-- Make the intended caller ACL explicit before transferring function ownership.
REVOKE ALL ON FUNCTION public.reserve_conversation_turn_v2(UUID, UUID, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_conversation_turn_v2(UUID, UUID, TEXT)
  TO service_role;

GRANT CREATE ON SCHEMA public TO conversation_turn_executor;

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
  IF NOT FOUND THEN RAISE EXCEPTION 'Migration role does not exist'; END IF;

  IF NOT v_migration_is_superuser THEN
    EXECUTE format(
      'GRANT conversation_turn_executor TO %1$I WITH ADMIN FALSE, INHERIT FALSE, SET TRUE GRANTED BY %1$I',
      v_migration_role
    );
  END IF;
  EXECUTE 'ALTER FUNCTION public.reserve_conversation_turn_v2(UUID, UUID, TEXT) OWNER TO conversation_turn_executor';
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
DECLARE
  v_executor_oid OID;
  v_membership_count INTEGER;
BEGIN
  SELECT oid INTO v_executor_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = 'conversation_turn_executor';
  SELECT count(*) INTO v_membership_count
  FROM pg_catalog.pg_auth_members
  WHERE roleid = v_executor_oid OR member = v_executor_oid;
  IF v_membership_count > 1 OR (v_membership_count = 1 AND NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles member_role ON member_role.oid = m.member
    JOIN pg_catalog.pg_roles bootstrap_role ON bootstrap_role.oid = m.grantor
    WHERE m.roleid = v_executor_oid
      AND m.member <> v_executor_oid
      AND member_role.rolcreaterole
      AND NOT member_role.rolsuper
      AND member_role.rolname = current_user
      AND m.grantor = 10::OID
      AND bootstrap_role.rolsuper
      AND m.admin_option
      AND NOT m.inherit_option
      AND NOT m.set_option
  )) THEN
    RAISE EXCEPTION 'V2 ownership transfer left unexpected executor-role memberships';
  END IF;

  IF has_schema_privilege('conversation_turn_executor', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'conversation_turn_executor retained CREATE on schema public';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
    WHERE p.oid = 'public.reserve_conversation_turn_v2(uuid,uuid,text)'::regprocedure
      AND p.prosecdef
      AND r.rolname = 'conversation_turn_executor'
      AND p.proconfig IS NOT DISTINCT FROM ARRAY['search_path=pg_catalog, public']::TEXT[]
  ) THEN
    RAISE EXCEPTION 'V2 reservation procedure lost its executor ownership or security configuration';
  END IF;

  IF NOT has_function_privilege(
    'service_role', 'public.reserve_conversation_turn_v2(uuid,uuid,text)', 'EXECUTE'
  ) OR has_function_privilege(
    'anon', 'public.reserve_conversation_turn_v2(uuid,uuid,text)', 'EXECUTE'
  ) OR has_function_privilege(
    'authenticated', 'public.reserve_conversation_turn_v2(uuid,uuid,text)', 'EXECUTE'
  ) OR EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc p
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))
    ) AS acl
    CROSS JOIN pg_catalog.pg_roles service_role
    WHERE p.oid = 'public.reserve_conversation_turn_v2(uuid,uuid,text)'::regprocedure
      AND service_role.rolname = 'service_role'
      AND acl.privilege_type = 'EXECUTE'
      AND acl.grantee NOT IN (p.proowner, service_role.oid)
  ) OR EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc p
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))
    ) AS acl
    CROSS JOIN pg_catalog.pg_roles service_role
    WHERE p.oid = 'public.reserve_conversation_turn_v2(uuid,uuid,text)'::regprocedure
      AND service_role.rolname = 'service_role'
      AND acl.grantee = service_role.oid
      AND acl.privilege_type = 'EXECUTE'
      AND acl.is_grantable
  ) THEN
    RAISE EXCEPTION 'V2 reservation procedure execution privileges changed unexpectedly';
  END IF;
END
$$;
