-- Make message idempotency agency-scoped rather than period-scoped.
-- Apply after 20261120000000_idempotent_agency_message_quota.sql.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE agency_message_quota_reservations
  DROP CONSTRAINT agency_message_quota_reservations_pkey,
  ADD CONSTRAINT agency_message_quota_reservations_pkey PRIMARY KEY (agency_id, idempotency_key);

DROP FUNCTION reserve_agency_message_v2(UUID, DATE, UUID, TEXT);
CREATE FUNCTION reserve_agency_message_v2(
  p_agency_id UUID,
  p_period_start DATE,
  p_idempotency_key UUID,
  p_request_fingerprint TEXT
)
RETURNS TABLE(outcome TEXT, reservation_outcome TEXT, used_count BIGINT, reservation_period DATE)
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_quota BIGINT;
  v_used BIGINT;
  v_existing agency_message_quota_reservations%ROWTYPE;
  v_current_period DATE := date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date;
BEGIN
  IF p_agency_id IS NULL OR p_idempotency_key IS NULL
     OR p_idempotency_key::text !~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR p_request_fingerprint IS NULL OR p_request_fingerprint !~ '^[0-9a-f]{64}$' THEN
    RETURN QUERY SELECT 'invalid_request'::TEXT, NULL::TEXT, NULL::BIGINT, NULL::DATE;
    RETURN;
  END IF;

  -- Serialize agency-scoped key lookups and quota increments together.
  SELECT monthly_message_quota INTO v_quota
  FROM agencies WHERE id = p_agency_id AND status = 'active' FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'inactive_agency'::TEXT, NULL::TEXT, NULL::BIGINT, NULL::DATE;
    RETURN;
  END IF;

  -- Resolve a retry before validating the submitted period. This preserves the
  -- first reservation's outcome and period across a UTC month rollover.
  SELECT * INTO v_existing FROM agency_message_quota_reservations
  WHERE agency_id = p_agency_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing.request_fingerprint <> p_request_fingerprint THEN
      RETURN QUERY SELECT 'conflict'::TEXT, v_existing.reservation_outcome, v_existing.used_count, v_existing.period_start;
    ELSE
      RETURN QUERY SELECT 'replayed'::TEXT, v_existing.reservation_outcome, v_existing.used_count, v_existing.period_start;
    END IF;
    RETURN;
  END IF;

  IF p_period_start IS NULL OR p_period_start <> v_current_period THEN
    RETURN QUERY SELECT 'invalid_request'::TEXT, NULL::TEXT, NULL::BIGINT, NULL::DATE;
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
    RETURN QUERY SELECT 'exhausted'::TEXT, 'exhausted'::TEXT, NULL::BIGINT, p_period_start;
  ELSE
    INSERT INTO agency_message_quota_reservations
      (agency_id, period_start, idempotency_key, request_fingerprint, reservation_outcome, used_count)
    VALUES (p_agency_id, p_period_start, p_idempotency_key, p_request_fingerprint, 'reserved', v_used);
    RETURN QUERY SELECT 'reserved'::TEXT, 'reserved'::TEXT, v_used, p_period_start;
  END IF;

  DELETE FROM agency_message_quota_reservations
  WHERE period_start < (v_current_period - INTERVAL '13 months')::date;
END;
$$;

REVOKE ALL ON FUNCTION reserve_agency_message_v2(UUID, DATE, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION reserve_agency_message_v2(UUID, DATE, UUID, TEXT) TO service_role;
