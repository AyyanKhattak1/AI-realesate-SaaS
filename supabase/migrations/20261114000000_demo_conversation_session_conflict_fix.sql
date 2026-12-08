-- Resolve the PL/pgSQL output-variable ambiguity in conversation creation.
-- Apply after 20261113000000_demo_session_initialization.sql.
-- Supabase CLI owns transaction boundaries; do not embed BEGIN/COMMIT here.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
DECLARE
  v_executor pg_catalog.pg_roles%ROWTYPE;
  v_migration pg_catalog.pg_roles%ROWTYPE;
  v_membership_count INTEGER;
BEGIN
  IF to_regclass('public.conversations') IS NULL
     OR to_regclass('public.session_initialization_requests') IS NULL THEN
    RAISE EXCEPTION 'Required demo session initialization tables are missing';
  END IF;

  IF to_regprocedure('public.create_demo_conversation_for_session(uuid)') IS NULL THEN
    RAISE EXCEPTION 'Required conversation creation function is missing';
  END IF;

  SELECT * INTO v_executor
  FROM pg_catalog.pg_roles
  WHERE rolname = 'conversation_turn_executor';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Required role conversation_turn_executor is missing';
  END IF;

  IF v_executor.rolsuper OR v_executor.rolcanlogin OR v_executor.rolinherit
     OR v_executor.rolcreatedb OR v_executor.rolcreaterole
     OR v_executor.rolreplication OR v_executor.rolbypassrls THEN
    RAISE EXCEPTION 'conversation_turn_executor has unsafe role attributes';
  END IF;

  IF NOT has_schema_privilege('conversation_turn_executor', 'public', 'USAGE')
     OR has_schema_privilege('conversation_turn_executor', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'conversation_turn_executor has unexpected public schema privileges';
  END IF;

  SELECT * INTO v_migration
  FROM pg_catalog.pg_roles
  WHERE rolname = current_user;

  IF NOT FOUND OR (NOT v_migration.rolsuper AND NOT v_migration.rolcreaterole) THEN
    RAISE EXCEPTION 'Migration role must be a superuser or have CREATEROLE';
  END IF;

  IF current_user = 'conversation_turn_executor' THEN
    RAISE EXCEPTION 'Migration role cannot be conversation_turn_executor';
  END IF;

  SELECT count(*) INTO v_membership_count
  FROM pg_catalog.pg_auth_members
  WHERE roleid = v_executor.oid OR member = v_executor.oid;

  IF v_migration.rolsuper THEN
    IF v_membership_count <> 0 THEN
      RAISE EXCEPTION 'Unexpected conversation_turn_executor memberships for a superuser migration';
    END IF;
  ELSIF v_membership_count <> 1 OR NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles member_role ON member_role.oid = m.member
    JOIN pg_catalog.pg_roles granted_role ON granted_role.oid = m.roleid
    JOIN pg_catalog.pg_roles bootstrap_role ON bootstrap_role.oid = m.grantor
    WHERE m.member = v_migration.oid
      AND m.roleid = v_executor.oid
      AND m.grantor = 10::OID
      AND member_role.rolname = current_user
      AND member_role.rolcreaterole
      AND NOT member_role.rolsuper
      AND granted_role.rolname = 'conversation_turn_executor'
      AND bootstrap_role.rolsuper
      AND m.admin_option
      AND NOT m.inherit_option
      AND NOT m.set_option
  ) THEN
    RAISE EXCEPTION 'conversation_turn_executor has unexpected role memberships';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_attribute a
      ON a.attrelid = c.conrelid
     AND a.attname = 'session_id'
     AND a.atttypid = 'text'::regtype
     AND a.attnotnull
     AND a.attnum > 0
     AND NOT a.attisdropped
    WHERE c.conrelid = 'public.conversations'::regclass
      AND c.conname = 'conversations_session_id_key'
      AND c.contype = 'u'
      AND array_length(c.conkey, 1) = 1
      AND c.conkey[1] = a.attnum
  ) THEN
    RAISE EXCEPTION 'Expected conversations_session_id_key unique constraint on conversations.session_id is missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_roles owner_role ON owner_role.oid = p.proowner
    WHERE p.oid = 'public.create_demo_conversation_for_session(uuid)'::regprocedure
      AND p.prosecdef
      AND owner_role.rolname = 'conversation_turn_executor'
      AND p.proconfig IS NOT DISTINCT FROM ARRAY['search_path=pg_catalog, public']::TEXT[]
  ) THEN
    RAISE EXCEPTION 'Conversation creation function has unexpected ownership or security configuration';
  END IF;
END
$$;

GRANT CREATE ON SCHEMA public TO conversation_turn_executor;

DO $$
DECLARE
  v_migration_role NAME := current_user;
  v_migration_is_superuser BOOLEAN;
BEGIN
  SELECT rolsuper INTO v_migration_is_superuser
  FROM pg_catalog.pg_roles
  WHERE rolname = v_migration_role;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Migration role does not exist';
  END IF;

  IF NOT v_migration_is_superuser THEN
    EXECUTE format(
      'GRANT conversation_turn_executor TO %1$I WITH ADMIN FALSE, INHERIT FALSE, SET TRUE GRANTED BY %1$I',
      v_migration_role
    );
  END IF;
END
$$;

SET LOCAL ROLE conversation_turn_executor;

CREATE OR REPLACE FUNCTION public.create_demo_conversation_for_session(
  p_session_id UUID
)
RETURNS TABLE (
  conversation_id UUID,
  session_id UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_conversation_id UUID;
BEGIN
  IF p_session_id IS NULL
     OR p_session_id::TEXT !~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'Conversation session identity is invalid';
  END IF;

  PERFORM 1
  FROM public.session_initialization_requests AS r
  WHERE r.session_id = p_session_id
    AND r.status = 'active'
    AND r.expires_at > clock_timestamp()
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Active session initialization binding does not exist';
  END IF;

  INSERT INTO public.conversations AS inserted (session_id)
  VALUES (p_session_id::TEXT)
  ON CONFLICT ON CONSTRAINT conversations_session_id_key DO NOTHING
  RETURNING inserted.id INTO v_conversation_id;

  IF v_conversation_id IS NULL THEN
    SELECT c.id INTO v_conversation_id
    FROM public.conversations AS c
    WHERE c.session_id = p_session_id::TEXT;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Conversation session binding could not be read';
    END IF;
  END IF;

  RETURN QUERY SELECT v_conversation_id, p_session_id;
END
$$;

REVOKE ALL ON FUNCTION public.create_demo_conversation_for_session(UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_demo_conversation_for_session(UUID)
  TO service_role;

RESET ROLE;

REVOKE CREATE ON SCHEMA public FROM conversation_turn_executor;

DO $$
DECLARE
  v_executor OID;
  v_migration pg_catalog.pg_roles%ROWTYPE;
  v_membership_count INTEGER;
  v_proc OID := 'public.create_demo_conversation_for_session(uuid)'::regprocedure;
BEGIN
  SELECT oid INTO v_executor
  FROM pg_catalog.pg_roles
  WHERE rolname = 'conversation_turn_executor';

  SELECT * INTO v_migration
  FROM pg_catalog.pg_roles
  WHERE rolname = current_user;

  IF NOT v_migration.rolsuper THEN
    EXECUTE format(
      'REVOKE conversation_turn_executor FROM %1$I GRANTED BY %1$I',
      current_user
    );
  END IF;

  SELECT count(*) INTO v_membership_count
  FROM pg_catalog.pg_auth_members
  WHERE roleid = v_executor OR member = v_executor;

  IF v_migration.rolsuper THEN
    IF v_membership_count <> 0 THEN
      RAISE EXCEPTION 'Migration left an unexpected executor membership';
    END IF;
  ELSIF v_membership_count <> 1 OR NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles member_role ON member_role.oid = m.member
    JOIN pg_catalog.pg_roles granted_role ON granted_role.oid = m.roleid
    JOIN pg_catalog.pg_roles bootstrap_role ON bootstrap_role.oid = m.grantor
    WHERE m.member = v_migration.oid
      AND m.roleid = v_executor
      AND m.grantor = 10::OID
      AND member_role.rolname = current_user
      AND member_role.rolcreaterole
      AND NOT member_role.rolsuper
      AND granted_role.rolname = 'conversation_turn_executor'
      AND bootstrap_role.rolsuper
      AND m.admin_option
      AND NOT m.inherit_option
      AND NOT m.set_option
  ) THEN
    RAISE EXCEPTION 'Temporary executor membership was not cleaned up or bootstrap membership changed';
  END IF;

  IF has_schema_privilege('conversation_turn_executor', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'conversation_turn_executor retained CREATE on schema public';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_roles owner_role ON owner_role.oid = p.proowner
    WHERE p.oid = v_proc
      AND p.prosecdef
      AND owner_role.rolname = 'conversation_turn_executor'
      AND p.proconfig IS NOT DISTINCT FROM ARRAY['search_path=pg_catalog, public']::TEXT[]
  ) THEN
    RAISE EXCEPTION 'Conversation creation function lost its executor ownership or security configuration';
  END IF;

  IF NOT has_function_privilege('service_role', v_proc, 'EXECUTE')
     OR has_function_privilege('anon', v_proc, 'EXECUTE')
     OR has_function_privilege('authenticated', v_proc, 'EXECUTE') THEN
    RAISE EXCEPTION 'Conversation creation function execution privileges changed unexpectedly';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc p
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))
    ) acl
    WHERE p.oid = v_proc
      AND acl.privilege_type = 'EXECUTE'
      AND acl.grantee NOT IN (p.proowner, 'service_role'::regrole::OID)
  ) OR EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc p
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))
    ) acl
    WHERE p.oid = v_proc
      AND acl.grantee = 'service_role'::regrole::OID
      AND acl.privilege_type = 'EXECUTE'
      AND acl.is_grantable
  ) THEN
    RAISE EXCEPTION 'Conversation creation function has an unexpected EXECUTE ACL';
  END IF;
END
$$;
