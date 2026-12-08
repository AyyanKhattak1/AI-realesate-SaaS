-- Central Registry distributed fixed-window rate limiting.
-- Stores only a purpose-scoped HMAC digest; raw IPs, tenant IDs, session IDs,
-- embed tokens and session tokens are never written to this table.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE distributed_rate_limit_counters (
  scope TEXT NOT NULL CHECK (scope IN ('ip', 'tenant', 'session')),
  bucket_hash CHAR(64) NOT NULL CHECK (bucket_hash ~ '^[0-9a-f]{64}$'),
  window_seconds INTEGER NOT NULL CHECK (window_seconds BETWEEN 1 AND 86400),
  window_start TIMESTAMPTZ NOT NULL,
  request_count BIGINT NOT NULL CHECK (request_count > 0),
  PRIMARY KEY (scope, bucket_hash, window_seconds, window_start)
);

CREATE INDEX idx_distributed_rate_limit_expiry
  ON distributed_rate_limit_counters (window_start, window_seconds);

ALTER TABLE distributed_rate_limit_counters ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE distributed_rate_limit_counters FROM PUBLIC, anon, authenticated, service_role;

-- Fixed UTC-aligned windows use the database clock. The UPSERT serializes
-- concurrent updates to a bucket, and does not increment once the current
-- policy limit is reached. Expired buckets are pruned during each RPC call.
CREATE FUNCTION consume_distributed_rate_limit(
  p_scope TEXT,
  p_bucket_hash TEXT,
  p_limit INTEGER,
  p_window_seconds INTEGER
)
RETURNS TABLE (allowed BOOLEAN, current_count BIGINT, reset_at TIMESTAMPTZ)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_now TIMESTAMPTZ;
  v_window_start TIMESTAMPTZ;
  v_count BIGINT;
  v_allowed BOOLEAN;
BEGIN
  IF p_scope IS NULL OR p_scope NOT IN ('ip', 'tenant', 'session')
     OR p_bucket_hash IS NULL OR p_bucket_hash !~ '^[0-9a-f]{64}$'
     OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000000
     OR p_window_seconds IS NULL OR p_window_seconds NOT BETWEEN 1 AND 86400 THEN
    RAISE EXCEPTION 'Invalid rate limit request';
  END IF;

  v_now := clock_timestamp();
  v_window_start := to_timestamp(
    floor(extract(epoch FROM v_now) / p_window_seconds) * p_window_seconds
  );

  -- Keep at most a short cleanup tail: no supported window exceeds 24 hours.
  DELETE FROM public.distributed_rate_limit_counters AS expired
  WHERE expired.window_start < v_now - INTERVAL '24 hours';

  INSERT INTO public.distributed_rate_limit_counters AS bucket
    (scope, bucket_hash, window_seconds, window_start, request_count)
  VALUES (p_scope, p_bucket_hash, p_window_seconds, v_window_start, 1)
  ON CONFLICT (scope, bucket_hash, window_seconds, window_start)
  DO UPDATE SET request_count = bucket.request_count + 1
    WHERE bucket.request_count < p_limit
  RETURNING bucket.request_count INTO v_count;

  IF v_count IS NOT NULL THEN
    v_allowed := TRUE;
  ELSE
    SELECT bucket.request_count INTO v_count
    FROM public.distributed_rate_limit_counters AS bucket
    WHERE bucket.scope = p_scope
      AND bucket.bucket_hash = p_bucket_hash
      AND bucket.window_seconds = p_window_seconds
      AND bucket.window_start = v_window_start;
    IF v_count IS NULL THEN
      RAISE EXCEPTION 'Rate limit counter unavailable';
    END IF;
    v_allowed := FALSE;
  END IF;

  RETURN QUERY SELECT v_allowed, v_count, v_window_start + p_window_seconds * INTERVAL '1 second';
END;
$$;

REVOKE ALL ON FUNCTION consume_distributed_rate_limit(TEXT, TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION consume_distributed_rate_limit(TEXT, TEXT, INTEGER, INTEGER) TO service_role;
