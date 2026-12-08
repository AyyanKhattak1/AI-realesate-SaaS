-- Run only against a disposable database after all five agency migrations.
-- Requires a migration-owner/postgres connection so the test can create
-- temporary fault-injection triggers and SET ROLE to service_role.
BEGIN;
SET LOCAL TIME ZONE 'UTC';

INSERT INTO public.agency_settings (
  agency_name, timezone, default_currency, operating_hours, qualification_criteria
)
VALUES (
  'Gate 1 test agency', 'UTC', 'USD',
  '{"sunday":{"start":"00:00","end":"23:59"}}'::jsonb,
  '{"collect_budget":true}'::jsonb
)
ON CONFLICT (is_singleton) DO UPDATE SET
  timezone = 'UTC', default_currency = 'USD',
  operating_hours = EXCLUDED.operating_hours,
  qualification_criteria = EXCLUDED.qualification_criteria;

INSERT INTO public.conversations (id, session_id)
VALUES ('33333333-3333-4333-8333-333333333333', 'gate1-regression-session');

INSERT INTO public.leads (id, full_name, phone, preferred_contact_channel)
VALUES (
  '20202020-2020-4020-8020-202020202020',
  'Gate 1 Appointment Test',
  '+971501234572',
  'phone'
);

INSERT INTO public.availability_schedules (
  id, day_of_week, start_time, end_time, slot_duration_minutes, max_bookings_per_slot
)
VALUES (
  '22222222-2222-4222-8222-222222222222', 0, '09:00', '17:00', 60, 1
);

DO $$
DECLARE
  v_role_name TEXT;
  v_table_name TEXT;
  v_function_name TEXT;
  v_role RECORD;
  v_migration_role RECORD;
  v_bootstrap_role RECORD;
  v_membership_count INTEGER;
  v_case RECORD;
  v_membership_is_valid BOOLEAN;
  v_function RECORD;
  v_proc RECORD;
BEGIN
  SELECT * INTO v_migration_role
  FROM pg_catalog.pg_roles
  WHERE rolname = current_user;
  SELECT * INTO v_bootstrap_role
  FROM pg_catalog.pg_roles
  WHERE oid = 10::OID;
  IF NOT FOUND OR NOT v_bootstrap_role.rolsuper THEN
    RAISE EXCEPTION 'PostgreSQL bootstrap role OID 10 is missing or is not a superuser';
  END IF;

  FOREACH v_role_name IN ARRAY ARRAY[
    'lead_contact_executor',
    'appointment_executor',
    'conversation_turn_executor'
  ] LOOP
    SELECT * INTO v_role
    FROM pg_catalog.pg_roles
    WHERE rolname = v_role_name;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Missing Gate 1 executor role %', v_role_name;
    END IF;
    IF v_role.rolsuper OR v_role.rolcanlogin OR v_role.rolinherit
       OR v_role.rolcreatedb OR v_role.rolcreaterole
       OR v_role.rolreplication OR v_role.rolbypassrls THEN
      RAISE EXCEPTION 'Gate 1 executor role % has unsafe role attributes', v_role_name;
    END IF;
    SELECT count(*) INTO v_membership_count
    FROM pg_catalog.pg_auth_members
    WHERE roleid = v_role.oid OR member = v_role.oid;
    IF v_membership_count > 1 THEN
      RAISE EXCEPTION 'Gate 1 executor role % has extra role memberships', v_role_name;
    END IF;
    IF v_migration_role.rolsuper THEN
      IF v_membership_count <> 0 THEN
        RAISE EXCEPTION 'Superuser migration unexpectedly has membership in executor %', v_role_name;
      END IF;
    ELSIF NOT v_migration_role.rolcreaterole OR v_membership_count <> 1 OR NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles grantor_role ON grantor_role.oid = m.grantor
      WHERE m.member = v_migration_role.oid
        AND m.roleid = v_role.oid
        AND m.grantor = v_bootstrap_role.oid
        AND grantor_role.rolsuper
        AND m.admin_option
        AND NOT m.inherit_option
        AND NOT m.set_option
    ) THEN
      RAISE EXCEPTION 'Gate 1 executor role % lacks its exact PostgreSQL automatic CREATEROLE membership', v_role_name;
    END IF;
    IF has_schema_privilege(v_role_name, 'public', 'CREATE')
       OR has_database_privilege(v_role_name, current_database(), 'CREATE') THEN
      RAISE EXCEPTION 'Gate 1 executor role % retains schema/database creation privileges', v_role_name;
    END IF;
  END LOOP;

  IF NOT has_schema_privilege('lead_contact_executor', 'extensions', 'USAGE')
     OR NOT has_schema_privilege('appointment_executor', 'extensions', 'USAGE') THEN
    RAISE EXCEPTION 'Digest-calling executor roles require USAGE on schema extensions';
  END IF;
  IF has_schema_privilege('lead_contact_executor', 'extensions', 'CREATE')
     OR has_schema_privilege('appointment_executor', 'extensions', 'CREATE') THEN
    RAISE EXCEPTION 'Digest-calling executor roles must not have CREATE on schema extensions';
  END IF;
  IF has_schema_privilege('anon', 'extensions', 'CREATE')
     OR has_schema_privilege('authenticated', 'extensions', 'CREATE')
     OR has_schema_privilege('service_role', 'extensions', 'CREATE') THEN
    RAISE EXCEPTION 'A public or application role has CREATE on schema extensions';
  END IF;
  -- Supabase may grant these API roles baseline USAGE on extensions. The new
  -- migration grants USAGE only to the digest executors; ensure API roles do
  -- not inherit that executor access through role membership.
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members m
    WHERE m.roleid IN (
      'lead_contact_executor'::REGROLE::OID,
      'appointment_executor'::REGROLE::OID
    )
      AND m.member IN (
        'anon'::REGROLE::OID,
        'authenticated'::REGROLE::OID,
        'service_role'::REGROLE::OID
      )
  ) THEN
    RAISE EXCEPTION 'A public or application role inherits extensions access from a digest executor';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles r ON r.oid = m.roleid
    WHERE r.rolname IN (
      'lead_contact_executor',
      'appointment_executor',
      'conversation_turn_executor'
    )
      AND m.grantor = v_migration_role.oid
  ) THEN
    RAISE EXCEPTION 'A migration-created temporary executor membership was not cleaned up';
  END IF;

  -- Exercise the allowlist predicate against expected and adversarial rows.
  -- These are fixtures only; they do not insert or alter role memberships.
  SELECT * INTO v_role FROM pg_catalog.pg_roles WHERE rolname = 'lead_contact_executor';
  FOR v_case IN
    SELECT * FROM (VALUES
      ('expected automatic membership', 1, v_migration_role.oid, v_role.oid, v_bootstrap_role.oid, TRUE, TRUE, FALSE, FALSE, TRUE),
      ('additional membership', 2, v_migration_role.oid, v_role.oid, v_bootstrap_role.oid, TRUE, TRUE, FALSE, FALSE, FALSE),
      ('wrong member', 1, 'service_role'::regrole::oid, v_role.oid, v_bootstrap_role.oid, TRUE, TRUE, FALSE, FALSE, FALSE),
      ('reverse direction', 1, v_role.oid, v_migration_role.oid, v_bootstrap_role.oid, TRUE, TRUE, FALSE, FALSE, FALSE),
      ('non-bootstrap grantor', 1, v_migration_role.oid, v_role.oid, 'service_role'::regrole::oid, FALSE, TRUE, FALSE, FALSE, FALSE),
      ('bootstrap grantor is not a superuser', 1, v_migration_role.oid, v_role.oid, v_bootstrap_role.oid, FALSE, TRUE, FALSE, FALSE, FALSE),
      ('admin option disabled', 1, v_migration_role.oid, v_role.oid, v_bootstrap_role.oid, TRUE, FALSE, FALSE, FALSE, FALSE),
      ('inherit option enabled', 1, v_migration_role.oid, v_role.oid, v_bootstrap_role.oid, TRUE, TRUE, TRUE, FALSE, FALSE),
      ('set option enabled', 1, v_migration_role.oid, v_role.oid, v_bootstrap_role.oid, TRUE, TRUE, FALSE, TRUE, FALSE)
    ) AS membership_cases(
      case_name, membership_count, member_oid, role_oid, grantor_oid, grantor_is_superuser,
      admin_option, inherit_option, set_option, expected_valid
    )
  LOOP
    v_membership_is_valid :=
      v_case.membership_count = 1
      AND v_case.member_oid = v_migration_role.oid
      AND v_case.role_oid = v_role.oid
      AND v_case.grantor_oid = v_bootstrap_role.oid
      AND v_case.grantor_is_superuser
      AND v_case.admin_option
      AND NOT v_case.inherit_option
      AND NOT v_case.set_option;
    IF v_membership_is_valid IS DISTINCT FROM v_case.expected_valid THEN
      RAISE EXCEPTION 'Executor membership allowlist regression failed for fixture: %', v_case.case_name;
    END IF;
  END LOOP;
  IF has_schema_privilege('anon', 'public', 'CREATE')
     OR has_schema_privilege('authenticated', 'public', 'CREATE')
     OR has_schema_privilege('service_role', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'A public or application role retains CREATE on schema public';
  END IF;

  IF has_table_privilege('service_role', 'public.appointments', 'INSERT')
     OR has_table_privilege('service_role', 'public.appointments', 'UPDATE')
     OR has_table_privilege('service_role', 'public.appointments', 'DELETE')
     OR has_table_privilege('service_role', 'public.appointments', 'TRUNCATE')
     OR has_any_column_privilege('service_role', 'public.appointments', 'INSERT')
     OR has_any_column_privilege('service_role', 'public.appointments', 'UPDATE')
     OR has_table_privilege('service_role', 'public.appointment_mutation_requests', 'INSERT')
     OR has_table_privilege('service_role', 'public.appointment_mutation_requests', 'UPDATE')
     OR has_table_privilege('service_role', 'public.appointment_mutation_requests', 'DELETE')
     OR has_table_privilege('service_role', 'public.appointment_mutation_requests', 'TRUNCATE')
     OR has_any_column_privilege('service_role', 'public.appointment_mutation_requests', 'INSERT')
     OR has_any_column_privilege('service_role', 'public.appointment_mutation_requests', 'UPDATE') THEN
    RAISE EXCEPTION 'service_role retains direct appointment or idempotency DML privileges';
  END IF;

  FOREACH v_role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    FOREACH v_table_name IN ARRAY ARRAY[
      'public.appointments',
      'public.appointment_mutation_requests',
      'public.leads',
      'public.lead_contact_consent_events',
      'public.lead_contact_mutation_requests',
      'public.lead_contact_consent_notices',
      'public.conversation_turns',
      'public.messages',
      'public.session_initialization_requests',
      'public.conversations',
      'public.availability_schedules',
      'public.agency_settings'
    ] LOOP
      IF has_table_privilege(v_role_name, v_table_name, 'INSERT')
         OR has_table_privilege(v_role_name, v_table_name, 'UPDATE')
         OR has_table_privilege(v_role_name, v_table_name, 'DELETE')
         OR has_table_privilege(v_role_name, v_table_name, 'TRUNCATE')
         OR has_any_column_privilege(v_role_name, v_table_name, 'INSERT')
         OR has_any_column_privilege(v_role_name, v_table_name, 'UPDATE') THEN
        RAISE EXCEPTION '% retains direct writes on %', v_role_name, v_table_name;
      END IF;
    END LOOP;
  END LOOP;

  IF has_table_privilege('service_role', 'public.leads', 'INSERT')
     OR has_table_privilege('service_role', 'public.leads', 'UPDATE')
     OR has_table_privilege('service_role', 'public.lead_contact_consent_events', 'INSERT')
     OR has_table_privilege('service_role', 'public.lead_contact_consent_events', 'UPDATE')
     OR has_table_privilege('service_role', 'public.lead_contact_consent_events', 'DELETE')
     OR has_table_privilege('service_role', 'public.lead_contact_consent_events', 'TRUNCATE')
     OR has_table_privilege('service_role', 'public.lead_contact_mutation_requests', 'INSERT')
     OR has_table_privilege('service_role', 'public.lead_contact_mutation_requests', 'UPDATE')
     OR has_table_privilege('service_role', 'public.lead_contact_mutation_requests', 'DELETE')
     OR has_table_privilege('service_role', 'public.lead_contact_mutation_requests', 'TRUNCATE')
     OR has_table_privilege('service_role', 'public.lead_contact_consent_notices', 'INSERT')
     OR has_table_privilege('service_role', 'public.lead_contact_consent_notices', 'UPDATE')
     OR has_table_privilege('service_role', 'public.lead_contact_consent_notices', 'DELETE')
     OR has_table_privilege('service_role', 'public.lead_contact_consent_notices', 'TRUNCATE')
     OR has_table_privilege('service_role', 'public.conversation_turns', 'INSERT')
     OR has_table_privilege('service_role', 'public.conversation_turns', 'UPDATE')
     OR has_table_privilege('service_role', 'public.conversation_turns', 'DELETE')
     OR has_table_privilege('service_role', 'public.conversation_turns', 'TRUNCATE')
     OR has_table_privilege('service_role', 'public.messages', 'INSERT')
     OR has_table_privilege('service_role', 'public.messages', 'UPDATE')
     OR has_table_privilege('service_role', 'public.messages', 'DELETE')
     OR has_table_privilege('service_role', 'public.messages', 'TRUNCATE')
     OR has_table_privilege('service_role', 'public.session_initialization_requests', 'SELECT')
     OR has_table_privilege('service_role', 'public.session_initialization_requests', 'INSERT')
     OR has_table_privilege('service_role', 'public.session_initialization_requests', 'UPDATE')
     OR has_table_privilege('service_role', 'public.session_initialization_requests', 'DELETE')
     OR has_table_privilege('service_role', 'public.session_initialization_requests', 'TRUNCATE')
     OR has_table_privilege('service_role', 'public.conversations', 'INSERT')
     OR has_any_column_privilege('service_role', 'public.leads', 'INSERT')
     OR has_any_column_privilege('service_role', 'public.leads', 'UPDATE')
     OR has_any_column_privilege('service_role', 'public.lead_contact_consent_events', 'INSERT')
     OR has_any_column_privilege('service_role', 'public.lead_contact_consent_events', 'UPDATE')
     OR has_any_column_privilege('service_role', 'public.lead_contact_mutation_requests', 'INSERT')
     OR has_any_column_privilege('service_role', 'public.lead_contact_mutation_requests', 'UPDATE')
     OR has_any_column_privilege('service_role', 'public.lead_contact_consent_notices', 'INSERT')
     OR has_any_column_privilege('service_role', 'public.lead_contact_consent_notices', 'UPDATE')
     OR has_any_column_privilege('service_role', 'public.conversation_turns', 'INSERT')
     OR has_any_column_privilege('service_role', 'public.conversation_turns', 'UPDATE')
     OR has_any_column_privilege('service_role', 'public.messages', 'INSERT')
     OR has_any_column_privilege('service_role', 'public.messages', 'UPDATE')
     OR has_any_column_privilege('service_role', 'public.session_initialization_requests', 'SELECT')
     OR has_any_column_privilege('service_role', 'public.session_initialization_requests', 'INSERT')
     OR has_any_column_privilege('service_role', 'public.session_initialization_requests', 'UPDATE')
     OR has_any_column_privilege('service_role', 'public.conversations', 'INSERT')
     OR has_column_privilege('service_role', 'public.conversations', 'lead_id', 'UPDATE')
     OR has_table_privilege('service_role', 'public.conversations', 'DELETE')
     OR has_table_privilege('service_role', 'public.conversations', 'TRUNCATE') THEN
    RAISE EXCEPTION 'service_role retains direct contact, appointment, or conversation-turn writes';
  END IF;

  IF has_table_privilege('anon', 'public.session_initialization_requests', 'SELECT')
     OR has_table_privilege('anon', 'public.session_initialization_requests', 'INSERT')
     OR has_table_privilege('authenticated', 'public.session_initialization_requests', 'SELECT')
     OR has_table_privilege('authenticated', 'public.session_initialization_requests', 'INSERT') THEN
    RAISE EXCEPTION 'A public client role has direct access to initialization records';
  END IF;
  IF NOT has_table_privilege('conversation_turn_executor', 'public.conversations', 'SELECT')
     OR NOT has_table_privilege('conversation_turn_executor', 'public.conversations', 'INSERT')
     OR has_table_privilege('conversation_turn_executor', 'public.conversations', 'UPDATE')
     OR has_any_column_privilege('conversation_turn_executor', 'public.conversations', 'UPDATE')
     OR has_table_privilege('conversation_turn_executor', 'public.conversations', 'DELETE')
     OR has_table_privilege('conversation_turn_executor', 'public.conversations', 'TRUNCATE')
     OR has_table_privilege('conversation_turn_executor', 'public.conversations', 'REFERENCES')
     OR has_table_privilege('conversation_turn_executor', 'public.conversations', 'TRIGGER') THEN
    RAISE EXCEPTION 'conversation_turn_executor has unexpected conversations privileges';
  END IF;

  FOREACH v_function_name IN ARRAY ARRAY[
    'public.capture_lead_with_contact_consent(uuid,text,uuid,text,text,text,text,text)',
    'public.withdraw_lead_contact_consent(uuid,uuid,uuid,text,text)',
    'public.book_viewing_appointment(uuid,timestamp with time zone,timestamp with time zone,uuid,text,uuid,uuid,text,text)',
    'public.reschedule_viewing_appointment(uuid,timestamp with time zone,timestamp with time zone,uuid,text)',
    'public.confirm_viewing_appointment(uuid,uuid)',
    'public.cancel_viewing_appointment(uuid,uuid,text)',
    'public.expire_pending_viewing_appointments()',
    'public.reserve_conversation_turn(uuid,uuid,text)',
    'public.reserve_conversation_turn_v2(uuid,uuid,text)',
    'public.complete_conversation_turn(uuid,uuid,text,jsonb,jsonb)',
    'public.mark_conversation_turn_recovery_required(uuid,uuid,text,text)',
    'public.release_conversation_turn(uuid,uuid,text)',
    'public.reserve_demo_session_initialization(bytea,text)',
    'public.cleanup_expired_demo_session_initializations()',
    'public.create_demo_conversation_for_session(uuid)'
  ] LOOP
    IF NOT has_function_privilege('service_role', v_function_name, 'EXECUTE') THEN
      RAISE EXCEPTION 'service_role cannot execute %', v_function_name;
    END IF;
    IF has_function_privilege('anon', v_function_name, 'EXECUTE')
       OR has_function_privilege('authenticated', v_function_name, 'EXECUTE') THEN
      RAISE EXCEPTION 'A public client role can execute %', v_function_name;
    END IF;
  END LOOP;
  FOREACH v_function_name IN ARRAY ARRAY[
    'public.reject_consent_notice_mutation()',
    'public.enforce_appointment_lifecycle()'
  ] LOOP
    IF has_function_privilege('anon', v_function_name, 'EXECUTE')
       OR has_function_privilege('authenticated', v_function_name, 'EXECUTE')
       OR has_function_privilege('service_role', v_function_name, 'EXECUTE') THEN
      RAISE EXCEPTION 'A non-owner role can execute trigger function %', v_function_name;
    END IF;
  END LOOP;

  FOR v_function IN
    SELECT *
    FROM (VALUES
      ('public.capture_lead_with_contact_consent(uuid,text,uuid,text,text,text,text,text)', 'lead_contact_executor'),
      ('public.withdraw_lead_contact_consent(uuid,uuid,uuid,text,text)', 'lead_contact_executor'),
      ('public.book_viewing_appointment(uuid,timestamp with time zone,timestamp with time zone,uuid,text,uuid,uuid,text,text)', 'appointment_executor'),
      ('public.reschedule_viewing_appointment(uuid,timestamp with time zone,timestamp with time zone,uuid,text)', 'appointment_executor'),
      ('public.confirm_viewing_appointment(uuid,uuid)', 'appointment_executor'),
      ('public.cancel_viewing_appointment(uuid,uuid,text)', 'appointment_executor'),
      ('public.expire_pending_viewing_appointments()', 'appointment_executor'),
      ('public.reserve_conversation_turn(uuid,uuid,text)', 'conversation_turn_executor'),
      ('public.reserve_conversation_turn_v2(uuid,uuid,text)', 'conversation_turn_executor'),
      ('public.complete_conversation_turn(uuid,uuid,text,jsonb,jsonb)', 'conversation_turn_executor'),
      ('public.mark_conversation_turn_recovery_required(uuid,uuid,text,text)', 'conversation_turn_executor'),
      ('public.release_conversation_turn(uuid,uuid,text)', 'conversation_turn_executor'),
      ('public.reserve_demo_session_initialization(bytea,text)', 'conversation_turn_executor'),
      ('public.create_demo_conversation_for_session(uuid)', 'conversation_turn_executor')
    ) AS expected(signature, owner_name)
  LOOP
    SELECT p.prosecdef, p.proconfig, r.rolname
    INTO v_proc
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
    WHERE p.oid = to_regprocedure(v_function.signature);
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Expected privileged function % is missing', v_function.signature;
    END IF;
    IF NOT v_proc.prosecdef
       OR v_proc.rolname <> v_function.owner_name
       OR v_proc.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, public']::TEXT[] THEN
      RAISE EXCEPTION 'Function % has an unexpected owner or SECURITY DEFINER search_path', v_function.signature;
    END IF;
  END LOOP;

  SELECT p.prosecdef, p.proconfig, r.rolname
  INTO v_proc
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
  WHERE p.oid = to_regprocedure('public.enforce_appointment_lifecycle()');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Expected appointment lifecycle trigger function is missing';
  END IF;
  IF v_proc.prosecdef IS DISTINCT FROM FALSE
     OR v_proc.rolname IS DISTINCT FROM 'appointment_executor'
     OR v_proc.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, public']::TEXT[] THEN
    RAISE EXCEPTION 'Appointment lifecycle trigger function has unexpected owner, SECURITY INVOKER mode, or search_path';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM unnest(ARRAY[
      'public.appointments',
      'public.appointment_mutation_requests',
      'public.leads',
      'public.conversations',
      'public.lead_contact_consent_events',
      'public.lead_contact_mutation_requests',
      'public.lead_contact_consent_notices',
      'public.conversation_turns',
      'public.messages',
      'public.session_initialization_requests',
      'public.availability_schedules',
      'public.agency_settings'
    ]) AS t(table_name)
    JOIN pg_catalog.pg_class c ON c.oid = to_regclass(t.table_name)
    WHERE NOT c.relrowsecurity
  ) THEN
    RAISE EXCEPTION 'A protected Gate 1 table does not have row-level security enabled';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_shdepend d
    JOIN pg_catalog.pg_roles r ON r.oid = d.refobjid
    LEFT JOIN pg_catalog.pg_proc p
      ON d.classid = 'pg_catalog.pg_proc'::regclass
     AND p.oid = d.objid
    WHERE d.refclassid = 'pg_catalog.pg_authid'::regclass
      AND d.deptype = 'o'
      AND r.rolname IN (
        'lead_contact_executor',
        'appointment_executor',
        'conversation_turn_executor'
      )
      AND (
        p.oid IS NULL
        OR NOT (
          (r.rolname = 'lead_contact_executor' AND p.oid IN (
            'public.capture_lead_with_contact_consent(uuid,text,uuid,text,text,text,text,text)'::regprocedure,
            'public.withdraw_lead_contact_consent(uuid,uuid,uuid,text,text)'::regprocedure
          ))
          OR (r.rolname = 'appointment_executor' AND p.oid IN (
            'public.enforce_appointment_lifecycle()'::regprocedure,
            'public.book_viewing_appointment(uuid,timestamp with time zone,timestamp with time zone,uuid,text,uuid,uuid,text,text)'::regprocedure,
            'public.reschedule_viewing_appointment(uuid,timestamp with time zone,timestamp with time zone,uuid,text)'::regprocedure,
            'public.confirm_viewing_appointment(uuid,uuid)'::regprocedure,
            'public.cancel_viewing_appointment(uuid,uuid,text)'::regprocedure,
            'public.expire_pending_viewing_appointments()'::regprocedure
          ))
          OR (r.rolname = 'conversation_turn_executor' AND p.oid IN (
            'public.reserve_conversation_turn(uuid,uuid,text)'::regprocedure,
            'public.reserve_conversation_turn_v2(uuid,uuid,text)'::regprocedure,
            'public.complete_conversation_turn(uuid,uuid,text,jsonb,jsonb)'::regprocedure,
            'public.mark_conversation_turn_recovery_required(uuid,uuid,text,text)'::regprocedure,
            'public.release_conversation_turn(uuid,uuid,text)'::regprocedure,
            'public.reserve_demo_session_initialization(bytea,text)'::regprocedure,
            'public.create_demo_conversation_for_session(uuid)'::regprocedure
          ))
        )
      )
  ) THEN
    RAISE EXCEPTION 'A Gate 1 executor role owns an unexpected database object';
  END IF;
END
$$;

DO $$
DECLARE
  v_slot_date DATE := (date_trunc('week', clock_timestamp()) + INTERVAL '13 days')::DATE;
  v_start TIMESTAMPTZ;
BEGIN
  v_start := (v_slot_date + TIME '09:00') AT TIME ZONE 'UTC';
  INSERT INTO public.appointments (
    id, lead_id, conversation_id, appointment_type, start_time, end_time, status, pending_expires_at
  ) VALUES (
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    '20202020-2020-4020-8020-202020202020',
    '33333333-3333-4333-8333-333333333333',
    'in_person_viewing', v_start, v_start + INTERVAL '1 hour',
    'pending', clock_timestamp() - INTERVAL '1 second'
  );
END
$$;

CREATE FUNCTION public.gate1_fail_consent_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'gate1 injected consent insertion failure';
END
$$;

CREATE TRIGGER gate1_fail_consent_insert
  BEFORE INSERT ON public.lead_contact_consent_events
  FOR EACH ROW EXECUTE FUNCTION public.gate1_fail_consent_insert();

DO $$
DECLARE
  v_error TEXT;
BEGIN
  BEGIN
    PERFORM * FROM public.capture_lead_with_contact_consent(
      '44444444-4444-4444-8444-444444444444',
      'gate1-regression-session',
      '33333333-3333-4333-8333-333333333333',
      'contact-follow-up-v1',
      '+971501234567',
      'whatsapp',
      'Gate One Test',
      'gate1@example.test'
    );
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_error = MESSAGE_TEXT;
  END;
  IF v_error IS DISTINCT FROM 'gate1 injected consent insertion failure' THEN
    RAISE EXCEPTION 'Consent failure injection did not reach the consent insert: %', v_error;
  END IF;
  IF EXISTS (SELECT 1 FROM public.leads WHERE phone = '+971501234567')
     OR EXISTS (
       SELECT 1 FROM public.lead_contact_mutation_requests
       WHERE idempotency_key = '44444444-4444-4444-8444-444444444444'
     ) THEN
    RAISE EXCEPTION 'Failed consent insertion did not roll back lead/idempotency writes';
  END IF;
END
$$;

DROP TRIGGER gate1_fail_consent_insert ON public.lead_contact_consent_events;
DROP FUNCTION public.gate1_fail_consent_insert();

DO $$
DECLARE
  v_rejected BOOLEAN := FALSE;
BEGIN
  BEGIN
    UPDATE public.lead_contact_consent_notices
    SET notice_text = 'Changed consent text'
    WHERE notice_version = 'contact-follow-up-v1';
  EXCEPTION WHEN OTHERS THEN
    v_rejected := SQLERRM LIKE '%Consent notices are immutable%';
  END;
  IF NOT v_rejected THEN RAISE EXCEPTION 'A registered consent notice was mutable'; END IF;
END
$$;

SET LOCAL ROLE service_role;

DO $$
DECLARE
  v_lead_id UUID;
  v_retry_lead_id UUID;
  v_is_new BOOLEAN;
  v_replayed BOOLEAN;
  v_withdrawn_lead_id UUID;
  v_withdrawal_replayed BOOLEAN;
  v_event_count INTEGER;
  v_rejected BOOLEAN;
  v_error TEXT;
  v_start TIMESTAMPTZ;
  v_end TIMESTAMPTZ;
  v_slot_date DATE;
  v_booking_lead_id UUID := '20202020-2020-4020-8020-202020202020';
  v_appointment public.appointments%ROWTYPE;
  v_retry_appointment public.appointments%ROWTYPE;
  v_appointment_id UUID;
  v_old_id UUID;
  v_new_id UUID;
  v_turn public.conversation_turns%ROWTYPE;
  v_retry_turn public.conversation_turns%ROWTYPE;
  v_turn_key UUID := '99999999-9999-4999-8999-999999999999';
  v_fingerprint TEXT := repeat('a', 64);
  v_messages JSONB := '[
    {"role":"user","content":"Please help me find a home."},
    {"role":"assistant","content":"I can help with that."}
  ]'::JSONB;
  v_response JSONB := '{"message":"I can help with that."}'::JSONB;
BEGIN
  SELECT r.lead_id, r.is_new_lead, r.replayed
  INTO v_lead_id, v_is_new, v_replayed
  FROM public.capture_lead_with_contact_consent(
    '44444444-4444-4444-8444-444444444444',
    'gate1-regression-session',
    '33333333-3333-4333-8333-333333333333',
    'contact-follow-up-v1',
    '+971501234567',
    'whatsapp',
    'Gate One Test',
    'gate1@example.test'
  ) AS r;
  IF NOT v_is_new OR v_replayed THEN RAISE EXCEPTION 'First contact capture returned an incorrect result'; END IF;

  SELECT r.lead_id, r.replayed INTO v_retry_lead_id, v_replayed
  FROM public.capture_lead_with_contact_consent(
    '44444444-4444-4444-8444-444444444444',
    'gate1-regression-session',
    '33333333-3333-4333-8333-333333333333',
    'contact-follow-up-v1',
    '+971501234567',
    'whatsapp',
    'Gate One Test',
    'gate1@example.test'
  ) AS r;
  IF v_retry_lead_id <> v_lead_id OR NOT v_replayed THEN
    RAISE EXCEPTION 'Same-key contact retry did not return the original result';
  END IF;

  v_rejected := FALSE;
  BEGIN
    PERFORM * FROM public.capture_lead_with_contact_consent(
      '44444444-4444-4444-8444-444444444444',
      'gate1-regression-session',
      '33333333-3333-4333-8333-333333333333',
      'contact-follow-up-v1',
      '+971501234568',
      'whatsapp',
      'Gate One Test',
      'gate1@example.test'
    );
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_error = MESSAGE_TEXT;
    v_rejected := v_error LIKE '%Idempotency key reused%';
  END;
  IF NOT v_rejected THEN RAISE EXCEPTION 'Contact key reuse with a changed request was not rejected'; END IF;

  v_rejected := FALSE;
  BEGIN
    PERFORM * FROM public.capture_lead_with_contact_consent(
      '88888888-8888-4888-8888-888888888888',
      'gate1-regression-session',
      '33333333-3333-4333-8333-333333333333',
      'unregistered-notice',
      '+971501234569',
      'whatsapp',
      'Gate One Test',
      'gate1@example.test'
    );
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_error = MESSAGE_TEXT;
    v_rejected := v_error LIKE '%notice version is missing or invalid%';
  END;
  IF NOT v_rejected THEN RAISE EXCEPTION 'Unknown consent notice version was not rejected'; END IF;

  SELECT r.lead_id, r.replayed
  INTO v_withdrawn_lead_id, v_withdrawal_replayed
  FROM public.withdraw_lead_contact_consent(
    '55555555-5555-4555-8555-555555555555',
    '33333333-3333-4333-8333-333333333333',
    v_lead_id,
    'contact-follow-up-v1',
    'whatsapp'
  ) AS r;
  IF v_withdrawn_lead_id <> v_lead_id OR v_withdrawal_replayed THEN
    RAISE EXCEPTION 'First consent withdrawal returned an incorrect result';
  END IF;
  SELECT r.lead_id, r.replayed
  INTO v_withdrawn_lead_id, v_withdrawal_replayed
  FROM public.withdraw_lead_contact_consent(
    '55555555-5555-4555-8555-555555555555',
    '33333333-3333-4333-8333-333333333333',
    v_lead_id,
    'contact-follow-up-v1',
    'whatsapp'
  ) AS r;
  IF v_withdrawn_lead_id <> v_lead_id OR NOT v_withdrawal_replayed THEN
    RAISE EXCEPTION 'Same-key consent withdrawal retry did not return the original result';
  END IF;
  SELECT count(*) INTO v_event_count
  FROM public.lead_contact_consent_events
  WHERE lead_id = v_lead_id;
  IF v_event_count <> 2 OR NOT EXISTS (
    SELECT 1 FROM public.lead_contact_consent_events
    WHERE lead_id = v_lead_id AND action = 'withdrawn'
  ) THEN
    RAISE EXCEPTION 'Withdrawal did not append a new consent event';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.lead_contact_consent_notices
    WHERE notice_version = 'contact-follow-up-v1'
      AND notice_text = 'I agree that the agency may use these details to respond to my property enquiry.'
  ) THEN
    RAISE EXCEPTION 'Registered consent notice text does not match the visitor notice';
  END IF;

  v_rejected := FALSE;
  BEGIN
    INSERT INTO public.lead_contact_consent_events (
      lead_id, conversation_id, action, purpose, contact_channel, notice_version, occurred_at
    ) VALUES (
      v_lead_id, '33333333-3333-4333-8333-333333333333',
      'granted', 'property_enquiry_follow_up', 'whatsapp',
      'contact-follow-up-v1', clock_timestamp()
    );
  EXCEPTION WHEN insufficient_privilege THEN
    v_rejected := TRUE;
  END;
  IF NOT v_rejected THEN RAISE EXCEPTION 'service_role can directly insert consent history'; END IF;

  v_rejected := FALSE;
  BEGIN
    INSERT INTO public.leads (phone) VALUES ('+971501234570');
  EXCEPTION WHEN insufficient_privilege THEN
    v_rejected := TRUE;
  END;
  IF NOT v_rejected THEN RAISE EXCEPTION 'service_role can directly insert captured leads'; END IF;

  v_rejected := FALSE;
  BEGIN
    UPDATE public.conversations
    SET lead_id = NULL
    WHERE id = '33333333-3333-4333-8333-333333333333';
  EXCEPTION WHEN insufficient_privilege THEN
    v_rejected := TRUE;
  END;
  IF NOT v_rejected THEN RAISE EXCEPTION 'service_role can bypass atomic capture by changing conversation.lead_id'; END IF;

  v_rejected := FALSE;
  BEGIN
    INSERT INTO public.appointments (lead_id, appointment_type, start_time, end_time)
    VALUES (v_lead_id, 'in_person_viewing', clock_timestamp(), clock_timestamp() + INTERVAL '1 hour');
  EXCEPTION WHEN insufficient_privilege THEN
    v_rejected := TRUE;
  END;
  IF NOT v_rejected THEN RAISE EXCEPTION 'service_role can directly insert appointments'; END IF;

  v_rejected := FALSE;
  BEGIN
    INSERT INTO public.messages (conversation_id, role, content)
    VALUES ('33333333-3333-4333-8333-333333333333', 'user', 'direct write test');
  EXCEPTION WHEN insufficient_privilege THEN
    v_rejected := TRUE;
  END;
  IF NOT v_rejected THEN RAISE EXCEPTION 'service_role can directly insert messages'; END IF;

  v_slot_date := (date_trunc('week', clock_timestamp()) + INTERVAL '13 days')::DATE;
  v_start := (v_slot_date + TIME '09:00') AT TIME ZONE 'UTC';
  v_end := v_start + INTERVAL '1 hour';

  SELECT * INTO v_appointment
  FROM public.book_viewing_appointment(
    v_booking_lead_id, v_start, v_end,
    '66666666-6666-4666-8666-666666666666',
    'in_person_viewing', NULL, '33333333-3333-4333-8333-333333333333', NULL, NULL
  );
  IF v_appointment.status <> 'pending' THEN RAISE EXCEPTION 'Booking did not create a pending reservation'; END IF;
  v_appointment_id := v_appointment.id;

  SELECT * INTO v_appointment
  FROM public.book_viewing_appointment(
    v_booking_lead_id, v_start, v_end,
    '66666666-6666-4666-8666-666666666666',
    'in_person_viewing', NULL, '33333333-3333-4333-8333-333333333333', NULL, NULL
  );
  IF v_appointment.id <> v_appointment_id THEN RAISE EXCEPTION 'Same-key booking retry returned a different appointment'; END IF;

  v_rejected := FALSE;
  BEGIN
    PERFORM * FROM public.book_viewing_appointment(
      v_booking_lead_id, v_start + INTERVAL '1 hour', v_end + INTERVAL '1 hour',
      '66666666-6666-4666-8666-666666666666',
      'in_person_viewing', NULL, '33333333-3333-4333-8333-333333333333', NULL, NULL
    );
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_error = MESSAGE_TEXT;
    v_rejected := v_error LIKE '%Idempotency key reused%';
  END;
  IF NOT v_rejected THEN RAISE EXCEPTION 'Booking key reuse with a different request was not rejected'; END IF;

  SELECT * INTO v_appointment
  FROM public.confirm_viewing_appointment(
    v_appointment_id, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  );
  IF v_appointment.status <> 'confirmed' THEN RAISE EXCEPTION 'Confirmation did not transition pending to confirmed'; END IF;
  SELECT * INTO v_retry_appointment
  FROM public.confirm_viewing_appointment(
    v_appointment_id, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  );
  IF v_retry_appointment.id <> v_appointment_id THEN RAISE EXCEPTION 'Confirmation retry was not idempotent'; END IF;

  SELECT * INTO v_appointment
  FROM public.cancel_viewing_appointment(
    v_appointment_id, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'visitor request'
  );
  IF v_appointment.status <> 'cancelled' THEN RAISE EXCEPTION 'Cancellation did not transition confirmed to cancelled'; END IF;
  SELECT * INTO v_retry_appointment
  FROM public.cancel_viewing_appointment(
    v_appointment_id, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'visitor request'
  );
  IF v_retry_appointment.id <> v_appointment_id THEN RAISE EXCEPTION 'Cancellation retry was not idempotent'; END IF;
  v_rejected := FALSE;
  BEGIN
    PERFORM * FROM public.cancel_viewing_appointment(
      v_appointment_id, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'different request'
    );
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_error = MESSAGE_TEXT;
    v_rejected := v_error LIKE '%Idempotency key reused%';
  END;
  IF NOT v_rejected THEN RAISE EXCEPTION 'Cancellation key reuse with a different request was not rejected'; END IF;

  v_rejected := FALSE;
  BEGIN
    PERFORM * FROM public.confirm_viewing_appointment(
      v_appointment_id, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    );
  EXCEPTION WHEN OTHERS THEN
    v_rejected := TRUE;
  END;
  IF NOT v_rejected THEN RAISE EXCEPTION 'Cancelled appointment was incorrectly confirmed'; END IF;

  SELECT * INTO v_appointment
  FROM public.book_viewing_appointment(
    v_booking_lead_id, v_start + INTERVAL '3 hours', v_end + INTERVAL '3 hours',
    'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    'in_person_viewing', NULL, '33333333-3333-4333-8333-333333333333', NULL, NULL
  );
  v_old_id := v_appointment.id;
  v_rejected := FALSE;
  BEGIN
    PERFORM * FROM public.reschedule_viewing_appointment(
      v_old_id, v_start + INTERVAL '8 hours', v_end + INTERVAL '8 hours',
      'ffffffff-ffff-4fff-8fff-ffffffffffff', NULL
    );
  EXCEPTION WHEN OTHERS THEN
    v_rejected := TRUE;
  END;
  IF NOT v_rejected OR NOT EXISTS (
    SELECT 1 FROM public.appointments WHERE id = v_old_id AND status = 'pending'
  ) THEN
    RAISE EXCEPTION 'Failed reschedule did not preserve the original pending appointment';
  END IF;

  SELECT * INTO v_appointment
  FROM public.reschedule_viewing_appointment(
    v_old_id, v_start + INTERVAL '4 hours', v_end + INTERVAL '4 hours',
    'ffffffff-ffff-4fff-8fff-ffffffffffff', NULL
  );
  v_new_id := v_appointment.id;
  IF v_appointment.rescheduled_from_appointment_id <> v_old_id
     OR NOT EXISTS (SELECT 1 FROM public.appointments WHERE id = v_old_id AND status = 'rescheduled') THEN
    RAISE EXCEPTION 'Successful reschedule did not link and transition the original appointment';
  END IF;
  SELECT * INTO v_retry_appointment
  FROM public.reschedule_viewing_appointment(
    v_old_id, v_start + INTERVAL '4 hours', v_end + INTERVAL '4 hours',
    'ffffffff-ffff-4fff-8fff-ffffffffffff', NULL
  );
  IF v_retry_appointment.id <> v_new_id THEN RAISE EXCEPTION 'Reschedule retry returned a different appointment'; END IF;
  v_rejected := FALSE;
  BEGIN
    PERFORM * FROM public.reschedule_viewing_appointment(
      v_old_id, v_start + INTERVAL '5 hours', v_end + INTERVAL '5 hours',
      'ffffffff-ffff-4fff-8fff-ffffffffffff', NULL
    );
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_error = MESSAGE_TEXT;
    v_rejected := v_error LIKE '%Idempotency key reused%';
  END;
  IF NOT v_rejected THEN RAISE EXCEPTION 'Reschedule key reuse with a different request was not rejected'; END IF;

  v_rejected := FALSE;
  BEGIN
    PERFORM * FROM public.cancel_viewing_appointment(
      v_old_id, '12121212-1212-4212-8212-121212121212', NULL
    );
  EXCEPTION WHEN OTHERS THEN
    v_rejected := TRUE;
  END;
  IF NOT v_rejected THEN RAISE EXCEPTION 'Rescheduled appointment was incorrectly cancelled'; END IF;

  SELECT * INTO v_turn
  FROM public.reserve_conversation_turn(
    '33333333-3333-4333-8333-333333333333', v_turn_key, v_fingerprint
  );
  IF v_turn.status <> 'in_flight' THEN RAISE EXCEPTION 'Conversation turn was not reserved'; END IF;
  SELECT * INTO v_retry_turn
  FROM public.reserve_conversation_turn(
    '33333333-3333-4333-8333-333333333333', v_turn_key, v_fingerprint
  );
  IF v_retry_turn.id <> v_turn.id THEN RAISE EXCEPTION 'Durable turn retry created a second reservation'; END IF;

  v_rejected := FALSE;
  BEGIN
    PERFORM * FROM public.reserve_conversation_turn(
      '33333333-3333-4333-8333-333333333333', v_turn_key, repeat('b', 64)
    );
  EXCEPTION WHEN OTHERS THEN
    v_rejected := TRUE;
  END;
  IF NOT v_rejected THEN RAISE EXCEPTION 'Conversation fingerprint mismatch was accepted'; END IF;

  v_rejected := FALSE;
  BEGIN
    INSERT INTO public.conversation_turns (conversation_id, idempotency_key, request_fingerprint)
    VALUES (
      '33333333-3333-4333-8333-333333333333',
      '13131313-1313-4313-8313-131313131313',
      repeat('c', 64)
    );
  EXCEPTION WHEN insufficient_privilege THEN
    v_rejected := TRUE;
  END;
  IF NOT v_rejected THEN RAISE EXCEPTION 'service_role can directly insert conversation turns'; END IF;
END
$$;

RESET ROLE;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM public.lead_contact_mutation_requests
    WHERE idempotency_key = '44444444-4444-4444-8444-444444444444'
      AND operation = 'capture'
      AND lead_id IS NOT NULL
      AND consent_event_id IS NOT NULL
      AND is_new_lead IS TRUE
  ) THEN
    RAISE EXCEPTION 'Completed capture mutation record changed its result shape';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM public.lead_contact_mutation_requests r
    JOIN public.conversations c ON c.id = r.conversation_id
    WHERE r.idempotency_key = '55555555-5555-4555-8555-555555555555'
      AND r.operation = 'withdraw'
      AND r.lead_id = c.lead_id
      AND r.lead_id IS NOT NULL
      AND r.consent_event_id IS NOT NULL
      AND r.is_new_lead IS NULL
  ) THEN
    RAISE EXCEPTION 'Completed withdrawal mutation record has an invalid result shape';
  END IF;
END
$$;

DO $$
DECLARE
  v_test_role NAME := current_user;
BEGIN
  EXECUTE format(
    'GRANT appointment_executor TO %1$I WITH ADMIN FALSE, INHERIT FALSE, SET TRUE GRANTED BY %1$I',
    v_test_role
  );
END
$$;

SET LOCAL ROLE appointment_executor;
DO $$
DECLARE
  v_rejected BOOLEAN := FALSE;
BEGIN
  BEGIN
    UPDATE public.appointments
    SET status = 'completed'
    WHERE id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  EXCEPTION WHEN OTHERS THEN
    v_rejected := SQLERRM LIKE '%Invalid appointment lifecycle transition%';
  END;
  IF NOT v_rejected THEN RAISE EXCEPTION 'Invalid pending-to-completed transition was accepted'; END IF;
END
$$;
RESET ROLE;
DO $$
DECLARE
  v_test_role_oid OID;
  v_executor_oid OID;
BEGIN
  SELECT oid INTO v_test_role_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = current_user;
  SELECT oid INTO v_executor_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = 'appointment_executor';

  EXECUTE format(
    'REVOKE appointment_executor FROM %1$I GRANTED BY %1$I',
    current_user
  );

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_auth_members m
    WHERE m.member = v_test_role_oid
      AND m.roleid = v_executor_oid
      AND m.grantor = v_test_role_oid
      AND m.set_option
  ) THEN
    RAISE EXCEPTION 'Gate 1 test retained its temporary appointment_executor membership';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles bootstrap_role ON bootstrap_role.oid = m.grantor
    WHERE m.member = v_test_role_oid
      AND m.roleid = v_executor_oid
      AND m.grantor = 10::OID
      AND bootstrap_role.rolsuper
      AND m.admin_option
      AND NOT m.inherit_option
      AND NOT m.set_option
  ) THEN
    RAISE EXCEPTION 'Gate 1 test changed the bootstrap appointment_executor membership';
  END IF;
END
$$;

CREATE FUNCTION public.gate1_fail_message_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'gate1 injected message insertion failure';
END
$$;

CREATE TRIGGER gate1_fail_message_insert
  BEFORE INSERT ON public.messages
  FOR EACH ROW EXECUTE FUNCTION public.gate1_fail_message_insert();

SET LOCAL ROLE service_role;
DO $$
DECLARE
  v_error TEXT;
  v_turn public.conversation_turns%ROWTYPE;
  v_rejected BOOLEAN := FALSE;
  v_key UUID := '99999999-9999-4999-8999-999999999999';
  v_fingerprint TEXT := repeat('a', 64);
  v_messages JSONB := '[
    {"role":"user","content":"Please help me find a home."},
    {"role":"assistant","content":"I can help with that."}
  ]'::JSONB;
  v_response JSONB := '{"message":"I can help with that."}'::JSONB;
BEGIN
  BEGIN
    PERFORM * FROM public.complete_conversation_turn(
      '33333333-3333-4333-8333-333333333333',
      v_key, v_fingerprint, v_messages, v_response
    );
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_error = MESSAGE_TEXT;
    v_rejected := v_error = 'gate1 injected message insertion failure';
  END;
  IF NOT v_rejected THEN RAISE EXCEPTION 'Message failure injection did not abort turn completion: %', v_error; END IF;
  SELECT * INTO v_turn FROM public.conversation_turns
  WHERE conversation_id = '33333333-3333-4333-8333-333333333333'
    AND idempotency_key = v_key;
  IF v_turn.status <> 'in_flight'
     OR EXISTS (SELECT 1 FROM public.messages WHERE turn_id = v_turn.id) THEN
    RAISE EXCEPTION 'Failed message persistence partially completed a conversation turn';
  END IF;
END
$$;
RESET ROLE;

DROP TRIGGER gate1_fail_message_insert ON public.messages;
DROP FUNCTION public.gate1_fail_message_insert();

SET LOCAL ROLE service_role;
DO $$
DECLARE
  v_turn public.conversation_turns%ROWTYPE;
  v_retry public.conversation_turns%ROWTYPE;
  v_message_count INTEGER;
  v_ordinals INTEGER[];
  v_key UUID := '99999999-9999-4999-8999-999999999999';
  v_fingerprint TEXT := repeat('a', 64);
  v_messages JSONB := '[
    {"role":"user","content":"Please help me find a home."},
    {"role":"assistant","content":"I can help with that."}
  ]'::JSONB;
  v_response JSONB := '{"message":"I can help with that."}'::JSONB;
BEGIN
  SELECT * INTO v_turn FROM public.complete_conversation_turn(
    '33333333-3333-4333-8333-333333333333',
    v_key, v_fingerprint, v_messages, v_response
  );
  IF v_turn.status <> 'completed' OR v_turn.response <> v_response THEN
    RAISE EXCEPTION 'Conversation turn response was not committed as completed';
  END IF;
  SELECT count(*), array_agg(turn_ordinal ORDER BY turn_ordinal)
  INTO v_message_count, v_ordinals
  FROM public.messages WHERE turn_id = v_turn.id;
  IF v_message_count <> 2 OR v_ordinals <> ARRAY[0, 1] THEN
    RAISE EXCEPTION 'Conversation messages were not persisted in deterministic turn order';
  END IF;

  SELECT * INTO v_retry FROM public.complete_conversation_turn(
    '33333333-3333-4333-8333-333333333333',
    v_key, v_fingerprint, v_messages, v_response
  );
  SELECT count(*) INTO v_message_count FROM public.messages WHERE turn_id = v_turn.id;
  IF v_retry.id <> v_turn.id OR v_message_count <> 2 THEN
    RAISE EXCEPTION 'Completed turn retry duplicated messages or changed its response';
  END IF;
  SELECT * INTO v_retry FROM public.reserve_conversation_turn(
    '33333333-3333-4333-8333-333333333333', v_key, v_fingerprint
  );
  IF v_retry.status <> 'completed' OR v_retry.response <> v_response THEN
    RAISE EXCEPTION 'Durable reservation retry did not return the completed response';
  END IF;

  BEGIN
    PERFORM * FROM public.complete_conversation_turn(
      '33333333-3333-4333-8333-333333333333',
      v_key, repeat('b', 64), v_messages, v_response
    );
    RAISE EXCEPTION 'Completed turn accepted a mismatched fingerprint';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Completed turn accepted a mismatched fingerprint' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE '%Idempotency key reused with a different conversation request%' THEN RAISE; END IF;
  END;

  SELECT * INTO v_turn FROM public.reserve_conversation_turn(
    '33333333-3333-4333-8333-333333333333',
    '14141414-1414-4414-8414-141414141414',
    repeat('d', 64)
  );
  PERFORM public.mark_conversation_turn_recovery_required(
    '33333333-3333-4333-8333-333333333333',
    '14141414-1414-4414-8414-141414141414',
    repeat('d', 64),
    'External mutation succeeded before turn completion'
  );
  SELECT * INTO v_retry FROM public.reserve_conversation_turn(
    '33333333-3333-4333-8333-333333333333',
    '14141414-1414-4414-8414-141414141414',
    repeat('d', 64)
  );
  IF v_retry.status <> 'recovery_required' THEN
    RAISE EXCEPTION 'Durable recovery state was not returned on retry';
  END IF;
END
$$;

SET LOCAL ROLE service_role;
DO $$
DECLARE
  v_conversation UUID := '33333333-3333-4333-8333-333333333333';
  v_inflight_key UUID := '22222222-2222-4222-8222-222222222221';
  v_completed_key UUID := '22222222-2222-4222-8222-222222222222';
  v_released_key UUID := '22222222-2222-4222-8222-222222222223';
  v_recovery_key UUID := '22222222-2222-4222-8222-222222222224';
  v_failed_key UUID := '22222222-2222-4222-8222-222222222225';
  v_fingerprint TEXT := repeat('e', 64);
  v_result JSONB;
  v_retry JSONB;
  v_turn public.conversation_turns%ROWTYPE;
  v_response JSONB := '{"message":"The reserved turn completed safely."}'::JSONB;
  v_messages JSONB := '[
    {"role":"user","content":"Please help me continue."},
    {"role":"assistant","content":"The reserved turn completed safely."}
  ]'::JSONB;
  v_rows INTEGER;
BEGIN
  v_result := public.reserve_conversation_turn_v2(v_conversation, v_inflight_key, v_fingerprint);
  IF (v_result->>'reservation_claimed')::BOOLEAN IS DISTINCT FROM TRUE
     OR v_result->'turn'->>'status' IS DISTINCT FROM 'in_flight' THEN
    RAISE EXCEPTION 'First v2 reservation did not claim the turn';
  END IF;

  v_retry := public.reserve_conversation_turn_v2(v_conversation, v_inflight_key, v_fingerprint);
  IF (v_retry->>'reservation_claimed')::BOOLEAN IS DISTINCT FROM FALSE
     OR v_retry->'turn'->>'status' IS DISTINCT FROM 'in_flight' THEN
    RAISE EXCEPTION 'Duplicate v2 in-flight reservation was reported as claimed';
  END IF;

  BEGIN
    PERFORM public.reserve_conversation_turn_v2(v_conversation, v_inflight_key, repeat('f', 64));
    RAISE EXCEPTION 'V2 reservation accepted a conflicting fingerprint';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'V2 reservation accepted a conflicting fingerprint' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE '%Idempotency key reused with a different conversation request%' THEN RAISE; END IF;
  END;

  IF NOT public.release_conversation_turn(v_conversation, v_inflight_key, v_fingerprint) THEN
    RAISE EXCEPTION 'V2 in-flight reservation could not be safely released';
  END IF;
  v_result := public.reserve_conversation_turn_v2(v_conversation, v_inflight_key, v_fingerprint);
  IF (v_result->>'reservation_claimed')::BOOLEAN IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'A safely released v2 turn could not be claimed again';
  END IF;
  PERFORM public.release_conversation_turn(v_conversation, v_inflight_key, v_fingerprint);

  BEGIN
    PERFORM public.reserve_conversation_turn_v2(v_conversation, v_failed_key, 'invalid-fingerprint');
    RAISE EXCEPTION 'V2 reservation accepted an invalid fingerprint';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'V2 reservation accepted an invalid fingerprint' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE '%Conversation turn identity is invalid%' THEN RAISE; END IF;
  END;
  SELECT count(*) INTO v_rows FROM public.conversation_turns
  WHERE conversation_id = v_conversation AND idempotency_key = v_failed_key;
  IF v_rows <> 0 THEN RAISE EXCEPTION 'Failed v2 reservation left a durable row'; END IF;

  v_result := public.reserve_conversation_turn_v2(v_conversation, v_completed_key, v_fingerprint);
  IF (v_result->>'reservation_claimed')::BOOLEAN IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'Completed-replay fixture reservation was not claimed';
  END IF;
  SELECT * INTO v_turn
  FROM jsonb_populate_record(NULL::public.conversation_turns, v_result->'turn');
  PERFORM public.complete_conversation_turn(
    v_conversation, v_completed_key, v_fingerprint, v_messages, v_response
  );
  v_retry := public.reserve_conversation_turn_v2(v_conversation, v_completed_key, v_fingerprint);
  IF (v_retry->>'reservation_claimed')::BOOLEAN IS DISTINCT FROM FALSE
     OR v_retry->'turn'->>'status' IS DISTINCT FROM 'completed'
     OR v_retry->'turn'->'response' IS DISTINCT FROM v_response
     OR v_retry->'turn'->>'id' IS DISTINCT FROM v_turn.id::TEXT THEN
    RAISE EXCEPTION 'Completed v2 replay did not return the original response';
  END IF;

  v_result := public.reserve_conversation_turn_v2(v_conversation, v_released_key, v_fingerprint);
  IF (v_result->>'reservation_claimed')::BOOLEAN IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'Failure-recovery fixture reservation was not claimed';
  END IF;
  IF NOT public.release_conversation_turn(v_conversation, v_released_key, v_fingerprint) THEN
    RAISE EXCEPTION 'Failed v2 turn was not released';
  END IF;
  v_retry := public.reserve_conversation_turn_v2(v_conversation, v_released_key, v_fingerprint);
  IF (v_retry->>'reservation_claimed')::BOOLEAN IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'Released failed turn could not be retried';
  END IF;
  PERFORM public.release_conversation_turn(v_conversation, v_released_key, v_fingerprint);

  v_result := public.reserve_conversation_turn_v2(v_conversation, v_recovery_key, v_fingerprint);
  IF (v_result->>'reservation_claimed')::BOOLEAN IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'Recovery fixture reservation was not claimed';
  END IF;
  PERFORM public.mark_conversation_turn_recovery_required(
    v_conversation, v_recovery_key, v_fingerprint, 'Injected successful external mutation'
  );
  v_retry := public.reserve_conversation_turn_v2(v_conversation, v_recovery_key, v_fingerprint);
  IF (v_retry->>'reservation_claimed')::BOOLEAN IS DISTINCT FROM FALSE
     OR v_retry->'turn'->>'status' IS DISTINCT FROM 'recovery_required'
     OR v_retry->'turn'->>'recovery_reason' IS DISTINCT FROM 'Injected successful external mutation' THEN
    RAISE EXCEPTION 'V2 recovery-required replay was not returned as unclaimed';
  END IF;
END
$$;
RESET ROLE;

-- Stage 4A.1 session initialization coverage. This is sequential and does not
-- prove the concurrent guarantees; use independent PostgreSQL connections for those.
DO $$
DECLARE
  v_secret BYTEA := decode(repeat('a1', 32), 'hex');
  v_other_secret BYTEA := decode(repeat('b2', 32), 'hex');
  v_result TEXT;
  v_session UUID;
  v_started TIMESTAMPTZ;
  v_expires TIMESTAMPTZ;
  v_replay_session UUID;
  v_replay_started TIMESTAMPTZ;
  v_original_origin TEXT;
  v_original_status TEXT;
  v_original_created TIMESTAMPTZ;
  v_original_expires TIMESTAMPTZ;
  v_original_purge TIMESTAMPTZ;
  v_replay_origin TEXT;
  v_replay_status TEXT;
  v_replay_created TIMESTAMPTZ;
  v_replay_expires TIMESTAMPTZ;
  v_replay_purge TIMESTAMPTZ;
  v_expired_origin TEXT;
  v_expired_status TEXT;
  v_expired_session UUID;
  v_expected_expired_session UUID := gen_random_uuid();
  v_expired_created TIMESTAMPTZ;
  v_expired_expires TIMESTAMPTZ;
  v_expired_purge TIMESTAMPTZ;
  v_other_session UUID;
  v_conversation UUID;
  v_replay_conversation UUID;
  v_bound_session UUID;
  v_error_message TEXT;
  v_now TIMESTAMPTZ;
BEGIN
  SELECT result, session_id, session_started_at, expires_at
  INTO v_result, v_session, v_started, v_expires
  FROM public.reserve_demo_session_initialization(v_secret, 'https://demo.example.test');
  IF v_result IS DISTINCT FROM 'created'
     OR v_session IS NULL
     OR v_started IS NULL
     OR v_expires IS DISTINCT FROM v_started + INTERVAL '15 minutes' THEN
    RAISE EXCEPTION 'First initialization did not create one valid 15-minute session mapping';
  END IF;

  SELECT result, session_id, session_started_at
  INTO v_result, v_replay_session, v_replay_started
  FROM public.reserve_demo_session_initialization(v_secret, 'https://demo.example.test');
  IF v_result IS DISTINCT FROM 'replayed'
     OR v_replay_session IS DISTINCT FROM v_session
     OR v_replay_started IS DISTINCT FROM v_started THEN
    RAISE EXCEPTION 'Initialization replay did not preserve the session UUID and start timestamp';
  END IF;

  SELECT origin, status, created_at, expires_at, purge_after
  INTO v_original_origin, v_original_status, v_original_created, v_original_expires, v_original_purge
  FROM public.session_initialization_requests
  WHERE secret_hash = v_secret;
  IF v_original_origin IS DISTINCT FROM 'https://demo.example.test'
     OR v_original_status IS DISTINCT FROM 'active'
     OR v_original_created IS DISTINCT FROM v_started
     OR v_original_expires IS DISTINCT FROM v_expires
     OR v_original_purge IS DISTINCT FROM v_expires + INTERVAL '7 days' THEN
    RAISE EXCEPTION 'Initialization fixture did not contain the expected active origin-bound mapping';
  END IF;

  -- A mismatched-origin request must not run unrelated cleanup either.
  v_now := clock_timestamp() - INTERVAL '16 minutes';
  INSERT INTO public.session_initialization_requests (
    secret_hash, session_id, origin, created_at, expires_at, purge_after, status
  ) VALUES (
    decode(repeat('d4', 32), 'hex'),
    gen_random_uuid(),
    'https://other-stale.example.test',
    v_now,
    v_now + INTERVAL '15 minutes',
    v_now + INTERVAL '15 minutes' + INTERVAL '7 days',
    'active'
  );
  INSERT INTO public.session_initialization_requests (
    secret_hash, session_id, origin, created_at, expires_at, purge_after, status
  ) VALUES (
    decode(repeat('e5', 32), 'hex'),
    v_expected_expired_session,
    'https://bound-expired.example.test',
    v_now,
    v_now + INTERVAL '15 minutes',
    v_now + INTERVAL '15 minutes' + INTERVAL '7 days',
    'active'
  );

  SELECT result, session_id INTO v_result, v_replay_session
  FROM public.reserve_demo_session_initialization(v_secret, 'https://other.example.test');
  IF v_result IS DISTINCT FROM 'rejected' OR v_replay_session IS NOT NULL THEN
    RAISE EXCEPTION 'Initialization secret was accepted from a different origin';
  END IF;
  SELECT origin, status, session_id, created_at, expires_at, purge_after
  INTO v_replay_origin, v_replay_status, v_replay_session, v_replay_created, v_replay_expires, v_replay_purge
  FROM public.session_initialization_requests
  WHERE secret_hash = v_secret;
  IF v_replay_origin IS DISTINCT FROM v_original_origin
     OR v_replay_status IS DISTINCT FROM v_original_status
     OR v_replay_session IS DISTINCT FROM v_session
     OR v_replay_created IS DISTINCT FROM v_original_created
     OR v_replay_expires IS DISTINCT FROM v_original_expires
     OR v_replay_purge IS DISTINCT FROM v_original_purge THEN
    RAISE EXCEPTION 'Rejected mismatched origin changed its initialization mapping';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.session_initialization_requests
    WHERE secret_hash = decode(repeat('d4', 32), 'hex')
      AND status = 'active'
      AND session_id IS NOT NULL
      AND origin = 'https://other-stale.example.test'
      AND created_at = v_now
      AND expires_at = v_now + INTERVAL '15 minutes'
      AND purge_after = v_now + INTERVAL '15 minutes' + INTERVAL '7 days'
  ) THEN
    RAISE EXCEPTION 'Rejected mismatched origin triggered cleanup of another mapping';
  END IF;
  SELECT result INTO v_result
  FROM public.reserve_demo_session_initialization(
    decode(repeat('e5', 32), 'hex'),
    'https://attacker.example.test'
  );
  IF v_result IS DISTINCT FROM 'rejected' THEN
    RAISE EXCEPTION 'Mismatched origin did not reject an expired active mapping';
  END IF;
  SELECT origin, status, session_id, created_at, expires_at, purge_after
  INTO v_expired_origin, v_expired_status, v_expired_session,
       v_expired_created, v_expired_expires, v_expired_purge
  FROM public.session_initialization_requests
  WHERE secret_hash = decode(repeat('e5', 32), 'hex');
  IF v_expired_origin IS DISTINCT FROM 'https://bound-expired.example.test'
     OR v_expired_status IS DISTINCT FROM 'active'
     OR v_expired_session IS DISTINCT FROM v_expected_expired_session
     OR v_expired_created IS DISTINCT FROM v_now
     OR v_expired_expires IS DISTINCT FROM v_now + INTERVAL '15 minutes'
     OR v_expired_purge IS DISTINCT FROM v_now + INTERVAL '15 minutes' + INTERVAL '7 days' THEN
    RAISE EXCEPTION 'Rejected mismatched origin changed an expired active mapping';
  END IF;
  DELETE FROM public.session_initialization_requests
  WHERE secret_hash IN (
    decode(repeat('d4', 32), 'hex'),
    decode(repeat('e5', 32), 'hex')
  );

  SELECT result, session_id INTO v_result, v_other_session
  FROM public.reserve_demo_session_initialization(v_other_secret, 'https://demo.example.test');
  IF v_result IS DISTINCT FROM 'created'
     OR v_other_session IS NULL
     OR v_other_session = v_session THEN
    RAISE EXCEPTION 'Different initialization secrets did not receive distinct sessions';
  END IF;

  SELECT conversation_id, session_id INTO v_conversation, v_bound_session
  FROM public.create_demo_conversation_for_session(v_session);
  IF v_conversation IS NULL OR v_bound_session IS DISTINCT FROM v_session THEN
    RAISE EXCEPTION 'Conversation creation returned an invalid session binding';
  END IF;
  SELECT conversation_id, session_id INTO v_replay_conversation, v_bound_session
  FROM public.create_demo_conversation_for_session(v_session);
  IF v_replay_conversation IS DISTINCT FROM v_conversation
     OR v_bound_session IS DISTINCT FROM v_session THEN
    RAISE EXCEPTION 'Repeated conversation creation did not return the existing conversation';
  END IF;
  SELECT conversation_id, session_id INTO v_replay_conversation, v_bound_session
  FROM public.create_demo_conversation_for_session(v_other_session);
  IF v_replay_conversation IS NULL
     OR v_replay_conversation = v_conversation
     OR v_bound_session IS DISTINCT FROM v_other_session THEN
    RAISE EXCEPTION 'Distinct sessions did not receive distinct conversations';
  END IF;

  v_error_message := NULL;
  BEGIN
    PERFORM 1 FROM public.reserve_demo_session_initialization(decode('aa', 'hex'), 'https://demo.example.test');
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    GET STACKED DIAGNOSTICS v_error_message = MESSAGE_TEXT;
  END;
  IF v_error_message IS DISTINCT FROM 'Session initialization secret hash is invalid' THEN
    RAISE EXCEPTION 'Invalid hash did not produce the expected validation error';
  END IF;

  v_error_message := NULL;
  BEGIN
    PERFORM 1 FROM public.reserve_demo_session_initialization(v_secret, 'https://demo.example.test/path');
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    GET STACKED DIAGNOSTICS v_error_message = MESSAGE_TEXT;
  END;
  IF v_error_message IS DISTINCT FROM 'Session initialization origin is invalid' THEN
    RAISE EXCEPTION 'Non-origin URL did not produce the expected validation error';
  END IF;

  v_error_message := NULL;
  BEGIN
    PERFORM 1 FROM public.reserve_demo_session_initialization(v_secret, NULL);
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    GET STACKED DIAGNOSTICS v_error_message = MESSAGE_TEXT;
  END;
  IF v_error_message IS DISTINCT FROM 'Session initialization origin is invalid' THEN
    RAISE EXCEPTION 'Missing origin did not produce the expected validation error';
  END IF;

  v_error_message := NULL;
  BEGIN
    PERFORM 1 FROM public.create_demo_conversation_for_session(NULL::UUID);
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    GET STACKED DIAGNOSTICS v_error_message = MESSAGE_TEXT;
  END;
  IF v_error_message IS DISTINCT FROM 'Conversation session identity is invalid' THEN
    RAISE EXCEPTION 'Null session UUID did not produce the expected validation error';
  END IF;

  v_now := clock_timestamp() - INTERVAL '16 minutes';
  UPDATE public.session_initialization_requests
  SET created_at = v_now,
      expires_at = v_now + INTERVAL '15 minutes',
      purge_after = v_now + INTERVAL '15 minutes' + INTERVAL '7 days'
  WHERE secret_hash = v_secret;

  SELECT result, session_id INTO v_result, v_replay_session
  FROM public.reserve_demo_session_initialization(v_secret, 'https://demo.example.test');
  IF v_result IS DISTINCT FROM 'expired' OR v_replay_session IS NOT NULL THEN
    RAISE EXCEPTION 'Expired initialization secret was not tombstoned';
  END IF;
  SELECT result, session_id INTO v_result, v_replay_session
  FROM public.reserve_demo_session_initialization(v_secret, 'https://demo.example.test');
  IF v_result IS DISTINCT FROM 'expired' OR v_replay_session IS NOT NULL THEN
    RAISE EXCEPTION 'Expired secret was silently reused during tombstone retention';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.session_initialization_requests r
    WHERE r.secret_hash = v_secret
      AND r.status = 'expired'
      AND r.session_id IS NULL
      AND r.origin IS NULL
      AND r.purge_after > clock_timestamp()
  ) THEN
    RAISE EXCEPTION 'Expired initialization record did not retain a clean seven-day tombstone';
  END IF;

  -- Advance only this synthetic fixture past retention to exercise bounded cleanup.
  v_now := clock_timestamp() - INTERVAL '8 days';
  UPDATE public.session_initialization_requests
  SET created_at = v_now,
      expires_at = v_now + INTERVAL '15 minutes',
      purge_after = v_now + INTERVAL '15 minutes' + INTERVAL '7 days'
  WHERE secret_hash = v_secret;
  SELECT result, session_id INTO v_result, v_replay_session
  FROM public.reserve_demo_session_initialization(v_secret, 'https://demo.example.test');
  IF v_result IS DISTINCT FROM 'created'
     OR v_replay_session IS NULL
     OR v_replay_session = v_session THEN
    RAISE EXCEPTION 'Expired tombstone was not safely purged after its retention period';
  END IF;

  -- 101 expired active mappings and 101 retained tombstones prove that the
  -- separate cleanup RPC remains bounded to 100 rows in each phase.
  WITH fixture AS (
    SELECT clock_timestamp() - INTERVAL '16 minutes' AS created_at
  )
  INSERT INTO public.session_initialization_requests (
    secret_hash, session_id, origin, created_at, expires_at, purge_after, status
  )
  SELECT decode(lpad(to_hex(10000 + g), 64, '0'), 'hex'),
         gen_random_uuid(),
         'https://bounded-active.example.test',
         fixture.created_at,
         fixture.created_at + INTERVAL '15 minutes',
         fixture.created_at + INTERVAL '15 minutes' + INTERVAL '7 days',
         'active'
  FROM generate_series(1, 101) AS g
  CROSS JOIN fixture;

  WITH fixture AS (
    SELECT clock_timestamp() - INTERVAL '8 days' AS created_at
  )
  INSERT INTO public.session_initialization_requests (
    secret_hash, session_id, origin, created_at, expires_at, purge_after, status
  )
  SELECT decode(lpad(to_hex(20000 + g), 64, '0'), 'hex'),
         NULL,
         NULL,
         fixture.created_at,
         fixture.created_at + INTERVAL '15 minutes',
         fixture.created_at + INTERVAL '15 minutes' + INTERVAL '7 days',
         'expired'
  FROM generate_series(1, 101) AS g
  CROSS JOIN fixture;
END
$$;

SET LOCAL ROLE service_role;
DO $$
DECLARE
  v_secret BYTEA := decode(repeat('c3', 32), 'hex');
  v_result TEXT;
  v_session UUID;
  v_started TIMESTAMPTZ;
  v_expires TIMESTAMPTZ;
  v_conversation UUID;
  v_replay UUID;
  v_failed BOOLEAN;
BEGIN
  SELECT result, session_id, session_started_at, expires_at
  INTO v_result, v_session, v_started, v_expires
  FROM public.reserve_demo_session_initialization(v_secret, 'https://demo.example.test');
  IF v_result IS DISTINCT FROM 'created' OR v_session IS NULL OR v_started IS NULL OR v_expires IS NULL THEN
    RAISE EXCEPTION 'service_role could not execute the initialization RPC';
  END IF;
  SELECT conversation_id INTO v_conversation
  FROM public.create_demo_conversation_for_session(v_session);
  SELECT conversation_id INTO v_replay
  FROM public.create_demo_conversation_for_session(v_session);
  IF v_conversation IS NULL OR v_replay IS DISTINCT FROM v_conversation THEN
    RAISE EXCEPTION 'service_role conversation RPC replay did not return one stable conversation';
  END IF;

  v_failed := FALSE;
  BEGIN
    INSERT INTO public.conversations (session_id)
    VALUES ('gate1-direct-service-insert-must-fail');
  EXCEPTION WHEN insufficient_privilege THEN
    v_failed := TRUE;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'service_role directly inserted a conversation'; END IF;

  v_failed := FALSE;
  BEGIN
    PERFORM 1 FROM public.session_initialization_requests;
  EXCEPTION WHEN insufficient_privilege THEN
    v_failed := TRUE;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'service_role directly read initialization records'; END IF;

  PERFORM public.cleanup_expired_demo_session_initializations();
END
$$;
RESET ROLE;

DO $$
DECLARE
  v_active_expired_remaining INTEGER;
  v_old_tombstones_remaining INTEGER;
BEGIN
  SELECT count(*) INTO v_active_expired_remaining
  FROM public.session_initialization_requests r
  WHERE (r.secret_hash = decode(repeat('d4', 32), 'hex')
         OR r.secret_hash IN (
           SELECT decode(lpad(to_hex(10000 + g), 64, '0'), 'hex')
           FROM generate_series(1, 101) AS g
         ))
    AND r.status = 'active'
    AND r.expires_at <= clock_timestamp();
  IF v_active_expired_remaining <> 1 THEN
    RAISE EXCEPTION 'Bounded cleanup should tombstone exactly 100 active rows, leaving 1 of 101';
  END IF;
  IF (
    SELECT count(*)
    FROM public.session_initialization_requests r
    WHERE r.secret_hash IN (
      SELECT decode(lpad(to_hex(10000 + g), 64, '0'), 'hex')
      FROM generate_series(1, 101) AS g
    )
      AND r.status = 'expired'
      AND r.session_id IS NULL
      AND r.origin IS NULL
      AND r.purge_after > clock_timestamp()
  ) <> 100 THEN
    RAISE EXCEPTION 'Bounded cleanup did not preserve all 100 newly created tombstones';
  END IF;

  SELECT count(*) INTO v_old_tombstones_remaining
  FROM public.session_initialization_requests r
  WHERE r.secret_hash IN (
    SELECT decode(lpad(to_hex(20000 + g), 64, '0'), 'hex')
    FROM generate_series(1, 101) AS g
  )
    AND r.status = 'expired'
    AND r.purge_after <= clock_timestamp();
  IF v_old_tombstones_remaining <> 1 THEN
    RAISE EXCEPTION 'Bounded cleanup should purge exactly 100 retained tombstones, leaving 1';
  END IF;
END
$$;

ROLLBACK;
