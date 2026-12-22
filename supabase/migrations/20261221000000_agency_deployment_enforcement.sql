-- Agency deployment-local atomic rate limits and monthly message reservations.
-- Apply only to the dedicated Agency A database. This migration is additive.

CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA private TO service_role;

CREATE TABLE IF NOT EXISTS private.deployment_rate_counters (
  scope text NOT NULL CHECK (scope IN ('ip', 'tenant', 'session')),
  bucket_hash text NOT NULL CHECK (bucket_hash ~ '^[0-9a-f]{64}$'),
  window_start timestamptz NOT NULL,
  current_count bigint NOT NULL CHECK (current_count > 0),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (scope, bucket_hash, window_start)
);
CREATE INDEX IF NOT EXISTS deployment_rate_counters_cleanup_idx
  ON private.deployment_rate_counters (expires_at, scope, bucket_hash, window_start);
REVOKE ALL ON TABLE private.deployment_rate_counters FROM PUBLIC, anon, authenticated, service_role;

CREATE TABLE IF NOT EXISTS private.deployment_monthly_usage (
  period_start date PRIMARY KEY CHECK (period_start = date_trunc('month', period_start)::date),
  used_count bigint NOT NULL DEFAULT 0 CHECK (used_count >= 0)
);
CREATE TABLE IF NOT EXISTS private.deployment_message_reservations (
  idempotency_key uuid PRIMARY KEY,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[0-9a-f]{64}$'),
  period_start date NOT NULL,
  reservation_outcome text NOT NULL CHECK (reservation_outcome IN ('reserved', 'exhausted')),
  used_count bigint,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((reservation_outcome = 'reserved' AND used_count > 0) OR
         (reservation_outcome = 'exhausted' AND used_count IS NULL))
);
CREATE INDEX IF NOT EXISTS deployment_message_reservations_retention_idx
  ON private.deployment_message_reservations (period_start, idempotency_key);
REVOKE ALL ON TABLE private.deployment_monthly_usage, private.deployment_message_reservations
  FROM PUBLIC, anon, authenticated, service_role;

-- Bounded cleanup helper: each pass deletes at most 100 rows from each table.
-- SKIP LOCKED prevents concurrent enforcement requests from blocking each other.
CREATE OR REPLACE FUNCTION private.cleanup_deployment_enforcement_batch()
RETURNS TABLE (rate_counters_deleted integer, reservations_deleted integer, usage_periods_deleted integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_cutoff date := (date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC') - interval '13 months')::date;
BEGIN
  WITH expired AS (
    SELECT counters.scope, counters.bucket_hash, counters.window_start
      FROM private.deployment_rate_counters AS counters
     WHERE counters.expires_at < clock_timestamp()
     ORDER BY counters.expires_at
     LIMIT 100
     FOR UPDATE SKIP LOCKED
  )
  DELETE FROM private.deployment_rate_counters AS counters
   USING expired
   WHERE counters.scope = expired.scope
     AND counters.bucket_hash = expired.bucket_hash
     AND counters.window_start = expired.window_start;
  GET DIAGNOSTICS rate_counters_deleted = ROW_COUNT;

  WITH stale AS (
    SELECT reservations.idempotency_key
      FROM private.deployment_message_reservations AS reservations
     WHERE reservations.period_start < v_cutoff
     ORDER BY reservations.period_start
     LIMIT 100
     FOR UPDATE SKIP LOCKED
  )
  DELETE FROM private.deployment_message_reservations AS reservations
   USING stale
   WHERE reservations.idempotency_key = stale.idempotency_key;
  GET DIAGNOSTICS reservations_deleted = ROW_COUNT;

  WITH stale AS (
    SELECT monthly.period_start
      FROM private.deployment_monthly_usage AS monthly
     WHERE monthly.period_start < v_cutoff
       AND NOT EXISTS (
         SELECT 1 FROM private.deployment_message_reservations AS reservations
          WHERE reservations.period_start = monthly.period_start
       )
     ORDER BY monthly.period_start
     LIMIT 100
     FOR UPDATE SKIP LOCKED
  )
  DELETE FROM private.deployment_monthly_usage AS monthly
   USING stale
   WHERE monthly.period_start = stale.period_start;
  GET DIAGNOSTICS usage_periods_deleted = ROW_COUNT;

  RETURN NEXT;
END
$function$;
ALTER FUNCTION private.cleanup_deployment_enforcement_batch() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.cleanup_deployment_enforcement_batch()
  FROM PUBLIC, anon, authenticated, service_role;

-- Service-role maintenance hook. Normal enforcement calls also invoke the same
-- bounded helper opportunistically, so no scheduler is required for operation.
CREATE OR REPLACE FUNCTION public.cleanup_deployment_enforcement()
RETURNS TABLE (rate_counters_deleted integer, reservations_deleted integer, usage_periods_deleted integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
  RETURN QUERY SELECT * FROM private.cleanup_deployment_enforcement_batch();
END
$function$;
ALTER FUNCTION public.cleanup_deployment_enforcement() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.cleanup_deployment_enforcement()
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.cleanup_deployment_enforcement() TO service_role;

-- UTC-aligned fixed windows. The upsert is one atomic increment per bucket;
-- endpoint is already included in the HMAC input, so distinct policies do not alias.
CREATE OR REPLACE FUNCTION public.consume_deployment_rate_limit(
  p_scope text,
  p_bucket_hash text,
  p_limit integer,
  p_window_seconds integer
)
RETURNS TABLE (allowed boolean, current_count bigint, reset_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_start timestamptz;
  v_count bigint;
  v_reset timestamptz;
BEGIN
  IF p_scope IS NULL OR p_scope NOT IN ('ip', 'tenant', 'session') OR
     p_bucket_hash IS NULL OR p_bucket_hash !~ '^[0-9a-f]{64}$' OR
     p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000000 OR
     p_window_seconds IS NULL OR p_window_seconds NOT BETWEEN 1 AND 86400 THEN
    RAISE EXCEPTION 'invalid rate limit request' USING ERRCODE = '22023';
  END IF;

  -- Sample requests to perform a bounded opportunistic retention pass.
  IF random() < 1.0 / 64.0 THEN
    PERFORM private.cleanup_deployment_enforcement_batch();
  END IF;

  v_start := to_timestamp(
    floor(extract(epoch FROM v_now) / p_window_seconds) * p_window_seconds
  );
  v_reset := v_start + make_interval(secs => p_window_seconds);

  INSERT INTO private.deployment_rate_counters AS counters
    (scope, bucket_hash, window_start, current_count, expires_at)
  VALUES (p_scope, p_bucket_hash, v_start, 1, v_reset + interval '1 day')
  ON CONFLICT (scope, bucket_hash, window_start) DO UPDATE SET
    -- A transaction delayed across a boundary can update only its original row.
    current_count = least(counters.current_count + 1, 1000001::bigint),
    expires_at = EXCLUDED.expires_at
  RETURNING counters.current_count INTO v_count;

  RETURN QUERY SELECT v_count <= p_limit, v_count, v_reset;
END
$function$;
ALTER FUNCTION public.consume_deployment_rate_limit(text, text, integer, integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.consume_deployment_rate_limit(text, text, integer, integer)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.consume_deployment_rate_limit(text, text, integer, integer)
  TO service_role;

-- Return contract (one row, exact columns):
-- reserved      -> reserved / reserved / current UTC period / incremented count
-- exhausted     -> exhausted / exhausted / current UTC period / NULL
-- replayed      -> replayed / stored reservation outcome / stored period / stored count
-- conflict      -> conflict / stored reservation outcome / stored period / stored count
-- inactive_agency -> inactive_agency / exhausted / requested period / NULL
-- invalid_request -> invalid_request / exhausted / current UTC period / NULL
-- storage_failure -> storage_failure / exhausted / current UTC period / NULL.
-- Connection/transport failures still map to storage_failure in the server adapter.
-- p_agency_active comes only from trusted server-resolved tenant context.
CREATE OR REPLACE FUNCTION public.reserve_deployment_message(
  p_period_start date,
  p_idempotency_key uuid,
  p_request_fingerprint text,
  p_monthly_limit bigint,
  p_agency_active boolean
)
RETURNS TABLE (
  outcome text,
  reservation_outcome text,
  reservation_period date,
  used_count bigint
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_current_period date := date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date;
  v_existing private.deployment_message_reservations%ROWTYPE;
  v_used bigint;
BEGIN
  IF p_agency_active IS FALSE THEN
    RETURN QUERY SELECT 'inactive_agency'::text, 'exhausted'::text,
      COALESCE(p_period_start, v_current_period), NULL::bigint;
    RETURN;
  END IF;

  IF p_agency_active IS NULL OR p_period_start IS NULL OR
     p_period_start <> date_trunc('month', p_period_start)::date OR
     p_idempotency_key IS NULL OR
     p_request_fingerprint IS NULL OR p_request_fingerprint !~ '^[0-9a-f]{64}$' OR
     p_monthly_limit IS NULL OR p_monthly_limit NOT BETWEEN 0 AND 9223372036854775807::bigint THEN
    RETURN QUERY SELECT 'invalid_request'::text, 'exhausted'::text,
      v_current_period, NULL::bigint;
    RETURN;
  END IF;

  -- Serialize identical idempotency keys across periods before reading the row.
  -- Hash collisions only serialize unrelated requests; they cannot merge records.
  PERFORM pg_advisory_xact_lock(hashtextextended(p_idempotency_key::text, 0));
  SELECT * INTO v_existing
    FROM private.deployment_message_reservations
    WHERE idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing.request_fingerprint <> p_request_fingerprint THEN
      RETURN QUERY SELECT 'conflict'::text, v_existing.reservation_outcome,
        v_existing.period_start, v_existing.used_count;
    ELSE
      RETURN QUERY SELECT 'replayed'::text, v_existing.reservation_outcome,
        v_existing.period_start, v_existing.used_count;
    END IF;
    RETURN;
  END IF;

  -- Opportunistic cleanup is bounded and sampled; explicit maintenance calls
  -- may invoke the same service-role-only cleanup RPC more frequently.
  IF random() < 1.0 / 64.0 THEN
    PERFORM private.cleanup_deployment_enforcement_batch();
  END IF;

  -- Retries above retain their original period across UTC rollover. New
  -- reservations may only target the currently active UTC month.
  IF p_period_start <> v_current_period THEN
    RETURN QUERY SELECT 'invalid_request'::text, 'exhausted'::text,
      v_current_period, NULL::bigint;
    RETURN;
  END IF;

  INSERT INTO private.deployment_monthly_usage (period_start, used_count)
    VALUES (p_period_start, 0) ON CONFLICT (period_start) DO NOTHING;
  SELECT monthly.used_count INTO v_used
    FROM private.deployment_monthly_usage AS monthly
    WHERE monthly.period_start = p_period_start
    FOR UPDATE;

  IF v_used >= p_monthly_limit THEN
    INSERT INTO private.deployment_message_reservations
      (idempotency_key, request_fingerprint, period_start, reservation_outcome, used_count)
    VALUES (p_idempotency_key, p_request_fingerprint, p_period_start, 'exhausted', NULL);
    RETURN QUERY SELECT 'exhausted'::text, 'exhausted'::text, p_period_start, NULL::bigint;
    RETURN;
  END IF;

  UPDATE private.deployment_monthly_usage AS monthly
    SET used_count = monthly.used_count + 1
    WHERE monthly.period_start = p_period_start
    RETURNING monthly.used_count INTO v_used;
  INSERT INTO private.deployment_message_reservations
    (idempotency_key, request_fingerprint, period_start, reservation_outcome, used_count)
  VALUES (p_idempotency_key, p_request_fingerprint, p_period_start, 'reserved', v_used);
  RETURN QUERY SELECT 'reserved'::text, 'reserved'::text, p_period_start, v_used;
EXCEPTION WHEN OTHERS THEN
  -- Do not return SQLSTATE or error text; storage details are server-private.
  RETURN QUERY SELECT 'storage_failure'::text, 'exhausted'::text,
    v_current_period, NULL::bigint;
END
$function$;
ALTER FUNCTION public.reserve_deployment_message(date, uuid, text, bigint, boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.reserve_deployment_message(date, uuid, text, bigint, boolean)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.reserve_deployment_message(date, uuid, text, bigint, boolean)
  TO service_role;
