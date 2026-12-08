-- Migration: 20261115000000_record_lead_crm_sync.sql
-- Dedicated atomic RPC for persisting external CRM synchronization results.
-- Apply after 20261114115031_zoho_crm_integration_type.sql.
--
-- Security rationale:
-- In 20261107000000_atomic_contact_consent.sql, all direct INSERT and UPDATE
-- privileges on public.leads were revoked from service_role to ensure visitor
-- contact mutations cannot bypass atomic consent procedures.
--
-- This function provides a restricted, audited write path strictly for recording
-- external CRM synchronization results (lead ID and timestamp) without exposing
-- or modifying any other lead or contact attributes.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- 1. Pre-migration sanity checks
DO $$
BEGIN
  IF to_regclass('public.leads') IS NULL THEN
    RAISE EXCEPTION 'Required table public.leads is missing';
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

  -- Verify lead_contact_executor has necessary table and column privileges on public.leads
  IF NOT has_table_privilege('lead_contact_executor', 'public.leads', 'SELECT')
     OR NOT has_column_privilege('lead_contact_executor', 'public.leads', 'id', 'SELECT')
     OR NOT has_column_privilege('lead_contact_executor', 'public.leads', 'full_name', 'UPDATE')
     OR NOT has_column_privilege('lead_contact_executor', 'public.leads', 'email', 'UPDATE')
     OR NOT has_column_privilege('lead_contact_executor', 'public.leads', 'phone', 'UPDATE')
     OR NOT has_column_privilege('lead_contact_executor', 'public.leads', 'preferred_contact_channel', 'UPDATE')
     OR NOT has_column_privilege('lead_contact_executor', 'public.leads', 'updated_at', 'UPDATE')
     OR NOT has_column_privilege('lead_contact_executor', 'public.leads', 'external_crm_lead_id', 'UPDATE')
     OR NOT has_column_privilege('lead_contact_executor', 'public.leads', 'last_synced_to_crm_at', 'UPDATE') THEN
    RAISE EXCEPTION 'lead_contact_executor is missing required SELECT or UPDATE privileges on public.leads columns';
  END IF;

  -- Verify lead_contact_executor can execute the updated_at trigger function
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

  IF NOT v_migration_is_superuser AND NOT pg_has_role(v_migration_role, 'lead_contact_executor', 'SET') THEN
    EXECUTE format(
      'GRANT lead_contact_executor TO %1$I WITH ADMIN FALSE, INHERIT FALSE, SET TRUE GRANTED BY %1$I',
      v_migration_role
    );
  END IF;
END
$$;

-- 3. Narrow lead_contact_executor UPDATE privileges on public.leads from table-level to column-level.
-- Procedures owned by lead_contact_executor (capture_lead_with_contact_consent, record_lead_crm_sync)
-- update strictly contact and CRM sync metadata. Table-level UPDATE is revoked to enforce least privilege.
REVOKE UPDATE ON TABLE public.leads FROM lead_contact_executor;

GRANT UPDATE (
  full_name,
  email,
  phone,
  preferred_contact_channel,
  updated_at,
  external_crm_lead_id,
  last_synced_to_crm_at
) ON TABLE public.leads TO lead_contact_executor;

GRANT CREATE ON SCHEMA public TO lead_contact_executor;

SET LOCAL ROLE lead_contact_executor;

-- 4. Create the dedicated synchronization record procedure
CREATE OR REPLACE FUNCTION public.record_lead_crm_sync(
  p_lead_id UUID,
  p_external_crm_lead_id TEXT,
  p_synced_at TIMESTAMPTZ
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_trimmed_crm_id TEXT;
  v_current_crm_id TEXT;
BEGIN
  -- Validate inputs
  IF p_lead_id IS NULL THEN
    RAISE EXCEPTION 'A valid lead identifier is required';
  END IF;

  IF p_external_crm_lead_id IS NULL THEN
    RAISE EXCEPTION 'A valid external CRM lead identifier is required';
  END IF;

  v_trimmed_crm_id := btrim(p_external_crm_lead_id);
  IF v_trimmed_crm_id = '' OR length(v_trimmed_crm_id) > 255 THEN
    RAISE EXCEPTION 'External CRM lead identifier must be between 1 and 255 characters';
  END IF;

  IF p_synced_at IS NULL THEN
    RAISE EXCEPTION 'A sync timestamp is required';
  END IF;

  IF p_synced_at = '-infinity'::TIMESTAMPTZ OR p_synced_at = 'infinity'::TIMESTAMPTZ THEN
    RAISE EXCEPTION 'A valid finite sync timestamp is required';
  END IF;

  -- Lock lead row to prevent concurrent sync overwrites
  SELECT l.external_crm_lead_id
  INTO v_current_crm_id
  FROM public.leads AS l
  WHERE l.id = p_lead_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Lead does not exist';
  END IF;

  -- Prevent accidental overwriting of an existing, different CRM ID
  IF v_current_crm_id IS NOT NULL AND btrim(v_current_crm_id) <> '' THEN
    IF v_current_crm_id = v_trimmed_crm_id THEN
      -- Idempotent repeat: already recorded with this exact CRM ID
      UPDATE public.leads
      SET
        last_synced_to_crm_at = p_synced_at,
        updated_at = clock_timestamp()
      WHERE id = p_lead_id;

      RETURN TRUE;
    ELSE
      -- Conflict: attempted replacement of an already-recorded, different CRM ID
      RAISE EXCEPTION 'Cannot replace existing external CRM lead ID';
    END IF;
  END IF;

  -- Initial recording: external_crm_lead_id was empty/null
  UPDATE public.leads
  SET
    external_crm_lead_id = v_trimmed_crm_id,
    last_synced_to_crm_at = p_synced_at,
    updated_at = clock_timestamp()
  WHERE id = p_lead_id;

  RETURN TRUE;
END;
$$;

-- 5. Restrict execution privileges
REVOKE ALL ON FUNCTION public.record_lead_crm_sync(UUID, TEXT, TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_lead_crm_sync(UUID, TEXT, TIMESTAMPTZ)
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

  IF NOT v_migration_is_superuser AND pg_has_role(v_migration_role, 'lead_contact_executor', 'SET') THEN
    EXECUTE format(
      'REVOKE lead_contact_executor FROM %1$I GRANTED BY %1$I',
      v_migration_role
    );
  END IF;

  IF has_schema_privilege('lead_contact_executor', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'lead_contact_executor retained CREATE on schema public';
  END IF;

  -- Verify lead_contact_executor no longer holds broad table-level UPDATE on public.leads
  IF has_table_privilege('lead_contact_executor', 'public.leads', 'UPDATE') THEN
    RAISE EXCEPTION 'lead_contact_executor retained table-level UPDATE on public.leads';
  END IF;

  -- Verify lead_contact_executor has column-level UPDATE on exactly the 7 authorized columns
  IF NOT has_column_privilege('lead_contact_executor', 'public.leads', 'full_name', 'UPDATE')
     OR NOT has_column_privilege('lead_contact_executor', 'public.leads', 'email', 'UPDATE')
     OR NOT has_column_privilege('lead_contact_executor', 'public.leads', 'phone', 'UPDATE')
     OR NOT has_column_privilege('lead_contact_executor', 'public.leads', 'preferred_contact_channel', 'UPDATE')
     OR NOT has_column_privilege('lead_contact_executor', 'public.leads', 'updated_at', 'UPDATE')
     OR NOT has_column_privilege('lead_contact_executor', 'public.leads', 'external_crm_lead_id', 'UPDATE')
     OR NOT has_column_privilege('lead_contact_executor', 'public.leads', 'last_synced_to_crm_at', 'UPDATE') THEN
    RAISE EXCEPTION 'lead_contact_executor is missing required column-level UPDATE privileges on public.leads';
  END IF;

  -- Verify lead_contact_executor cannot update non-authorized lead attributes
  IF has_column_privilege('lead_contact_executor', 'public.leads', 'intent', 'UPDATE')
     OR has_column_privilege('lead_contact_executor', 'public.leads', 'budget_min', 'UPDATE')
     OR has_column_privilege('lead_contact_executor', 'public.leads', 'budget_max', 'UPDATE')
     OR has_column_privilege('lead_contact_executor', 'public.leads', 'currency', 'UPDATE')
     OR has_column_privilege('lead_contact_executor', 'public.leads', 'target_locations', 'UPDATE')
     OR has_column_privilege('lead_contact_executor', 'public.leads', 'target_property_types', 'UPDATE')
     OR has_column_privilege('lead_contact_executor', 'public.leads', 'bedrooms_preference', 'UPDATE')
     OR has_column_privilege('lead_contact_executor', 'public.leads', 'timeline', 'UPDATE')
     OR has_column_privilege('lead_contact_executor', 'public.leads', 'financing_status', 'UPDATE')
     OR has_column_privilege('lead_contact_executor', 'public.leads', 'qualification_status', 'UPDATE')
     OR has_column_privilege('lead_contact_executor', 'public.leads', 'qualification_score', 'UPDATE')
     OR has_column_privilege('lead_contact_executor', 'public.leads', 'qualification_notes', 'UPDATE')
     OR has_column_privilege('lead_contact_executor', 'public.leads', 'created_at', 'UPDATE')
     OR has_column_privilege('lead_contact_executor', 'public.leads', 'id', 'UPDATE') THEN
    RAISE EXCEPTION 'lead_contact_executor retains unauthorized column-level UPDATE privileges on public.leads';
  END IF;

  -- Ensure procedure exists, has SECURITY DEFINER, correct owner and search_path
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
    WHERE p.oid = 'public.record_lead_crm_sync(uuid,text,timestamptz)'::regprocedure
      AND p.prosecdef
      AND r.rolname = 'lead_contact_executor'
      AND p.proconfig IS NOT DISTINCT FROM ARRAY['search_path=pg_catalog, public']::TEXT[]
  ) THEN
    RAISE EXCEPTION 'record_lead_crm_sync procedure missing executor ownership or security configuration';
  END IF;

  -- Ensure service_role can execute, but public, anon and authenticated cannot
  IF NOT has_function_privilege(
    'service_role',
    'public.record_lead_crm_sync(uuid,text,timestamptz)',
    'EXECUTE'
  ) OR has_function_privilege(
    'public',
    'public.record_lead_crm_sync(uuid,text,timestamptz)',
    'EXECUTE'
  ) OR has_function_privilege(
    'anon',
    'public.record_lead_crm_sync(uuid,text,timestamptz)',
    'EXECUTE'
  ) OR has_function_privilege(
    'authenticated',
    'public.record_lead_crm_sync(uuid,text,timestamptz)',
    'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'record_lead_crm_sync procedure has invalid role execution privileges';
  END IF;
END
$$;

