-- Central tenant registry only. Never add agency business records here.
-- Apply to the dedicated UqabAI Central Registry project, once, through Supabase CLI.
-- Supabase CLI owns transaction boundaries; do not embed BEGIN/COMMIT here.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
BEGIN
  IF current_setting('server_version_num')::integer < 130000 THEN
    RAISE EXCEPTION 'Central registry requires PostgreSQL 13 or newer';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated')
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    RAISE EXCEPTION 'Expected Supabase roles anon, authenticated, and service_role are missing';
  END IF;
END $$;

CREATE TABLE agencies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug TEXT NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+([a-z0-9-]*[a-z0-9])?$'),
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 255),
  status TEXT NOT NULL DEFAULT 'pending_setup'
    CHECK (status IN ('pending_setup','active','suspended','revoked')),
  timezone TEXT NOT NULL,
  rate_limit_rpm INTEGER NOT NULL DEFAULT 60 CHECK (rate_limit_rpm > 0),
  monthly_message_quota BIGINT NOT NULL DEFAULT 0 CHECK (monthly_message_quota >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  activated_at TIMESTAMPTZ,
  suspended_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
);

CREATE TABLE agency_verified_domains (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id UUID NOT NULL REFERENCES agencies(id) ON DELETE RESTRICT,
  domain TEXT NOT NULL CHECK (domain = lower(domain) AND domain !~ '[:/]' AND domain !~ '[[:space:]]'),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','verified','revoked')),
  verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (agency_id, domain),
  UNIQUE (domain),
  CHECK ((status = 'verified') = (verified_at IS NOT NULL))
);

-- Only a SHA-256 hex digest is stored. Raw embed tokens are minted once by
-- server-side onboarding code, shown once to the operator, and never persisted.
CREATE TABLE agency_embed_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id UUID NOT NULL REFERENCES agencies(id) ON DELETE RESTRICT,
  token_hash CHAR(64) NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  CHECK ((status = 'revoked') = (revoked_at IS NOT NULL))
);
CREATE INDEX idx_agency_embed_token_lookup ON agency_embed_tokens(token_hash) WHERE status='active';

CREATE TABLE agency_database_routes (
  agency_id UUID PRIMARY KEY REFERENCES agencies(id) ON DELETE RESTRICT,
  database_id TEXT NOT NULL UNIQUE,
  project_url TEXT NOT NULL CHECK (project_url ~ '^https://[^/]+$'),
  database_host TEXT NOT NULL,
  database_port INTEGER NOT NULL DEFAULT 5432 CHECK (database_port = 5432),
  database_name TEXT NOT NULL,
  database_user TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','disabled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  activated_at TIMESTAMPTZ
);

-- Separate AEAD records ensure keys/passwords cannot be accidentally confused.
-- AES-GCM ciphertext, 96-bit nonce and 128-bit tag are stored; AAD must bind
-- agency id + credential type + record version + encryption key version.
CREATE TABLE agency_database_credentials (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id UUID NOT NULL REFERENCES agencies(id) ON DELETE RESTRICT,
  credential_type TEXT NOT NULL CHECK (credential_type IN ('supabase_service_role_key','postgres_password')),
  record_version INTEGER NOT NULL CHECK (record_version > 0),
  encryption_key_version TEXT NOT NULL CHECK (length(encryption_key_version) BETWEEN 1 AND 64),
  ciphertext BYTEA NOT NULL CHECK (octet_length(ciphertext) > 0),
  nonce BYTEA NOT NULL CHECK (octet_length(nonce) = 12),
  authentication_tag BYTEA NOT NULL CHECK (octet_length(authentication_tag) = 16),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  activated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ,
  UNIQUE (agency_id, credential_type, record_version)
);
CREATE UNIQUE INDEX uq_agency_active_credential
  ON agency_database_credentials(agency_id, credential_type) WHERE revoked_at IS NULL;

CREATE TABLE agency_monthly_usage (
  agency_id UUID NOT NULL REFERENCES agencies(id) ON DELETE RESTRICT,
  period_start DATE NOT NULL CHECK (EXTRACT(DAY FROM period_start) = 1),
  messages_used BIGINT NOT NULL DEFAULT 0 CHECK (messages_used >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (agency_id, period_start)
);

-- Atomic monthly quota reservation; avoid treating a cached resolver snapshot as enforcement.
CREATE FUNCTION reserve_agency_message(p_agency_id UUID, p_period_start DATE)
RETURNS BIGINT
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE v_used BIGINT;
BEGIN
  IF EXTRACT(DAY FROM p_period_start) <> 1 THEN RAISE EXCEPTION 'period_start must be first of month'; END IF;
  PERFORM 1 FROM agencies WHERE id=p_agency_id AND status='active' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Agency unavailable'; END IF;
  INSERT INTO agency_monthly_usage(agency_id,period_start,messages_used)
    SELECT id,p_period_start,1 FROM agencies
      WHERE id=p_agency_id AND monthly_message_quota > 0
    ON CONFLICT(agency_id,period_start) DO UPDATE
      SET messages_used=agency_monthly_usage.messages_used+1,updated_at=NOW()
      WHERE agency_monthly_usage.messages_used < (SELECT monthly_message_quota FROM agencies WHERE id=p_agency_id)
    RETURNING messages_used INTO v_used;
  IF v_used IS NULL THEN RAISE EXCEPTION 'Agency message quota exceeded'; END IF;
  RETURN v_used;
END;
$$;

CREATE TABLE registry_audit_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id UUID REFERENCES agencies(id) ON DELETE RESTRICT,
  event_type TEXT NOT NULL CHECK (event_type IN ('agency_created','agency_status_changed','domain_changed','token_rotated','route_changed','credential_rotated','quota_changed')),
  actor TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_registry_audit_agency_created ON registry_audit_events(agency_id,created_at DESC);

CREATE FUNCTION update_registry_timestamp()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION update_registry_timestamp() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER trg_agencies_updated_at BEFORE UPDATE ON agencies
  FOR EACH ROW EXECUTE FUNCTION update_registry_timestamp();
CREATE TRIGGER trg_agency_domains_updated_at BEFORE UPDATE ON agency_verified_domains
  FOR EACH ROW EXECUTE FUNCTION update_registry_timestamp();
CREATE TRIGGER trg_agency_routes_updated_at BEFORE UPDATE ON agency_database_routes
  FOR EACH ROW EXECUTE FUNCTION update_registry_timestamp();
CREATE TRIGGER trg_agency_usage_updated_at BEFORE UPDATE ON agency_monthly_usage
  FOR EACH ROW EXECUTE FUNCTION update_registry_timestamp();

ALTER TABLE agencies ENABLE ROW LEVEL SECURITY;
ALTER TABLE agency_verified_domains ENABLE ROW LEVEL SECURITY;
ALTER TABLE agency_embed_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE agency_database_routes ENABLE ROW LEVEL SECURITY;
ALTER TABLE agency_database_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE agency_monthly_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE registry_audit_events ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE agencies, agency_verified_domains, agency_embed_tokens,
  agency_database_routes, agency_database_credentials, agency_monthly_usage,
  registry_audit_events FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE agencies, agency_verified_domains,
  agency_embed_tokens, agency_database_routes, agency_database_credentials,
  agency_monthly_usage TO service_role;
GRANT SELECT, INSERT ON TABLE registry_audit_events TO service_role;
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE registry_audit_events FROM service_role;
REVOKE ALL ON FUNCTION reserve_agency_message(UUID, DATE) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION reserve_agency_message(UUID, DATE) TO service_role;

