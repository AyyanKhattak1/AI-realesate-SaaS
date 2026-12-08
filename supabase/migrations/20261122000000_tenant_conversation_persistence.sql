-- Production tenant conversation creation and bounded stale-turn recovery.
-- Apply after 20261112000000_conversation_turn_reservation_claim.sql.
-- This migration is authored only; do not apply it as part of this phase.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
BEGIN
  IF to_regclass('public.conversations') IS NULL
     OR to_regclass('public.conversation_turns') IS NULL
     OR to_regclass('public.messages') IS NULL
     OR to_regprocedure('public.reserve_conversation_turn_v2(uuid,uuid,text)') IS NULL
     OR to_regprocedure('public.complete_conversation_turn(uuid,uuid,text,jsonb,jsonb)') IS NULL
     OR to_regprocedure('public.mark_conversation_turn_recovery_required(uuid,uuid,text,text)') IS NULL
     OR to_regprocedure('public.release_conversation_turn(uuid,uuid,text)') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'conversation_turn_executor') THEN
    RAISE EXCEPTION 'Conversation turn prerequisites are missing';
  END IF;
END
$$;

-- This restricted executor can create conversations only through the SECURITY
-- DEFINER function below. service_role retains no direct conversation writes.
GRANT INSERT ON TABLE public.conversations TO conversation_turn_executor;
DROP POLICY IF EXISTS conversation_executor_inserts_conversations ON public.conversations;
CREATE POLICY conversation_executor_inserts_conversations
  ON public.conversations FOR INSERT TO conversation_turn_executor WITH CHECK (TRUE);

CREATE FUNCTION public.ensure_tenant_conversation(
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
  WHERE session_id = p_session_id::TEXT
  FOR UPDATE;
  IF NOT FOUND OR v_conversation_id <> p_conversation_id THEN
    RAISE EXCEPTION 'Conversation identity conflicts with an existing session';
  END IF;
  RETURN v_conversation_id;
END
$$;

-- A stale in-flight turn is terminalized for manual recovery. It is never
-- reclaimed for execution, because a crashed worker may have completed an
-- external tool side effect before losing its response.
CREATE FUNCTION public.recover_stale_conversation_turn(
  p_conversation_id UUID,
  p_idempotency_key UUID,
  p_request_fingerprint TEXT,
  p_stale_before TIMESTAMPTZ
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_updated INTEGER;
BEGIN
  IF p_conversation_id IS NULL OR p_idempotency_key IS NULL
     OR p_idempotency_key::TEXT !~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR p_request_fingerprint IS NULL OR p_request_fingerprint !~ '^[0-9a-f]{64}$'
     OR p_stale_before IS NULL OR p_stale_before > clock_timestamp() - INTERVAL '15 minutes'
     OR p_stale_before < clock_timestamp() - INTERVAL '24 hours' THEN
    RAISE EXCEPTION 'Stale conversation recovery request is invalid';
  END IF;

  UPDATE public.conversation_turns
  SET status = 'recovery_required',
      recovery_reason = 'Turn execution exceeded the recovery window; manual recovery is required.'
  WHERE conversation_id = p_conversation_id
    AND idempotency_key = p_idempotency_key
    AND request_fingerprint = p_request_fingerprint
    AND status = 'in_flight'
    AND reserved_at <= p_stale_before;
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated = 1;
END
$$;

REVOKE ALL ON FUNCTION public.ensure_tenant_conversation(UUID, UUID)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.recover_stale_conversation_turn(UUID, UUID, TEXT, TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_tenant_conversation(UUID, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.recover_stale_conversation_turn(UUID, UUID, TEXT, TIMESTAMPTZ) TO service_role;

GRANT CREATE ON SCHEMA public TO conversation_turn_executor;

DO $$
DECLARE
  v_migration_role NAME := current_user;
  v_is_superuser BOOLEAN;
BEGIN
  IF v_migration_role = 'conversation_turn_executor' THEN
    RAISE EXCEPTION 'Migration role cannot be conversation_turn_executor';
  END IF;
  SELECT rolsuper INTO v_is_superuser FROM pg_catalog.pg_roles WHERE rolname = v_migration_role;
  IF NOT FOUND THEN RAISE EXCEPTION 'Migration role does not exist'; END IF;
  IF NOT v_is_superuser THEN
    EXECUTE format(
      'GRANT conversation_turn_executor TO %1$I WITH ADMIN FALSE, INHERIT FALSE, SET TRUE GRANTED BY %1$I',
      v_migration_role
    );
  END IF;
  EXECUTE 'ALTER FUNCTION public.ensure_tenant_conversation(UUID, UUID) OWNER TO conversation_turn_executor';
  EXECUTE 'ALTER FUNCTION public.recover_stale_conversation_turn(UUID, UUID, TEXT, TIMESTAMPTZ) OWNER TO conversation_turn_executor';
  IF NOT v_is_superuser THEN
    EXECUTE format('REVOKE conversation_turn_executor FROM %1$I GRANTED BY %1$I', v_migration_role);
  END IF;
END
$$;

REVOKE CREATE ON SCHEMA public FROM conversation_turn_executor;

DO $$
BEGIN
  IF has_table_privilege('service_role', 'public.conversations', 'INSERT')
     OR has_function_privilege('anon', 'public.ensure_tenant_conversation(uuid,uuid)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.ensure_tenant_conversation(uuid,uuid)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.recover_stale_conversation_turn(uuid,uuid,text,timestamp with time zone)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.recover_stale_conversation_turn(uuid,uuid,text,timestamp with time zone)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.ensure_tenant_conversation(uuid,uuid)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.recover_stale_conversation_turn(uuid,uuid,text,timestamp with time zone)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Tenant conversation function access controls are inconsistent';
  END IF;
END
$$;
