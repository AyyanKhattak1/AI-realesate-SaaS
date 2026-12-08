-- Idempotent monthly quota reservations. Apply after central_tenant_registry.sql.
-- Records are retained for 13 months; cleanup never removes current/recent periods.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE agency_message_quota_reservations (
  agency_id UUID NOT NULL REFERENCES agencies(id) ON DELETE RESTRICT,
  period_start DATE NOT NULL CHECK (EXTRACT(DAY FROM period_start) = 1),
  idempotency_key UUID NOT NULL CHECK (idempotency_key::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  request_fingerprint CHAR(64) NOT NULL CHECK (request_fingerprint ~ '^[0-9a-f]{64}$'),
  reservation_outcome TEXT NOT NULL CHECK (reservation_outcome IN ('reserved','exhausted')),
  used_count BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (agency_id, period_start, idempotency_key),
  CHECK ((reservation_outcome = 'reserved' AND used_count > 0) OR (reservation_outcome = 'exhausted' AND used_count IS NULL))
);
CREATE INDEX idx_agency_quota_reservations_retention
  ON agency_message_quota_reservations(period_start);
ALTER TABLE agency_message_quota_reservations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE agency_message_quota_reservations FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, DELETE ON TABLE agency_message_quota_reservations TO service_role;

CREATE OR REPLACE FUNCTION reserve_agency_message_v2(
  p_agency_id UUID,
  p_period_start DATE,
  p_idempotency_key UUID,
  p_request_fingerprint TEXT
)
RETURNS TABLE(outcome TEXT, reservation_outcome TEXT, used_count BIGINT)
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_quota BIGINT;
  v_used BIGINT;
  v_existing agency_message_quota_reservations%ROWTYPE;
  v_current_period DATE := date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date;
BEGIN
  IF p_agency_id IS NULL OR p_period_start IS NULL OR p_idempotency_key IS NULL
     OR p_idempotency_key::text !~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR p_request_fingerprint IS NULL OR p_request_fingerprint !~ '^[0-9a-f]{64}$'
     OR p_period_start <> v_current_period THEN
    RETURN QUERY SELECT 'invalid_request'::TEXT, NULL::TEXT, NULL::BIGINT;
    RETURN;
  END IF;

  -- Serialize every reservation for one agency before reading/incrementing usage.
  SELECT monthly_message_quota INTO v_quota
  FROM agencies WHERE id = p_agency_id AND status = 'active' FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'inactive_agency'::TEXT, NULL::TEXT, NULL::BIGINT;
    RETURN;
  END IF;

  SELECT * INTO v_existing FROM agency_message_quota_reservations
  WHERE agency_id = p_agency_id AND period_start = p_period_start AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing.request_fingerprint <> p_request_fingerprint THEN
      RETURN QUERY SELECT 'conflict'::TEXT, v_existing.reservation_outcome, v_existing.used_count;
    ELSE
      RETURN QUERY SELECT 'replayed'::TEXT, v_existing.reservation_outcome, v_existing.used_count;
    END IF;
    RETURN;
  END IF;

  IF v_quota > 0 THEN
    INSERT INTO agency_monthly_usage(agency_id, period_start, messages_used)
    VALUES (p_agency_id, p_period_start, 1)
    ON CONFLICT (agency_id, period_start) DO UPDATE
      SET messages_used = agency_monthly_usage.messages_used + 1, updated_at = clock_timestamp()
      WHERE agency_monthly_usage.messages_used < v_quota
    RETURNING messages_used INTO v_used;
  END IF;

  IF v_used IS NULL THEN
    INSERT INTO agency_message_quota_reservations
      (agency_id, period_start, idempotency_key, request_fingerprint, reservation_outcome)
    VALUES (p_agency_id, p_period_start, p_idempotency_key, p_request_fingerprint, 'exhausted');
    RETURN QUERY SELECT 'exhausted'::TEXT, 'exhausted'::TEXT, NULL::BIGINT;
  ELSE
    INSERT INTO agency_message_quota_reservations
      (agency_id, period_start, idempotency_key, request_fingerprint, reservation_outcome, used_count)
    VALUES (p_agency_id, p_period_start, p_idempotency_key, p_request_fingerprint, 'reserved', v_used);
    RETURN QUERY SELECT 'reserved'::TEXT, 'reserved'::TEXT, v_used;
  END IF;

  -- Opportunistic retention cleanup. Period validation prevents old keys being
  -- charged again after cleanup; scheduled invocation may also call this RPC.
  DELETE FROM agency_message_quota_reservations
  WHERE period_start < (v_current_period - INTERVAL '13 months')::date;
END;
$$;

CREATE OR REPLACE FUNCTION prune_agency_message_quota_reservations()
RETURNS BIGINT
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE v_deleted BIGINT; v_cutoff DATE;
BEGIN
  v_cutoff := (date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date - INTERVAL '13 months')::date;
  DELETE FROM agency_message_quota_reservations WHERE period_start < v_cutoff;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;

-- Disable the old non-idempotent entry point for service-role callers.
REVOKE ALL ON FUNCTION reserve_agency_message(UUID, DATE) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION reserve_agency_message_v2(UUID, DATE, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION reserve_agency_message_v2(UUID, DATE, UUID, TEXT) TO service_role;
REVOKE ALL ON FUNCTION prune_agency_message_quota_reservations() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION prune_agency_message_quota_reservations() TO service_role;
