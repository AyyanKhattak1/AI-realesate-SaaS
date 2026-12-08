-- Durable, same-origin Demo Agency session initialization and conversation creation.
-- Apply after 20261112000000_conversation_turn_reservation_claim.sql.
-- Supabase CLI owns transaction boundaries; do not embed BEGIN/COMMIT here.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
DECLARE
  v_executor pg_catalog.pg_roles%ROWTYPE;
  v_migration pg_catalog.pg_roles%ROWTYPE;
  v_membership_count INTEGER;
BEGIN
  IF to_regclass('public.conversations') IS NULL THEN
    RAISE EXCEPTION 'Required table public.conversations is missing';
  END IF;
  IF to_regprocedure('public.reserve_conversation_turn_v2(uuid,uuid,text)') IS NULL THEN
    RAISE EXCEPTION 'Conversation reservation migration 120 must be applied first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'service_role') THEN
    RAISE EXCEPTION 'Required Supabase role service_role is missing';
  END IF;

  SELECT * INTO v_executor
  FROM pg_catalog.pg_roles
  WHERE rolname = 'conversation_turn_executor';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Required role conversation_turn_executor is missing';
  END IF;
  IF v_executor.rolsuper OR v_executor.rolcanlogin OR v_executor.rolinherit
     OR v_executor.rolcreatedb OR v_executor.rolcreaterole
     OR v_executor.rolreplication OR v_executor.rolbypassrls THEN
    RAISE EXCEPTION 'conversation_turn_executor has unsafe role attributes';
  END IF;
  IF NOT has_schema_privilege('conversation_turn_executor', 'public', 'USAGE') THEN
    RAISE EXCEPTION 'conversation_turn_executor lacks required USAGE on schema public';
  END IF;
  IF has_schema_privilege('conversation_turn_executor', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'conversation_turn_executor unexpectedly retains CREATE before this migration';
  END IF;

  SELECT * INTO v_migration
  FROM pg_catalog.pg_roles
  WHERE rolname = current_user;
  IF NOT FOUND OR (NOT v_migration.rolsuper AND NOT v_migration.rolcreaterole) THEN
    RAISE EXCEPTION 'Migration role must be a superuser or have CREATEROLE';
  END IF;
  IF current_user = 'conversation_turn_executor' THEN
    RAISE EXCEPTION 'Migration role cannot be conversation_turn_executor';
  END IF;

  SELECT count(*) INTO v_membership_count
  FROM pg_catalog.pg_auth_members
  WHERE roleid = v_executor.oid OR member = v_executor.oid;
  IF v_migration.rolsuper THEN
    IF v_membership_count <> 0 THEN
      RAISE EXCEPTION 'Unexpected conversation_turn_executor memberships for a superuser migration';
    END IF;
  ELSIF NOT v_migration.rolcreaterole OR v_membership_count <> 1 OR NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles member_role ON member_role.oid = m.member
    JOIN pg_catalog.pg_roles granted_role ON granted_role.oid = m.roleid
    JOIN pg_catalog.pg_roles bootstrap_role ON bootstrap_role.oid = m.grantor
    WHERE m.member = v_migration.oid
      AND m.roleid = v_executor.oid
      AND m.grantor = 10::OID
      AND member_role.rolname = current_user
      AND member_role.rolcreaterole
      AND NOT member_role.rolsuper
      AND granted_role.rolname = 'conversation_turn_executor'
      AND bootstrap_role.rolsuper
      AND m.admin_option
      AND NOT m.inherit_option
      AND NOT m.set_option
  ) THEN
    RAISE EXCEPTION 'conversation_turn_executor has unexpected role memberships';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_index i ON i.indrelid = a.attrelid
    WHERE a.attrelid = 'public.conversations'::regclass
      AND a.attname = 'session_id'
      AND a.atttypid = 'text'::regtype
      AND a.attnotnull
      AND a.attnum > 0
      AND NOT a.attisdropped
      AND i.indisunique
      AND i.indisvalid
      AND i.indnkeyatts = 1
      AND i.indkey[0] = a.attnum
  ) THEN
    RAISE EXCEPTION 'conversations.session_id must be a non-null TEXT column with a single-column unique index';
  END IF;
END
$$;

CREATE TABLE public.session_initialization_requests (
  secret_hash BYTEA PRIMARY KEY
    CHECK (octet_length(secret_hash) = 32),
  session_id UUID UNIQUE,
  origin TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  purge_after TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'expired')),
  CONSTRAINT session_initialization_exact_validity CHECK (
    expires_at = created_at + INTERVAL '15 minutes'
    AND purge_after = expires_at + INTERVAL '7 days'
  ),
  CONSTRAINT session_initialization_state_consistency CHECK (
    (status = 'active' AND session_id IS NOT NULL AND origin IS NOT NULL)
    OR (status = 'expired' AND session_id IS NULL AND origin IS NULL)
  ),
  CONSTRAINT session_initialization_origin_canonical CHECK (
    origin IS NULL OR (
      origin = btrim(origin)
      AND origin = lower(origin)
      AND char_length(origin) BETWEEN 8 AND 500
      AND origin ~ '^https?://([a-z0-9]([a-z0-9.-]*[a-z0-9])?|\[[0-9a-f:]+\])(:[0-9]{1,5})?$'
    )
  )
);

CREATE INDEX idx_session_initialization_active_expiry
  ON public.session_initialization_requests(expires_at)
  WHERE status = 'active';
CREATE INDEX idx_session_initialization_tombstone_purge
  ON public.session_initialization_requests(purge_after)
  WHERE status = 'expired';

ALTER TABLE public.session_initialization_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.session_initialization_requests
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.session_initialization_requests
  TO conversation_turn_executor;
CREATE POLICY conversation_executor_manages_session_initializations
  ON public.session_initialization_requests FOR ALL TO conversation_turn_executor
  USING (TRUE) WITH CHECK (TRUE);

-- Conversation creation is procedure-only for the application service role.
REVOKE INSERT ON TABLE public.conversations FROM service_role;
DO $$
DECLARE
  v_columns TEXT;
BEGIN
  SELECT string_agg(format('%I', a.attname), ', ' ORDER BY a.attnum)
  INTO v_columns
  FROM pg_catalog.pg_attribute a
  WHERE a.attrelid = 'public.conversations'::regclass
    AND a.attnum > 0
    AND NOT a.attisdropped;
  IF v_columns IS NULL THEN
    RAISE EXCEPTION 'Could not enumerate public.conversations columns for INSERT privilege cleanup';
  END IF;
  EXECUTE format(
    'REVOKE INSERT (%1$s) ON TABLE public.conversations FROM service_role',
    v_columns
  );
END
$$;
GRANT SELECT, INSERT ON TABLE public.conversations TO conversation_turn_executor;
CREATE POLICY conversation_executor_inserts_conversations
  ON public.conversations FOR INSERT TO conversation_turn_executor
  WITH CHECK (TRUE);

CREATE FUNCTION public.reserve_demo_session_initialization(
  p_secret_hash BYTEA,
  p_origin TEXT
)
RETURNS TABLE (
  result TEXT,
  session_id UUID,
  session_started_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_now TIMESTAMPTZ := clock_timestamp();
  v_request public.session_initialization_requests%ROWTYPE;
  v_session_id UUID;
  v_created_at TIMESTAMPTZ;
  v_expires_at TIMESTAMPTZ;
  v_attempt INTEGER;
BEGIN
  IF p_secret_hash IS NULL OR octet_length(p_secret_hash) <> 32 THEN
    RAISE EXCEPTION 'Session initialization secret hash is invalid';
  END IF;
  IF p_origin IS NULL
     OR p_origin <> btrim(p_origin)
     OR p_origin <> lower(p_origin)
     OR char_length(p_origin) NOT BETWEEN 8 AND 500
     OR p_origin !~ '^https?://([a-z0-9]([a-z0-9.-]*[a-z0-9])?|\[[0-9a-f:]+\])(:[0-9]{1,5})?$' THEN
    RAISE EXCEPTION 'Session initialization origin is invalid';
  END IF;

  FOR v_attempt IN 1..3 LOOP
    INSERT INTO public.session_initialization_requests AS inserted (
      secret_hash, session_id, origin, created_at, expires_at, purge_after, status
    )
    VALUES (
      p_secret_hash,
      pg_catalog.gen_random_uuid(),
      p_origin,
      v_now,
      v_now + INTERVAL '15 minutes',
      v_now + INTERVAL '15 minutes' + INTERVAL '7 days',
      'active'
    )
    ON CONFLICT (secret_hash) DO NOTHING
    RETURNING inserted.session_id, inserted.created_at, inserted.expires_at
    INTO v_session_id, v_created_at, v_expires_at;

    IF FOUND THEN
      RETURN QUERY SELECT 'created'::TEXT, v_session_id, v_created_at, v_expires_at;
      RETURN;
    END IF;

    SELECT r.* INTO v_request
    FROM public.session_initialization_requests AS r
    WHERE r.secret_hash = p_secret_hash
    FOR UPDATE;
    IF NOT FOUND THEN
      -- A concurrent cleanup removed a tombstone after ON CONFLICT observed it.
      CONTINUE;
    END IF;

    IF v_request.status NOT IN ('active', 'expired') THEN
      RAISE EXCEPTION 'Session initialization record has an unexpected state';
    END IF;

    -- An active mapping is origin-bound. Reject a mismatch before changing
    -- expiry state or touching any other mapping.
    IF v_request.status = 'active'
       AND v_request.origin IS DISTINCT FROM p_origin THEN
      RETURN QUERY SELECT 'rejected'::TEXT, NULL::UUID, NULL::TIMESTAMPTZ, v_request.expires_at;
      RETURN;
    END IF;

    IF v_request.status = 'expired' OR v_request.expires_at <= v_now THEN
      IF v_request.purge_after <= v_now THEN
        DELETE FROM public.session_initialization_requests AS r
        WHERE r.secret_hash = p_secret_hash;
        CONTINUE;
      END IF;

      IF v_request.status = 'active' THEN
        UPDATE public.session_initialization_requests AS r
        SET status = 'expired', session_id = NULL, origin = NULL
        WHERE r.secret_hash = p_secret_hash;
      END IF;
      RETURN QUERY SELECT 'expired'::TEXT, NULL::UUID, NULL::TIMESTAMPTZ, v_request.expires_at;
      RETURN;
    END IF;

    IF v_request.session_id IS NULL OR v_request.created_at IS NULL THEN
      RAISE EXCEPTION 'Active session initialization record is incomplete';
    END IF;
    RETURN QUERY SELECT 'replayed'::TEXT, v_request.session_id, v_request.created_at, v_request.expires_at;
    RETURN;
  END LOOP;

  RAISE EXCEPTION 'Session initialization reservation could not be resolved safely';
END
$$;

-- Maintenance is an explicit, service-role-only RPC rather than a side effect
-- of reservation. Each invocation locks and changes at most 100 rows per phase.
CREATE FUNCTION public.cleanup_expired_demo_session_initializations()
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_now TIMESTAMPTZ := clock_timestamp();
BEGIN
  WITH expired_batch AS (
    SELECT r.secret_hash
    FROM public.session_initialization_requests AS r
    WHERE r.status = 'active' AND r.expires_at <= v_now
    ORDER BY r.expires_at
    LIMIT 100
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.session_initialization_requests AS r
  SET status = 'expired', session_id = NULL, origin = NULL
  FROM expired_batch AS e
  WHERE r.secret_hash = e.secret_hash;

  WITH purge_batch AS (
    SELECT r.secret_hash
    FROM public.session_initialization_requests AS r
    WHERE r.status = 'expired' AND r.purge_after <= v_now
    ORDER BY r.purge_after
    LIMIT 100
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM public.session_initialization_requests AS r
  USING purge_batch AS p
  WHERE r.secret_hash = p.secret_hash;
END
$$;

CREATE FUNCTION public.create_demo_conversation_for_session(
  p_session_id UUID
)
RETURNS TABLE (
  conversation_id UUID,
  session_id UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_conversation_id UUID;
BEGIN
  IF p_session_id IS NULL
     OR p_session_id::TEXT !~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'Conversation session identity is invalid';
  END IF;

  PERFORM 1
  FROM public.session_initialization_requests AS r
  WHERE r.session_id = p_session_id
    AND r.status = 'active'
    AND r.expires_at > clock_timestamp()
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Active session initialization binding does not exist';
  END IF;

  INSERT INTO public.conversations AS inserted (session_id)
  VALUES (p_session_id::TEXT)
  ON CONFLICT (session_id) DO NOTHING
  RETURNING inserted.id INTO v_conversation_id;

  IF v_conversation_id IS NULL THEN
    SELECT c.id INTO v_conversation_id
    FROM public.conversations AS c
    WHERE c.session_id = p_session_id::TEXT;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Conversation session binding could not be read';
    END IF;
  END IF;

  RETURN QUERY SELECT v_conversation_id, p_session_id;
END
$$;

-- Apply the caller ACL before changing ownership, as in the existing executor migrations.
REVOKE ALL ON FUNCTION public.reserve_demo_session_initialization(BYTEA, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_demo_session_initialization(BYTEA, TEXT)
  TO service_role;
REVOKE ALL ON FUNCTION public.create_demo_conversation_for_session(UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_demo_conversation_for_session(UUID)
  TO service_role;
REVOKE ALL ON FUNCTION public.cleanup_expired_demo_session_initializations()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_demo_session_initializations()
  TO service_role;

GRANT CREATE ON SCHEMA public TO conversation_turn_executor;
DO $$
DECLARE
  v_migration_role NAME := current_user;
  v_migration_is_superuser BOOLEAN;
BEGIN
  SELECT r.rolsuper INTO v_migration_is_superuser
  FROM pg_catalog.pg_roles AS r
  WHERE r.rolname = v_migration_role;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Migration role does not exist';
  END IF;

  IF NOT v_migration_is_superuser THEN
    EXECUTE format(
      'GRANT conversation_turn_executor TO %1$I WITH ADMIN FALSE, INHERIT FALSE, SET TRUE GRANTED BY %1$I',
      v_migration_role
    );
  END IF;
  EXECUTE 'ALTER FUNCTION public.reserve_demo_session_initialization(BYTEA, TEXT) OWNER TO conversation_turn_executor';
  EXECUTE 'ALTER FUNCTION public.cleanup_expired_demo_session_initializations() OWNER TO conversation_turn_executor';
  EXECUTE 'ALTER FUNCTION public.create_demo_conversation_for_session(UUID) OWNER TO conversation_turn_executor';
  IF NOT v_migration_is_superuser THEN
    EXECUTE format(
      'REVOKE conversation_turn_executor FROM %1$I GRANTED BY %1$I',
      v_migration_role
    );
  END IF;
END
$$;
REVOKE CREATE ON SCHEMA public FROM conversation_turn_executor;

DO $$
DECLARE
  v_executor OID;
  v_migration pg_catalog.pg_roles%ROWTYPE;
  v_membership_count INTEGER;
  v_function RECORD;
  v_proc_oid OID;
BEGIN
  SELECT oid INTO v_executor
  FROM pg_catalog.pg_roles
  WHERE rolname = 'conversation_turn_executor';
  SELECT * INTO v_migration
  FROM pg_catalog.pg_roles
  WHERE rolname = current_user;

  SELECT count(*) INTO v_membership_count
  FROM pg_catalog.pg_auth_members
  WHERE roleid = v_executor OR member = v_executor;
  IF v_migration.rolsuper THEN
    IF v_membership_count <> 0 THEN
      RAISE EXCEPTION 'Migration left an unexpected executor membership';
    END IF;
  ELSIF v_membership_count <> 1 OR NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles member_role ON member_role.oid = m.member
    JOIN pg_catalog.pg_roles granted_role ON granted_role.oid = m.roleid
    JOIN pg_catalog.pg_roles bootstrap_role ON bootstrap_role.oid = m.grantor
    WHERE m.member = v_migration.oid
      AND m.roleid = v_executor
      AND m.grantor = 10::OID
      AND member_role.rolname = current_user
      AND member_role.rolcreaterole
      AND NOT member_role.rolsuper
      AND granted_role.rolname = 'conversation_turn_executor'
      AND bootstrap_role.rolsuper
      AND m.admin_option
      AND NOT m.inherit_option
      AND NOT m.set_option
  ) THEN
    RAISE EXCEPTION 'Temporary executor membership was not cleaned up or bootstrap membership changed';
  END IF;

  IF has_schema_privilege('conversation_turn_executor', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'conversation_turn_executor retained CREATE on schema public';
  END IF;
  IF NOT has_schema_privilege('conversation_turn_executor', 'public', 'USAGE') THEN
    RAISE EXCEPTION 'conversation_turn_executor lost USAGE on schema public';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    WHERE c.oid = 'public.session_initialization_requests'::regclass
      AND c.relrowsecurity
  ) THEN
    RAISE EXCEPTION 'Initialization table RLS is not enabled';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_policy p
    WHERE p.polrelid = 'public.session_initialization_requests'::regclass
      AND p.polname = 'conversation_executor_manages_session_initializations'
      AND p.polcmd = '*'
      AND p.polroles = ARRAY[v_executor]::OID[]
  ) THEN
    RAISE EXCEPTION 'Initialization table executor policy is missing or unexpected';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_policy p
    WHERE p.polrelid = 'public.conversations'::regclass
      AND p.polname = 'conversation_executor_inserts_conversations'
      AND p.polcmd = 'a'
      AND p.polroles = ARRAY[v_executor]::OID[]
  ) THEN
    RAISE EXCEPTION 'Conversation executor INSERT policy is missing or unexpected';
  END IF;

  IF has_table_privilege('service_role', 'public.session_initialization_requests', 'SELECT')
     OR has_table_privilege('service_role', 'public.session_initialization_requests', 'INSERT')
     OR has_table_privilege('service_role', 'public.session_initialization_requests', 'UPDATE')
     OR has_table_privilege('service_role', 'public.session_initialization_requests', 'DELETE')
     OR has_table_privilege('service_role', 'public.session_initialization_requests', 'TRUNCATE')
     OR has_any_column_privilege('service_role', 'public.session_initialization_requests', 'SELECT')
     OR has_any_column_privilege('service_role', 'public.session_initialization_requests', 'INSERT')
     OR has_any_column_privilege('service_role', 'public.session_initialization_requests', 'UPDATE') THEN
    RAISE EXCEPTION 'service_role retains direct access to initialization records';
  END IF;
  IF has_table_privilege('service_role', 'public.conversations', 'INSERT')
     OR has_any_column_privilege('service_role', 'public.conversations', 'INSERT') THEN
    RAISE EXCEPTION 'service_role retains direct conversation INSERT privilege';
  END IF;
  IF NOT has_table_privilege('conversation_turn_executor', 'public.session_initialization_requests', 'SELECT')
     OR NOT has_table_privilege('conversation_turn_executor', 'public.session_initialization_requests', 'INSERT')
     OR NOT has_table_privilege('conversation_turn_executor', 'public.session_initialization_requests', 'UPDATE')
     OR NOT has_table_privilege('conversation_turn_executor', 'public.session_initialization_requests', 'DELETE')
     OR has_table_privilege('conversation_turn_executor', 'public.session_initialization_requests', 'TRUNCATE')
     OR NOT has_table_privilege('conversation_turn_executor', 'public.conversations', 'INSERT')
      OR NOT has_table_privilege('conversation_turn_executor', 'public.conversations', 'SELECT')
      OR has_table_privilege('conversation_turn_executor', 'public.conversations', 'UPDATE')
      OR has_any_column_privilege('conversation_turn_executor', 'public.conversations', 'UPDATE')
      OR has_table_privilege('conversation_turn_executor', 'public.conversations', 'DELETE')
      OR has_table_privilege('conversation_turn_executor', 'public.conversations', 'TRUNCATE')
      OR has_table_privilege('conversation_turn_executor', 'public.conversations', 'REFERENCES')
      OR has_table_privilege('conversation_turn_executor', 'public.conversations', 'TRIGGER') THEN
    RAISE EXCEPTION 'conversation_turn_executor has unexpected table privileges';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class c
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))
    ) acl
    WHERE c.oid = 'public.session_initialization_requests'::regclass
      AND acl.grantee IN (0, 'anon'::regrole::OID, 'authenticated'::regrole::OID, 'service_role'::regrole::OID)
  ) THEN
    RAISE EXCEPTION 'A public or application role has initialization-table privileges';
  END IF;

  FOR v_function IN
    SELECT * FROM (VALUES
      ('public.reserve_demo_session_initialization(bytea,text)', 'reserve_demo_session_initialization'),
      ('public.cleanup_expired_demo_session_initializations()', 'cleanup_expired_demo_session_initializations'),
      ('public.create_demo_conversation_for_session(uuid)', 'create_demo_conversation_for_session')
    ) AS expected(signature, function_name)
  LOOP
    v_proc_oid := to_regprocedure(v_function.signature);
    IF v_proc_oid IS NULL OR NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_roles owner_role ON owner_role.oid = p.proowner
      WHERE p.oid = v_proc_oid
        AND p.prosecdef
        AND owner_role.rolname = 'conversation_turn_executor'
        AND p.proconfig IS NOT DISTINCT FROM ARRAY['search_path=pg_catalog, public']::TEXT[]
    ) THEN
      RAISE EXCEPTION 'Function % has unexpected ownership or security configuration', v_function.signature;
    END IF;
    IF NOT has_function_privilege('service_role', v_proc_oid, 'EXECUTE')
       OR has_function_privilege('anon', v_proc_oid, 'EXECUTE')
       OR has_function_privilege('authenticated', v_proc_oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'Function % has unexpected EXECUTE privileges', v_function.signature;
    END IF;
    IF EXISTS (
      SELECT 1
      FROM pg_catalog.pg_proc p
      CROSS JOIN LATERAL pg_catalog.aclexplode(
        COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))
      ) acl
      WHERE p.oid = v_proc_oid
        AND acl.privilege_type = 'EXECUTE'
        AND acl.grantee NOT IN (p.proowner, 'service_role'::regrole::OID)
    ) OR EXISTS (
      SELECT 1
      FROM pg_catalog.pg_proc p
      CROSS JOIN LATERAL pg_catalog.aclexplode(
        COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))
      ) acl
      WHERE p.oid = v_proc_oid
        AND acl.grantee = 'service_role'::regrole::OID
        AND acl.privilege_type = 'EXECUTE'
        AND acl.is_grantable
    ) THEN
      RAISE EXCEPTION 'Function % has an unexpected EXECUTE ACL', v_function.signature;
    END IF;
  END LOOP;
END
$$;
