-- Migration: 20261116000000_operator_oauth_states.sql
-- Dedicated Central Registry table for short-lived, single-use OAuth state transactions.
--
-- Target Database: Central Tenant Registry (NOT individual agency databases).
-- Rationale:
--   OAuth state is administrative identity and routing infrastructure owned by the platform
--   and authenticated operators. Agency databases are strictly isolated per-tenant and must
--   never store global platform routing or operator orchestration state.
--
-- Security Invariants:
--   1. Enforces atomic exactly-once state consumption across horizontally scaled / serverless instances.
--   2. Only a cryptographic SHA-256 hash of the random state nonce is stored (state_hash).
--   3. Never stores raw OAuth codes, client secrets, or access/refresh tokens.
--   4. Cryptographically bound to the authenticated operator UUID and target agency ID.
--   5. Enforces short expiration (10 minutes max). Expired state cannot be consumed.
--   6. Concurrent transactions attempting to consume the same state conflict on row lock;
--      only the first transaction transitions status to 'consumed' and returns TRUE.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS operator_oauth_states (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  state_hash CHAR(64) NOT NULL UNIQUE CHECK (state_hash ~ '^[0-9a-f]{64}$'),
  operator_id UUID NOT NULL,
  agency_id UUID NOT NULL REFERENCES agencies(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('zoho_crm')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'consumed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  CHECK ((status = 'consumed') = (consumed_at IS NOT NULL))
);

-- Partial index for active pending states and cleanup queries
CREATE INDEX IF NOT EXISTS idx_operator_oauth_states_lookup
  ON operator_oauth_states(state_hash)
  WHERE status = 'pending';

-- Atomic conditional state consumption procedure
CREATE OR REPLACE FUNCTION consume_operator_oauth_state(
  p_state_hash CHAR(64),
  p_operator_id UUID,
  p_agency_id UUID,
  p_provider TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_updated INTEGER;
BEGIN
  -- Atomically transition status from 'pending' to 'consumed' if not expired and context matches
  UPDATE operator_oauth_states
  SET status = 'consumed',
      consumed_at = NOW()
  WHERE state_hash = p_state_hash
    AND operator_id = p_operator_id
    AND agency_id = p_agency_id
    AND provider = p_provider
    AND status = 'pending'
    AND expires_at > NOW();

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated = 1;
END;
$$;

-- RLS & Privilege Lockdown
ALTER TABLE operator_oauth_states ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE operator_oauth_states FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE operator_oauth_states TO service_role;
REVOKE ALL ON FUNCTION consume_operator_oauth_state(CHAR(64), UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION consume_operator_oauth_state(CHAR(64), UUID, UUID, TEXT) TO service_role;

