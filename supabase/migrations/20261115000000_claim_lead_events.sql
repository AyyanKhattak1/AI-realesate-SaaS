-- Migration: 20261115000000_claim_lead_events.sql
-- Dedicated atomic RPC for claiming eligible lead events and recovering abandoned processing leases.
-- Apply after 20261114153648_record_lead_crm_sync.sql.
--
-- Security & Concurrency rationale:
-- The asynchronous outbox table public.lead_events requires atomic, race-free worker claiming
-- to support concurrent dispatchers without duplicate CRM transmissions or lost events.
--
-- This function provides:
-- 1. Database-level row locking with FOR UPDATE SKIP LOCKED.
-- 2. State transition to 'processing' with a bounded worker lease.
-- 3. Automatic dead-lettering of abandoned leases whose max_attempts are exhausted.
-- 4. Automatic recovery of abandoned processing events whose leases have expired.
-- 5. Protection of active worker leases against premature reclamation.
-- 6. Access control: Executable strictly by service_role; denied to PUBLIC, anon, authenticated.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- 1. Pre-migration sanity checks
DO $$
BEGIN
  IF to_regclass('public.lead_events') IS NULL THEN
    RAISE EXCEPTION 'Required table public.lead_events is missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'service_role'
  ) THEN
    RAISE EXCEPTION 'Required role service_role is missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'lead_contact_executor'
  ) THEN
    RAISE EXCEPTION 'Required role lead_contact_executor is missing';
  END IF;

  IF NOT has_function_privilege('lead_contact_executor', 'public.update_timestamp_column()', 'EXECUTE') THEN
    RAISE EXCEPTION 'lead_contact_executor is missing EXECUTE privilege on public.update_timestamp_column()';
  END IF;
END
$$;

-- 2. Authorize migration user to configure function under lead_contact_executor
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

-- 3. Grant table permissions and configure RLS policy on public.lead_events for lead_contact_executor
GRANT SELECT, UPDATE ON TABLE public.lead_events TO lead_contact_executor;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'lead_events'
      AND policyname = 'lead_contact_executor_manages_lead_events'
  ) THEN
    CREATE POLICY lead_contact_executor_manages_lead_events
      ON public.lead_events FOR ALL TO lead_contact_executor
      USING (TRUE) WITH CHECK (TRUE);
  END IF;
END
$$;

GRANT CREATE ON SCHEMA public TO lead_contact_executor;

SET LOCAL ROLE lead_contact_executor;

-- 4. Create the atomic event claim and lease recovery procedure
CREATE OR REPLACE FUNCTION public.claim_lead_events(
  p_worker_id TEXT DEFAULT 'zoho-sync-worker',
  p_batch_size INT DEFAULT 10,
  p_lease_seconds INT DEFAULT 60
)
RETURNS SETOF public.lead_events
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_worker_id TEXT;
  v_batch_size INT;
  v_lease_seconds INT;
  v_now TIMESTAMPTZ := clock_timestamp();
BEGIN
  -- 1. Input sanitization and bounds enforcement
  v_worker_id := btrim(COALESCE(p_worker_id, ''));
  IF v_worker_id = '' OR length(v_worker_id) > 128 THEN
    v_worker_id := 'worker-' || gen_random_uuid()::TEXT;
  END IF;

  v_batch_size := COALESCE(p_batch_size, 10);
  IF v_batch_size < 1 THEN
    v_batch_size := 1;
  ELSIF v_batch_size > 50 THEN
    v_batch_size := 50;
  END IF;

  v_lease_seconds := COALESCE(p_lease_seconds, 60);
  IF v_lease_seconds < 10 THEN
    v_lease_seconds := 10;
  ELSIF v_lease_seconds > 600 THEN
    v_lease_seconds := 600;
  END IF;

  -- 2. Phase 3: Dead-letter reaper for abandoned processing events whose max_attempts are exhausted
  UPDATE public.lead_events
  SET
    status = 'dead_letter',
    last_error = COALESCE(last_error, 'Processing lease expired after reaching maximum attempts'),
    locked_at = NULL,
    locked_by = NULL,
    lease_timeout_at = NULL,
    updated_at = v_now
  WHERE status = 'processing'
    AND lease_timeout_at <= v_now
    AND attempt_count >= max_attempts;

  -- 3. Phase 2: Atomic event claiming with FOR UPDATE SKIP LOCKED
  -- Selects:
  --   a) Pending / retriable failed events whose next_retry_at is due
  --   b) Abandoned processing events whose lease has expired and attempts remain
  -- Excludes:
  --   - Active worker leases (status = 'processing' AND lease_timeout_at > v_now)
  --   - Already dispatched or dead-lettered events
  --   - Future retries (next_retry_at > v_now)
  RETURN QUERY
  WITH claimable AS (
    SELECT id
    FROM public.lead_events
    WHERE (
      (status IN ('pending', 'failed') AND next_retry_at <= v_now)
      OR
      (status = 'processing' AND lease_timeout_at <= v_now)
    )
    AND attempt_count < max_attempts
    ORDER BY created_at ASC
    LIMIT v_batch_size
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.lead_events e
  SET
    status = 'processing',
    attempt_count = e.attempt_count + 1,
    locked_at = v_now,
    locked_by = v_worker_id,
    lease_timeout_at = v_now + (v_lease_seconds || ' seconds')::INTERVAL,
    updated_at = v_now
  FROM claimable
  WHERE e.id = claimable.id
  RETURNING e.*;
END;
$$;

-- 5. Restrict execution privileges
REVOKE ALL ON FUNCTION public.claim_lead_events(TEXT, INT, INT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_lead_events(TEXT, INT, INT)
  TO service_role;

RESET ROLE;

REVOKE CREATE ON SCHEMA public FROM lead_contact_executor;

-- 6. Revoke temporary migration grant if applicable and verify security posture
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

  -- Ensure procedure exists, has SECURITY DEFINER, correct owner and search_path
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
    WHERE p.oid = 'public.claim_lead_events(text,int4,int4)'::regprocedure
      AND p.prosecdef
      AND r.rolname = 'lead_contact_executor'
      AND p.proconfig IS NOT DISTINCT FROM ARRAY['search_path=pg_catalog, public']::TEXT[]
  ) THEN
    RAISE EXCEPTION 'claim_lead_events procedure missing executor ownership or security configuration';
  END IF;

  -- Ensure service_role can execute, but public, anon and authenticated cannot
  IF NOT has_function_privilege(
    'service_role',
    'public.claim_lead_events(text,int4,int4)',
    'EXECUTE'
  ) OR has_function_privilege(
    'public',
    'public.claim_lead_events(text,int4,int4)',
    'EXECUTE'
  ) OR has_function_privilege(
    'anon',
    'public.claim_lead_events(text,int4,int4)',
    'EXECUTE'
  ) OR has_function_privilege(
    'authenticated',
    'public.claim_lead_events(text,int4,int4)',
    'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'claim_lead_events procedure has invalid role execution privileges';
  END IF;
END
$$;

