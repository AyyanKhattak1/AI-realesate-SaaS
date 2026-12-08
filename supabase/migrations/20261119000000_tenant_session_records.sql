-- Persistent session bindings for each dedicated agency database.
-- Session rows deliberately contain no raw session token or signing secret.
-- Tenant identity is stored as a domain-separated SHA-256 binding rather than
-- an agency_id column, preserving the dedicated-database schema invariant.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE public.visitor_sessions (
  session_id UUID PRIMARY KEY,
  conversation_id UUID NOT NULL,
  tenant_binding_hash CHAR(64) NOT NULL CHECK (tenant_binding_hash ~ '^[0-9a-f]{64}$'),
  origin TEXT NOT NULL CHECK (length(origin) BETWEEN 8 AND 500 AND origin ~ '^https?://[^/]+$'),
  session_anchor_at TIMESTAMPTZ NOT NULL,
  absolute_expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ,
  CHECK (absolute_expires_at > session_anchor_at)
);

CREATE INDEX idx_visitor_sessions_tenant_active_expiry
  ON public.visitor_sessions (tenant_binding_hash, absolute_expires_at)
  WHERE revoked_at IS NULL;

ALTER TABLE public.visitor_sessions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.visitor_sessions FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.visitor_sessions TO service_role;
