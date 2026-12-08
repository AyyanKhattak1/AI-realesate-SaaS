-- Deterministic Central Tenant Registry seed for UqabAI Demo Agency.
-- Target Database: Central Tenant Registry ONLY (Port 5432).
-- Never execute against individual dedicated agency databases.
--
-- Security & Operational Invariants:
--   1. Idempotent: safe to run multiple times without unintended mutations.
--   2. Fail-closed on conflict: if the target ID exists with conflicting attributes,
--      or if the target slug is occupied by another ID, fails with an explicit error.
--   3. Non-destructive: preserves existing status (e.g. 'active') and timestamps.
--   4. Strictly scoped: modifies no unrelated agency records.
--   5. Prerequisite: requires Central Registry migration 20261106000000_central_tenant_registry.sql.

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
DECLARE
  v_advisory_lock_key CONSTANT BIGINT := 8209970761001; -- Unique transaction serialization lock key
  v_target_id CONSTANT UUID := 'b209970e-76fc-4cd1-88f0-a053e6b06a2a';
  v_target_slug CONSTANT TEXT := 'uqabai-demo-agency';
  v_target_name CONSTANT TEXT := 'UqabAI Demo Agency';
  v_target_timezone CONSTANT TEXT := 'Europe/Istanbul';
  v_target_rpm CONSTANT INTEGER := 60;
  v_target_quota CONSTANT BIGINT := 5000;
  v_initial_status CONSTANT TEXT := 'pending_setup';

  v_existing_by_id RECORD;
  v_existing_by_slug RECORD;
BEGIN
  -- 0. Serialize concurrent seed executions via transaction-scoped advisory lock.
  -- Respects lock_timeout ('5s'); automatically released on COMMIT or ROLLBACK.
  PERFORM pg_advisory_xact_lock(v_advisory_lock_key);

  -- 1. Check if the slug is already allocated to a DIFFERENT agency ID
  SELECT id, slug, name INTO v_existing_by_slug
  FROM agencies
  WHERE slug = v_target_slug AND id <> v_target_id;

  IF FOUND THEN
    RAISE EXCEPTION 'Central Registry seed conflict: slug "%" is already allocated to a different agency ID (%)',
      v_target_slug, v_existing_by_slug.id;
  END IF;

  -- 2. Check if the target agency ID already exists
  SELECT id, slug, name, timezone, status INTO v_existing_by_id
  FROM agencies
  WHERE id = v_target_id;

  IF FOUND THEN
    -- If the record exists, verify that core immutable identity attributes match.
    -- If any core attribute conflicts, fail explicitly rather than silently mutating.
    IF v_existing_by_id.slug <> v_target_slug THEN
      RAISE EXCEPTION 'Central Registry seed conflict: agency ID % already exists with conflicting slug "%" (expected "%")',
        v_target_id, v_existing_by_id.slug, v_target_slug;
    END IF;

    IF v_existing_by_id.name <> v_target_name THEN
      RAISE EXCEPTION 'Central Registry seed conflict: agency ID % already exists with conflicting name "%" (expected "%")',
        v_target_id, v_existing_by_id.name, v_target_name;
    END IF;

    IF v_existing_by_id.timezone <> v_target_timezone THEN
      RAISE EXCEPTION 'Central Registry seed conflict: agency ID % already exists with conflicting timezone "%" (expected "%")',
        v_target_id, v_existing_by_id.timezone, v_target_timezone;
    END IF;

    -- The record already exists and matches core identity.
    -- Preserve existing status (e.g. 'active'), activated_at, quotas, and audit history.
    RAISE NOTICE 'Central Registry seed: Demo Agency % already exists with matching identity (status: %). No changes applied.',
      v_target_id, v_existing_by_id.status;
  ELSE
    -- 3. Insert the new Demo Agency record
    INSERT INTO agencies (
      id,
      slug,
      name,
      status,
      timezone,
      rate_limit_rpm,
      monthly_message_quota
    ) VALUES (
      v_target_id,
      v_target_slug,
      v_target_name,
      v_initial_status,
      v_target_timezone,
      v_target_rpm,
      v_target_quota
    );

    RAISE NOTICE 'Central Registry seed: Demo Agency % inserted successfully with status "%".',
      v_target_id, v_initial_status;
  END IF;
END $$;

COMMIT;
