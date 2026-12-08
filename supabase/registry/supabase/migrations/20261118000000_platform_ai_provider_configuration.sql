-- Global UqabAI platform AI provider configuration and encrypted credentials.
-- This belongs to the Central Registry; it contains no agency business data.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE platform_ai_provider_credentials (
  credential_id UUID NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  provider_id TEXT NOT NULL
    CHECK (provider_id IN ('openai', 'anthropic', 'openrouter', 'perplexity')),
  credential_version INTEGER NOT NULL CHECK (credential_version > 0),
  encrypted_payload TEXT NOT NULL CHECK (length(encrypted_payload) > 0),
  encryption_key_version TEXT NOT NULL
    CHECK (length(trim(encryption_key_version)) BETWEEN 1 AND 64),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ,
  revoked_by UUID,
  revocation_reason TEXT CHECK (revocation_reason IS NULL OR length(revocation_reason) <= 500),
  PRIMARY KEY (provider_id, credential_version),
  UNIQUE (provider_id, credential_id, credential_version),
  CHECK ((revoked_at IS NULL) = (revoked_by IS NULL)),
  CHECK ((revoked_at IS NULL) = (revocation_reason IS NULL))
);

CREATE INDEX idx_platform_ai_credentials_active
  ON platform_ai_provider_credentials(provider_id, credential_version DESC)
  WHERE revoked_at IS NULL;

CREATE TABLE platform_ai_configuration (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton IS TRUE),
  active_provider TEXT,
  active_model TEXT,
  provider_options JSONB NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(provider_options) = 'object'),
  active_credential_id UUID,
  active_credential_version INTEGER,
  configuration_version BIGINT NOT NULL DEFAULT 0 CHECK (configuration_version >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by UUID,
  CHECK (
    (active_provider IS NULL AND active_model IS NULL AND active_credential_id IS NULL
      AND active_credential_version IS NULL)
    OR
    (active_provider IS NOT NULL
      AND active_provider IN ('openai', 'anthropic', 'openrouter', 'perplexity')
      AND active_model IS NOT NULL AND length(trim(active_model)) BETWEEN 1 AND 200
      AND active_credential_id IS NOT NULL AND active_credential_version IS NOT NULL AND updated_by IS NOT NULL)
  ),
  FOREIGN KEY (active_provider, active_credential_id, active_credential_version)
    REFERENCES platform_ai_provider_credentials(provider_id, credential_id, credential_version)
    ON UPDATE RESTRICT ON DELETE RESTRICT
);

-- A single unconfigured row establishes the global singleton. Its boolean PK
-- prevents a second logical configuration from being inserted.
INSERT INTO platform_ai_configuration (singleton) VALUES (TRUE);

-- Optimistic version check serializes activation and rejects stale writers.
-- The referenced credential must exist and must not be revoked at activation time.
CREATE FUNCTION activate_platform_ai_provider(
  p_expected_version BIGINT,
  p_provider_id TEXT,
  p_model TEXT,
  p_provider_options JSONB,
  p_credential_id UUID,
  p_credential_version INTEGER,
  p_updated_by UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_new_version BIGINT;
  v_current_version BIGINT;
BEGIN
  IF p_provider_id IS NULL OR p_provider_id NOT IN ('openai', 'anthropic', 'openrouter', 'perplexity')
     OR p_model IS NULL OR length(trim(p_model)) NOT BETWEEN 1 AND 200
     OR p_provider_options IS NULL OR jsonb_typeof(p_provider_options) <> 'object'
     OR p_credential_id IS NULL OR p_credential_version IS NULL OR p_updated_by IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'invalid_configuration');
  END IF;

  SELECT configuration_version INTO v_current_version
    FROM platform_ai_configuration
   WHERE singleton IS TRUE
   FOR UPDATE;
  IF v_current_version IS NULL OR v_current_version <> p_expected_version THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'version_conflict');
  END IF;

  PERFORM 1 FROM platform_ai_provider_credentials
   WHERE provider_id = p_provider_id
     AND credential_id = p_credential_id
     AND credential_version = p_credential_version
     AND revoked_at IS NULL;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'credential_unavailable');
  END IF;

  UPDATE platform_ai_configuration
     SET active_provider = p_provider_id,
         active_model = trim(p_model),
         provider_options = p_provider_options,
         active_credential_id = p_credential_id,
         active_credential_version = p_credential_version,
         configuration_version = configuration_version + 1,
         updated_at = NOW(),
         updated_by = p_updated_by
   WHERE singleton IS TRUE
     AND configuration_version = p_expected_version
  RETURNING configuration_version INTO v_new_version;

  IF v_new_version IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'version_conflict');
  END IF;
  RETURN jsonb_build_object('ok', TRUE, 'version', v_new_version);
END;
$$;

-- Revocation is serialized with activation through the singleton row lock.
CREATE FUNCTION revoke_platform_ai_provider_credential(
  p_provider_id TEXT,
  p_credential_version INTEGER,
  p_revoked_by UUID,
  p_reason TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_active_provider TEXT;
  v_active_credential_id UUID;
  v_active_version INTEGER;
BEGIN
  IF p_provider_id IS NULL OR p_provider_id NOT IN ('openai', 'anthropic', 'openrouter', 'perplexity')
     OR p_credential_version IS NULL OR p_revoked_by IS NULL
     OR p_reason IS NULL OR length(p_reason) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'Invalid platform AI credential revocation';
  END IF;

  SELECT active_provider, active_credential_id, active_credential_version
    INTO v_active_provider, v_active_credential_id, v_active_version
    FROM platform_ai_configuration
   WHERE singleton IS TRUE
   FOR UPDATE;
  IF v_active_provider = p_provider_id AND v_active_version = p_credential_version THEN
    RAISE EXCEPTION 'Cannot revoke the active platform AI credential';
  END IF;

  UPDATE platform_ai_provider_credentials
     SET revoked_at = NOW(), revoked_by = p_revoked_by, revocation_reason = p_reason
   WHERE provider_id = p_provider_id
     AND credential_version = p_credential_version
     AND revoked_at IS NULL;
  RETURN FOUND;
END;
$$;

ALTER TABLE platform_ai_provider_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_ai_configuration ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE platform_ai_provider_credentials, platform_ai_configuration
  FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON TABLE platform_ai_provider_credentials TO service_role;
GRANT SELECT ON TABLE platform_ai_configuration TO service_role;
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE platform_ai_provider_credentials,
  platform_ai_configuration FROM service_role;
REVOKE ALL ON FUNCTION activate_platform_ai_provider(BIGINT, TEXT, TEXT, JSONB, UUID, INTEGER, UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION activate_platform_ai_provider(BIGINT, TEXT, TEXT, JSONB, UUID, INTEGER, UUID)
  TO service_role;
REVOKE ALL ON FUNCTION revoke_platform_ai_provider_credential(TEXT, INTEGER, UUID, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION revoke_platform_ai_provider_credential(TEXT, INTEGER, UUID, TEXT)
  TO service_role;
