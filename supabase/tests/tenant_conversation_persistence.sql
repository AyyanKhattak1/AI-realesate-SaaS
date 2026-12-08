-- Run on a disposable agency database after all migrations through
-- 20261123000000_fix_tenant_conversation_ensure_lock.sql. All fixtures roll back.
BEGIN;

DO $$
BEGIN
  IF has_table_privilege('conversation_turn_executor', 'public.conversations', 'UPDATE') THEN
    RAISE EXCEPTION 'Restricted conversation executor unexpectedly has UPDATE';
  END IF;
  IF NOT has_table_privilege('conversation_turn_executor', 'public.conversations', 'INSERT')
     OR NOT has_table_privilege('conversation_turn_executor', 'public.conversations', 'SELECT') THEN
    RAISE EXCEPTION 'Restricted conversation executor lacks required INSERT or SELECT';
  END IF;
END
$$;

SET LOCAL ROLE conversation_turn_executor;

DO $$
DECLARE
  v_first UUID;
  v_repeat UUID;
  v_conflict_raised BOOLEAN := FALSE;
BEGIN
  v_first := public.ensure_tenant_conversation(
    '11111111-1111-4111-8111-111111111111',
    '22222222-2222-4222-8222-222222222222'
  );
  v_repeat := public.ensure_tenant_conversation(
    '11111111-1111-4111-8111-111111111111',
    '22222222-2222-4222-8222-222222222222'
  );
  IF v_first <> v_repeat OR v_repeat <> '22222222-2222-4222-8222-222222222222'::UUID THEN
    RAISE EXCEPTION 'Idempotent conversation creation returned an unexpected identity';
  END IF;

  BEGIN
    PERFORM public.ensure_tenant_conversation(
      '11111111-1111-4111-8111-111111111111',
      '33333333-3333-4333-8333-333333333333'
    );
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'Conversation identity conflicts with an existing session' THEN
      RAISE;
    END IF;
    v_conflict_raised := TRUE;
  END;
  IF NOT v_conflict_raised THEN
    RAISE EXCEPTION 'Conflicting session and conversation identities were accepted';
  END IF;
END
$$;

RESET ROLE;
ROLLBACK;
