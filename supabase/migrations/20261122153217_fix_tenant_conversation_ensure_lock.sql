-- Forward-only correction for tenant conversation creation.
-- INSERT ... ON CONFLICT serializes concurrent session IDs through the unique
-- conversations.session_id constraint; the follow-up SELECT needs no row lock.
-- Keeping the SELECT free of FOR UPDATE avoids granting UPDATE to the executor.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
BEGIN
  IF to_regclass('public.conversations') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'conversation_turn_executor')
     OR NOT has_table_privilege('conversation_turn_executor', 'public.conversations', 'INSERT')
     OR NOT has_table_privilege('conversation_turn_executor', 'public.conversations', 'SELECT') THEN
    RAISE EXCEPTION 'Tenant conversation executor prerequisites are missing';
  END IF;
END
$$;

-- Temporarily allow the migration role to assume the existing function owner.
DO $$
DECLARE
  v_migration_role NAME := current_user;
  v_migration_is_superuser BOOLEAN;
  v_membership_granted BOOLEAN := FALSE;
  v_schema_create_granted BOOLEAN := FALSE;
BEGIN
  IF v_migration_role = 'conversation_turn_executor' THEN
    RAISE EXCEPTION 'Migration role cannot be conversation_turn_executor';
  END IF;

  SELECT rolsuper INTO v_migration_is_superuser
  FROM pg_catalog.pg_roles
  WHERE rolname = v_migration_role;
  IF NOT FOUND THEN RAISE EXCEPTION 'Migration role does not exist'; END IF;

  IF NOT v_migration_is_superuser
     AND NOT pg_has_role(v_migration_role, 'conversation_turn_executor', 'SET') THEN
    EXECUTE format(
      'GRANT conversation_turn_executor TO %1$I WITH ADMIN FALSE, INHERIT FALSE, SET TRUE GRANTED BY %1$I',
      v_migration_role
    );
    v_membership_granted := TRUE;
  END IF;

  IF NOT has_schema_privilege('conversation_turn_executor', 'public', 'CREATE') THEN
    GRANT CREATE ON SCHEMA public TO conversation_turn_executor;
    v_schema_create_granted := TRUE;
  END IF;

  PERFORM set_config(
    'uqabai.ensure_tenant_conversation_membership_granted',
    v_membership_granted::TEXT,
    TRUE
  );
  PERFORM set_config(
    'uqabai.ensure_tenant_conversation_schema_create_granted',
    v_schema_create_granted::TEXT,
    TRUE
  );
END
$$;

SET LOCAL ROLE conversation_turn_executor;

CREATE OR REPLACE FUNCTION public.ensure_tenant_conversation(
  p_session_id UUID,
  p_conversation_id UUID
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_conversation_id UUID;
BEGIN
  IF p_session_id IS NULL OR p_conversation_id IS NULL
     OR p_session_id::TEXT !~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR p_conversation_id::TEXT !~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'Conversation identity is invalid';
  END IF;

  INSERT INTO public.conversations (id, session_id)
  VALUES (p_conversation_id, p_session_id::TEXT)
  ON CONFLICT (session_id) DO NOTHING;

  SELECT id INTO v_conversation_id
  FROM public.conversations
  WHERE session_id = p_session_id::TEXT;

  IF NOT FOUND OR v_conversation_id <> p_conversation_id THEN
    RAISE EXCEPTION 'Conversation identity conflicts with an existing session';
  END IF;
  RETURN v_conversation_id;
END
$$;

RESET ROLE;

-- Revoke only the temporary membership granted by this migration role.
DO $$
DECLARE
  v_migration_role NAME := current_user;
BEGIN
  IF current_setting('uqabai.ensure_tenant_conversation_membership_granted', TRUE) = 'true' THEN
    EXECUTE format(
      'REVOKE conversation_turn_executor FROM %1$I GRANTED BY %1$I',
      v_migration_role
    );
  END IF;

  IF current_setting('uqabai.ensure_tenant_conversation_schema_create_granted', TRUE) = 'true' THEN
    REVOKE CREATE ON SCHEMA public FROM conversation_turn_executor;
  END IF;
END
$$;

DO $$
BEGIN
  IF (SELECT prosecdef FROM pg_catalog.pg_proc WHERE oid = 'public.ensure_tenant_conversation(uuid,uuid)'::regprocedure) IS DISTINCT FROM TRUE
     OR (SELECT pg_get_userbyid(proowner) FROM pg_catalog.pg_proc WHERE oid = 'public.ensure_tenant_conversation(uuid,uuid)'::regprocedure) <> 'conversation_turn_executor'
     OR has_table_privilege('conversation_turn_executor', 'public.conversations', 'UPDATE')
     OR NOT has_function_privilege('service_role', 'public.ensure_tenant_conversation(uuid,uuid)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.ensure_tenant_conversation(uuid,uuid)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.ensure_tenant_conversation(uuid,uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Tenant conversation function security controls are inconsistent';
  END IF;
END
$$;
