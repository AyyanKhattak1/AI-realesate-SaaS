-- Procedure-only appointment lifecycle, expiry, confirmation, and cancellation.
-- Apply after 20261107000000_atomic_contact_consent.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
BEGIN
  IF to_regclass('public.appointments') IS NULL
     OR to_regclass('public.availability_schedules') IS NULL
     OR to_regclass('public.appointment_mutation_requests') IS NULL THEN
    RAISE EXCEPTION 'Agency persistence hardening must be applied first';
  END IF;
  IF to_regprocedure('public.book_viewing_appointment(uuid,timestamp with time zone,timestamp with time zone,uuid,text,uuid,uuid,text,text)') IS NULL
     OR to_regprocedure('public.reschedule_viewing_appointment(uuid,timestamp with time zone,timestamp with time zone,uuid,text)') IS NULL THEN
    RAISE EXCEPTION 'Hardened idempotent booking procedures must exist first';
  END IF;
END
$$;

DO $$
DECLARE
  v_role RECORD;
  v_migration_role RECORD;
  v_role_created BOOLEAN := FALSE;
  v_membership_count INTEGER;
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_roles
    WHERE rolname = current_user
      AND (rolcreaterole OR rolsuper)
  ) THEN
    RAISE EXCEPTION 'Migration role % must have CREATEROLE to provision a restricted executor role', current_user;
  END IF;

  SELECT * INTO v_role
  FROM pg_catalog.pg_roles
  WHERE rolname = 'appointment_executor';

  IF FOUND THEN
    IF v_role.rolsuper OR v_role.rolcanlogin OR v_role.rolinherit
       OR v_role.rolcreatedb OR v_role.rolcreaterole
       OR v_role.rolreplication OR v_role.rolbypassrls THEN
      RAISE EXCEPTION 'Refusing to use appointment_executor with unsafe role attributes';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_auth_members
      WHERE roleid = v_role.oid OR member = v_role.oid
    ) THEN
      SELECT * INTO v_migration_role
      FROM pg_catalog.pg_roles
      WHERE rolname = current_user;
      SELECT count(*) INTO v_membership_count
      FROM pg_catalog.pg_auth_members
      WHERE roleid = v_role.oid OR member = v_role.oid;
      IF v_membership_count <> 1
         OR v_migration_role.rolsuper
         OR NOT v_migration_role.rolcreaterole
         OR NOT EXISTS (
           SELECT 1
           FROM pg_catalog.pg_auth_members m
           JOIN pg_catalog.pg_roles bootstrap_role ON bootstrap_role.oid = m.grantor
           WHERE m.member = v_migration_role.oid
             AND m.roleid = v_role.oid
             AND m.grantor = 10::OID
             AND bootstrap_role.rolsuper
             AND m.admin_option
             AND NOT m.inherit_option
             AND NOT m.set_option
         ) THEN
        RAISE EXCEPTION 'Refusing to use appointment_executor with unexpected role memberships';
      END IF;
    END IF;
    IF EXISTS (
      SELECT 1
      FROM pg_catalog.pg_shdepend d
      WHERE d.refclassid = 'pg_catalog.pg_authid'::regclass
        AND d.refobjid = v_role.oid
        AND d.deptype = 'o'
    ) THEN
      RAISE EXCEPTION 'Refusing to use appointment_executor because it owns existing database objects';
    END IF;
    IF EXISTS (
      SELECT 1
      FROM pg_catalog.pg_shdepend d
      WHERE d.refclassid = 'pg_catalog.pg_authid'::regclass
        AND d.refobjid = v_role.oid
        AND d.deptype = 'a'
    ) THEN
      RAISE EXCEPTION 'Refusing to use appointment_executor because it has existing object privileges';
    END IF;
  ELSE
    CREATE ROLE appointment_executor NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    v_role_created := TRUE;
  END IF;

  SELECT * INTO v_role
  FROM pg_catalog.pg_roles
  WHERE rolname = 'appointment_executor';
  IF NOT FOUND
     OR v_role.rolsuper OR v_role.rolcanlogin OR v_role.rolinherit
     OR v_role.rolcreatedb OR v_role.rolcreaterole
     OR v_role.rolreplication OR v_role.rolbypassrls THEN
    RAISE EXCEPTION 'appointment_executor was not created with restricted role attributes';
  END IF;
  SELECT * INTO v_migration_role
  FROM pg_catalog.pg_roles
  WHERE rolname = current_user;
  SELECT count(*) INTO v_membership_count
  FROM pg_catalog.pg_auth_members
  WHERE roleid = v_role.oid OR member = v_role.oid;
  IF v_membership_count > 1
     OR (v_membership_count = 1 AND (
       v_migration_role.rolsuper
       OR NOT v_migration_role.rolcreaterole
       OR NOT EXISTS (
         SELECT 1
         FROM pg_catalog.pg_auth_members m
         JOIN pg_catalog.pg_roles bootstrap_role ON bootstrap_role.oid = m.grantor
         WHERE m.member = v_migration_role.oid
           AND m.roleid = v_role.oid
           AND m.grantor = 10::OID
           AND bootstrap_role.rolsuper
           AND m.admin_option
           AND NOT m.inherit_option
           AND NOT m.set_option
       )
     ))
     OR (v_role_created AND v_migration_role.rolcreaterole
         AND NOT v_migration_role.rolsuper AND v_membership_count <> 1) THEN
    RAISE EXCEPTION 'appointment_executor has unexpected role memberships';
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO appointment_executor;
GRANT CREATE ON SCHEMA public TO appointment_executor;

ALTER TABLE public.appointments
  ADD COLUMN pending_expires_at TIMESTAMPTZ;

UPDATE public.appointments
SET pending_expires_at = created_at + INTERVAL '15 minutes'
WHERE status = 'pending';

ALTER TABLE public.appointments
  ADD CONSTRAINT chk_appointment_pending_expiration
  CHECK ((status = 'pending') = (pending_expires_at IS NOT NULL));

CREATE INDEX idx_appointments_pending_expiry
  ON public.appointments(pending_expires_at)
  WHERE status = 'pending';

ALTER TABLE public.appointment_mutation_requests
  DROP CONSTRAINT appointment_mutation_requests_operation_check;
ALTER TABLE public.appointment_mutation_requests
  ADD CONSTRAINT appointment_mutation_requests_operation_check
  CHECK (operation IN ('book', 'reschedule', 'confirm', 'cancel'));

CREATE FUNCTION public.enforce_appointment_lifecycle()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending' THEN
      RAISE EXCEPTION 'Appointments must be created as pending reservations';
    END IF;
    IF NEW.pending_expires_at IS NULL THEN
      NEW.pending_expires_at := clock_timestamp() + INTERVAL '15 minutes';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT (
      (OLD.status = 'pending' AND NEW.status IN ('confirmed', 'cancelled', 'rescheduled'))
      OR (OLD.status = 'confirmed' AND NEW.status IN ('cancelled', 'rescheduled', 'completed', 'no_show'))
    ) THEN
      RAISE EXCEPTION 'Invalid appointment lifecycle transition: % -> %', OLD.status, NEW.status;
    END IF;
    IF NEW.status <> 'pending' THEN
      NEW.pending_expires_at := NULL;
    END IF;
  ELSIF OLD.status = 'pending' AND NEW.pending_expires_at IS DISTINCT FROM OLD.pending_expires_at THEN
    RAISE EXCEPTION 'A pending reservation expiration cannot be extended or changed';
  END IF;

  IF NEW.status = 'pending' AND NEW.pending_expires_at IS NULL THEN
    RAISE EXCEPTION 'Pending appointments require an expiration time';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER trg_appointments_lifecycle
  BEFORE INSERT OR UPDATE OF status, pending_expires_at ON public.appointments
  FOR EACH ROW EXECUTE FUNCTION public.enforce_appointment_lifecycle();

ALTER TABLE public.appointments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.appointment_mutation_requests ENABLE ROW LEVEL SECURITY;
CREATE POLICY appointment_executor_manages_appointments
  ON public.appointments FOR ALL TO appointment_executor
  USING (TRUE) WITH CHECK (TRUE);
CREATE POLICY appointment_executor_manages_mutations
  ON public.appointment_mutation_requests FOR ALL TO appointment_executor
  USING (TRUE) WITH CHECK (TRUE);
CREATE POLICY appointment_executor_locks_schedules
  ON public.availability_schedules FOR SELECT TO appointment_executor USING (TRUE);
CREATE POLICY appointment_executor_updates_schedules
  ON public.availability_schedules FOR UPDATE TO appointment_executor USING (TRUE) WITH CHECK (TRUE);
CREATE POLICY appointment_executor_reads_settings
  ON public.agency_settings FOR SELECT TO appointment_executor USING (TRUE);

GRANT SELECT, INSERT, UPDATE ON TABLE public.appointments TO appointment_executor;
GRANT SELECT, INSERT, UPDATE ON TABLE public.appointment_mutation_requests TO appointment_executor;
GRANT SELECT, UPDATE ON TABLE public.availability_schedules TO appointment_executor;
GRANT SELECT ON TABLE public.agency_settings TO appointment_executor;
GRANT EXECUTE ON FUNCTION extensions.digest(BYTEA, TEXT) TO appointment_executor;
GRANT EXECUTE ON FUNCTION public.update_timestamp_column() TO appointment_executor;

CREATE OR REPLACE FUNCTION public.book_viewing_appointment(
  p_lead_id UUID,
  p_start_time TIMESTAMPTZ,
  p_end_time TIMESTAMPTZ,
  p_idempotency_key UUID,
  p_appointment_type TEXT DEFAULT 'in_person_viewing',
  p_property_id UUID DEFAULT NULL,
  p_conversation_id UUID DEFAULT NULL,
  p_meeting_location TEXT DEFAULT NULL,
  p_notes TEXT DEFAULT NULL
) RETURNS public.appointments
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_agency_tz TEXT;
  v_local_start TIMESTAMP;
  v_local_end TIMESTAMP;
  v_start_offset INT;
  v_end_offset INT;
  v_day_of_week INT;
  v_local_start_time TIME;
  v_local_end_time TIME;
  v_schedule public.availability_schedules%ROWTYPE;
  v_offset_minutes INT;
  v_current_active_bookings INT;
  v_appointment public.appointments%ROWTYPE;
  v_existing public.appointment_mutation_requests%ROWTYPE;
  v_fingerprint CHAR(64);
  v_inserted INTEGER;
BEGIN
  IF p_idempotency_key IS NULL THEN RAISE EXCEPTION 'Idempotency key is required'; END IF;
  v_fingerprint := encode(extensions.digest(convert_to(jsonb_build_object(
    'operation', 'book', 'lead_id', p_lead_id,
    'start_epoch', EXTRACT(EPOCH FROM p_start_time),
    'end_epoch', EXTRACT(EPOCH FROM p_end_time),
    'appointment_type', p_appointment_type, 'property_id', p_property_id,
    'conversation_id', p_conversation_id, 'meeting_location', p_meeting_location,
    'notes', p_notes
  )::TEXT, 'UTF8'), 'sha256'), 'hex');

  INSERT INTO public.appointment_mutation_requests(idempotency_key, operation, request_fingerprint)
  VALUES (p_idempotency_key, 'book', v_fingerprint)
  ON CONFLICT (idempotency_key) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  IF v_inserted = 0 THEN
    SELECT * INTO v_existing FROM public.appointment_mutation_requests
    WHERE idempotency_key = p_idempotency_key FOR UPDATE;
    IF v_existing.operation <> 'book' OR v_existing.request_fingerprint <> v_fingerprint THEN
      RAISE EXCEPTION 'Idempotency key reused with a different booking request';
    END IF;
    IF v_existing.appointment_id IS NULL THEN RAISE EXCEPTION 'Booking request is incomplete'; END IF;
    SELECT * INTO v_appointment FROM public.appointments WHERE id = v_existing.appointment_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Idempotent booking record is inconsistent'; END IF;
    RETURN v_appointment;
  END IF;

  IF p_end_time <= p_start_time THEN RAISE EXCEPTION 'Appointment end_time must be after start_time'; END IF;
  SELECT timezone INTO v_agency_tz FROM public.agency_settings WHERE is_singleton = TRUE;
  IF v_agency_tz IS NULL OR btrim(v_agency_tz) = '' THEN
    RAISE EXCEPTION 'Agency settings row is missing or unconfigured';
  END IF;
  IF v_agency_tz NOT LIKE '%/%' AND v_agency_tz <> 'UTC' THEN
    RAISE EXCEPTION 'Agency timezone must be a full IANA identifier';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names WHERE name = v_agency_tz) THEN
    RAISE EXCEPTION 'Agency timezone is invalid';
  END IF;
  IF EXTRACT(SECOND FROM p_start_time) <> 0 OR EXTRACT(SECOND FROM p_end_time) <> 0 THEN
    RAISE EXCEPTION 'Appointment times must have zero seconds';
  END IF;
  v_local_start := p_start_time AT TIME ZONE v_agency_tz;
  v_local_end := p_end_time AT TIME ZONE v_agency_tz;
  v_start_offset := EXTRACT(EPOCH FROM ((p_start_time AT TIME ZONE v_agency_tz) - (p_start_time AT TIME ZONE 'UTC')))::INT;
  v_end_offset := EXTRACT(EPOCH FROM ((p_end_time AT TIME ZONE v_agency_tz) - (p_end_time AT TIME ZONE 'UTC')))::INT;
  IF v_start_offset <> v_end_offset THEN RAISE EXCEPTION 'Appointment crosses a timezone offset transition'; END IF;
  IF v_local_start::DATE <> v_local_end::DATE THEN RAISE EXCEPTION 'Appointment crosses local midnight'; END IF;
  v_day_of_week := EXTRACT(DOW FROM v_local_start)::INT;
  v_local_start_time := v_local_start::TIME;
  v_local_end_time := v_local_end::TIME;

  SELECT * INTO v_schedule FROM public.availability_schedules
  WHERE day_of_week = v_day_of_week AND is_active
    AND start_time <= v_local_start_time AND end_time >= v_local_end_time
  ORDER BY max_bookings_per_slot DESC
  LIMIT 1 FOR UPDATE;
  IF v_schedule.id IS NULL THEN RAISE EXCEPTION 'Requested slot is outside active availability'; END IF;
  IF (p_end_time - p_start_time) <> v_schedule.slot_duration_minutes * INTERVAL '1 minute'
     OR (v_local_end - v_local_start) <> v_schedule.slot_duration_minutes * INTERVAL '1 minute' THEN
    RAISE EXCEPTION 'Appointment duration does not match configured slot duration';
  END IF;
  v_offset_minutes := (EXTRACT(HOUR FROM v_local_start_time)::INT * 60 + EXTRACT(MINUTE FROM v_local_start_time)::INT)
    - (EXTRACT(HOUR FROM v_schedule.start_time)::INT * 60 + EXTRACT(MINUTE FROM v_schedule.start_time)::INT);
  IF v_offset_minutes < 0 OR v_offset_minutes % v_schedule.slot_duration_minutes <> 0 THEN
    RAISE EXCEPTION 'Appointment start does not align with slot boundaries';
  END IF;

  SELECT COUNT(*) INTO v_current_active_bookings FROM public.appointments
  WHERE (status = 'confirmed' OR (status = 'pending' AND pending_expires_at > clock_timestamp()))
    AND tstzrange(start_time, end_time, '[)') && tstzrange(p_start_time, p_end_time, '[)');
  IF v_current_active_bookings >= v_schedule.max_bookings_per_slot THEN
    RAISE EXCEPTION 'Viewing slot capacity exceeded';
  END IF;

  INSERT INTO public.appointments (
    lead_id, property_id, conversation_id, appointment_type, start_time, end_time,
    status, pending_expires_at, meeting_location, notes
  )
  VALUES (
    p_lead_id, p_property_id, p_conversation_id, p_appointment_type, p_start_time, p_end_time,
    'pending', clock_timestamp() + INTERVAL '15 minutes', p_meeting_location, p_notes
  )
  RETURNING * INTO v_appointment;
  UPDATE public.appointment_mutation_requests
  SET appointment_id = v_appointment.id, completed_at = clock_timestamp()
  WHERE idempotency_key = p_idempotency_key;
  RETURN v_appointment;
END
$$;

CREATE OR REPLACE FUNCTION public.reschedule_viewing_appointment(
  p_appointment_id UUID,
  p_new_start_time TIMESTAMPTZ,
  p_new_end_time TIMESTAMPTZ,
  p_idempotency_key UUID,
  p_notes TEXT DEFAULT NULL
) RETURNS public.appointments
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_old_appointment public.appointments%ROWTYPE;
  v_new_appointment public.appointments%ROWTYPE;
  v_existing public.appointment_mutation_requests%ROWTYPE;
  v_fingerprint CHAR(64);
  v_inserted INTEGER;
BEGIN
  IF p_idempotency_key IS NULL THEN RAISE EXCEPTION 'Idempotency key is required'; END IF;
  v_fingerprint := encode(extensions.digest(convert_to(jsonb_build_object(
    'operation', 'reschedule', 'appointment_id', p_appointment_id,
    'new_start_epoch', EXTRACT(EPOCH FROM p_new_start_time),
    'new_end_epoch', EXTRACT(EPOCH FROM p_new_end_time), 'notes', p_notes
  )::TEXT, 'UTF8'), 'sha256'), 'hex');
  INSERT INTO public.appointment_mutation_requests(idempotency_key, operation, request_fingerprint)
  VALUES (p_idempotency_key, 'reschedule', v_fingerprint)
  ON CONFLICT (idempotency_key) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  IF v_inserted = 0 THEN
    SELECT * INTO v_existing FROM public.appointment_mutation_requests
    WHERE idempotency_key = p_idempotency_key FOR UPDATE;
    IF v_existing.operation <> 'reschedule' OR v_existing.request_fingerprint <> v_fingerprint THEN
      RAISE EXCEPTION 'Idempotency key reused with a different reschedule request';
    END IF;
    IF v_existing.appointment_id IS NULL THEN RAISE EXCEPTION 'Reschedule request is incomplete'; END IF;
    SELECT * INTO v_new_appointment FROM public.appointments WHERE id = v_existing.appointment_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Idempotent reschedule record is inconsistent'; END IF;
    RETURN v_new_appointment;
  END IF;

  SELECT * INTO v_old_appointment FROM public.appointments
  WHERE id = p_appointment_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Appointment not found'; END IF;
  IF v_old_appointment.status NOT IN ('pending', 'confirmed') THEN
    RAISE EXCEPTION 'Only pending or confirmed appointments can be rescheduled';
  END IF;
  IF v_old_appointment.status = 'pending'
     AND v_old_appointment.pending_expires_at <= clock_timestamp() THEN
    RAISE EXCEPTION 'Expired pending appointments cannot be rescheduled';
  END IF;

  UPDATE public.appointments SET status = 'rescheduled' WHERE id = p_appointment_id;
  v_new_appointment := public.book_viewing_appointment(
    v_old_appointment.lead_id, p_new_start_time, p_new_end_time, gen_random_uuid(),
    v_old_appointment.appointment_type, v_old_appointment.property_id,
    v_old_appointment.conversation_id, v_old_appointment.meeting_location,
    COALESCE(p_notes, v_old_appointment.notes)
  );
  UPDATE public.appointments
  SET rescheduled_from_appointment_id = p_appointment_id
  WHERE id = v_new_appointment.id;
  v_new_appointment.rescheduled_from_appointment_id := p_appointment_id;
  UPDATE public.appointment_mutation_requests
  SET appointment_id = v_new_appointment.id, completed_at = clock_timestamp()
  WHERE idempotency_key = p_idempotency_key;
  RETURN v_new_appointment;
END
$$;

CREATE FUNCTION public.confirm_viewing_appointment(
  p_appointment_id UUID,
  p_idempotency_key UUID
) RETURNS public.appointments
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_appointment public.appointments%ROWTYPE;
  v_existing public.appointment_mutation_requests%ROWTYPE;
  v_fingerprint CHAR(64);
  v_inserted INTEGER;
BEGIN
  IF p_idempotency_key IS NULL THEN RAISE EXCEPTION 'Idempotency key is required'; END IF;
  v_fingerprint := encode(extensions.digest(convert_to(jsonb_build_object(
    'operation', 'confirm', 'appointment_id', p_appointment_id
  )::TEXT, 'UTF8'), 'sha256'), 'hex');
  INSERT INTO public.appointment_mutation_requests(idempotency_key, operation, request_fingerprint)
  VALUES (p_idempotency_key, 'confirm', v_fingerprint)
  ON CONFLICT (idempotency_key) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  IF v_inserted = 0 THEN
    SELECT * INTO v_existing FROM public.appointment_mutation_requests
    WHERE idempotency_key = p_idempotency_key FOR UPDATE;
    IF v_existing.operation <> 'confirm' OR v_existing.request_fingerprint <> v_fingerprint THEN
      RAISE EXCEPTION 'Idempotency key reused with a different confirmation request';
    END IF;
    SELECT * INTO v_appointment FROM public.appointments WHERE id = v_existing.appointment_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Idempotent confirmation record is inconsistent'; END IF;
    RETURN v_appointment;
  END IF;

  SELECT * INTO v_appointment FROM public.appointments
  WHERE id = p_appointment_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Appointment not found'; END IF;
  IF v_appointment.status = 'pending' THEN
    IF v_appointment.pending_expires_at <= clock_timestamp() THEN
      RAISE EXCEPTION 'Pending reservation has expired';
    END IF;
    UPDATE public.appointments SET status = 'confirmed' WHERE id = p_appointment_id
    RETURNING * INTO v_appointment;
  ELSIF v_appointment.status <> 'confirmed' THEN
    RAISE EXCEPTION 'Only pending or confirmed appointments can be confirmed';
  END IF;
  UPDATE public.appointment_mutation_requests
  SET appointment_id = v_appointment.id, completed_at = clock_timestamp()
  WHERE idempotency_key = p_idempotency_key;
  RETURN v_appointment;
END
$$;

CREATE FUNCTION public.cancel_viewing_appointment(
  p_appointment_id UUID,
  p_idempotency_key UUID,
  p_cancellation_reason TEXT DEFAULT NULL
) RETURNS public.appointments
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_appointment public.appointments%ROWTYPE;
  v_existing public.appointment_mutation_requests%ROWTYPE;
  v_fingerprint CHAR(64);
  v_inserted INTEGER;
BEGIN
  IF p_idempotency_key IS NULL THEN RAISE EXCEPTION 'Idempotency key is required'; END IF;
  IF p_cancellation_reason IS NOT NULL AND length(p_cancellation_reason) > 500 THEN
    RAISE EXCEPTION 'Cancellation reason is too long';
  END IF;
  v_fingerprint := encode(extensions.digest(convert_to(jsonb_build_object(
    'operation', 'cancel', 'appointment_id', p_appointment_id,
    'cancellation_reason', p_cancellation_reason
  )::TEXT, 'UTF8'), 'sha256'), 'hex');
  INSERT INTO public.appointment_mutation_requests(idempotency_key, operation, request_fingerprint)
  VALUES (p_idempotency_key, 'cancel', v_fingerprint)
  ON CONFLICT (idempotency_key) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  IF v_inserted = 0 THEN
    SELECT * INTO v_existing FROM public.appointment_mutation_requests
    WHERE idempotency_key = p_idempotency_key FOR UPDATE;
    IF v_existing.operation <> 'cancel' OR v_existing.request_fingerprint <> v_fingerprint THEN
      RAISE EXCEPTION 'Idempotency key reused with a different cancellation request';
    END IF;
    SELECT * INTO v_appointment FROM public.appointments WHERE id = v_existing.appointment_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Idempotent cancellation record is inconsistent'; END IF;
    RETURN v_appointment;
  END IF;

  SELECT * INTO v_appointment FROM public.appointments
  WHERE id = p_appointment_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Appointment not found'; END IF;
  IF v_appointment.status = 'rescheduled' THEN
    RAISE EXCEPTION 'A rescheduled appointment cannot be cancelled';
  ELSIF v_appointment.status = 'cancelled' THEN
    NULL;
  ELSIF v_appointment.status IN ('pending', 'confirmed') THEN
    UPDATE public.appointments
    SET status = 'cancelled', cancellation_reason = p_cancellation_reason
    WHERE id = p_appointment_id
    RETURNING * INTO v_appointment;
  ELSE
    RAISE EXCEPTION 'This appointment lifecycle state cannot be cancelled';
  END IF;
  UPDATE public.appointment_mutation_requests
  SET appointment_id = v_appointment.id, completed_at = clock_timestamp()
  WHERE idempotency_key = p_idempotency_key;
  RETURN v_appointment;
END
$$;

CREATE FUNCTION public.expire_pending_viewing_appointments()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_expired_count INTEGER;
BEGIN
  UPDATE public.appointments
  SET status = 'cancelled', cancellation_reason = 'reservation_expired'
  WHERE status = 'pending' AND pending_expires_at <= clock_timestamp();
  GET DIAGNOSTICS v_expired_count = ROW_COUNT;
  RETURN v_expired_count;
END
$$;

REVOKE ALL ON FUNCTION public.enforce_appointment_lifecycle()
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.book_viewing_appointment(UUID, TIMESTAMPTZ, TIMESTAMPTZ, UUID, TEXT, UUID, UUID, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reschedule_viewing_appointment(UUID, TIMESTAMPTZ, TIMESTAMPTZ, UUID, TEXT)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.confirm_viewing_appointment(UUID, UUID)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.cancel_viewing_appointment(UUID, UUID, TEXT)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.expire_pending_viewing_appointments()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.book_viewing_appointment(UUID, TIMESTAMPTZ, TIMESTAMPTZ, UUID, TEXT, UUID, UUID, TEXT, TEXT)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.reschedule_viewing_appointment(UUID, TIMESTAMPTZ, TIMESTAMPTZ, UUID, TEXT)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.confirm_viewing_appointment(UUID, UUID)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.cancel_viewing_appointment(UUID, UUID, TEXT)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.expire_pending_viewing_appointments()
  TO service_role;

DO $$
DECLARE
  v_migration_role NAME := current_user;
  v_migration_is_superuser BOOLEAN;
BEGIN
  IF v_migration_role = 'appointment_executor' THEN
    RAISE EXCEPTION 'Migration role cannot be appointment_executor';
  END IF;

  SELECT rolsuper INTO v_migration_is_superuser
  FROM pg_catalog.pg_roles WHERE rolname = v_migration_role;
  IF NOT v_migration_is_superuser THEN
    -- Keep this migration's SET-capable grant distinct from the immutable
    -- bootstrap-superuser CREATEROLE membership created with the role.
    EXECUTE format(
      'GRANT appointment_executor TO %1$I WITH ADMIN FALSE, INHERIT FALSE, SET TRUE GRANTED BY %1$I',
      v_migration_role
    );
  END IF;
  EXECUTE 'ALTER FUNCTION public.enforce_appointment_lifecycle() OWNER TO appointment_executor';
  EXECUTE 'ALTER FUNCTION public.book_viewing_appointment(UUID, TIMESTAMPTZ, TIMESTAMPTZ, UUID, TEXT, UUID, UUID, TEXT, TEXT) OWNER TO appointment_executor';
  EXECUTE 'ALTER FUNCTION public.reschedule_viewing_appointment(UUID, TIMESTAMPTZ, TIMESTAMPTZ, UUID, TEXT) OWNER TO appointment_executor';
  EXECUTE 'ALTER FUNCTION public.confirm_viewing_appointment(UUID, UUID) OWNER TO appointment_executor';
  EXECUTE 'ALTER FUNCTION public.cancel_viewing_appointment(UUID, UUID, TEXT) OWNER TO appointment_executor';
  EXECUTE 'ALTER FUNCTION public.expire_pending_viewing_appointments() OWNER TO appointment_executor';
  IF NOT v_migration_is_superuser THEN
    EXECUTE format(
      'REVOKE appointment_executor FROM %1$I GRANTED BY %1$I',
      v_migration_role
    );
  END IF;
END
$$;
REVOKE CREATE ON SCHEMA public FROM appointment_executor;

REVOKE ALL PRIVILEGES ON TABLE public.appointments, public.appointment_mutation_requests
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.appointments TO service_role;
REVOKE ALL ON FUNCTION public.update_timestamp_column() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.update_timestamp_column() TO appointment_executor;

DO $$
BEGIN
  IF has_table_privilege('service_role', 'public.appointments', 'INSERT')
     OR has_table_privilege('service_role', 'public.appointments', 'UPDATE')
     OR has_table_privilege('service_role', 'public.appointments', 'DELETE')
     OR has_table_privilege('service_role', 'public.appointments', 'TRUNCATE') THEN
    RAISE EXCEPTION 'service_role retains direct appointment DML privileges';
  END IF;
  IF has_any_column_privilege('service_role', 'public.appointments', 'INSERT')
     OR has_any_column_privilege('service_role', 'public.appointments', 'UPDATE')
     OR has_table_privilege('service_role', 'public.appointment_mutation_requests', 'INSERT')
     OR has_table_privilege('service_role', 'public.appointment_mutation_requests', 'UPDATE')
     OR has_table_privilege('service_role', 'public.appointment_mutation_requests', 'DELETE')
     OR has_table_privilege('service_role', 'public.appointment_mutation_requests', 'TRUNCATE')
     OR has_any_column_privilege('service_role', 'public.appointment_mutation_requests', 'INSERT')
     OR has_any_column_privilege('service_role', 'public.appointment_mutation_requests', 'UPDATE') THEN
    RAISE EXCEPTION 'service_role retains a direct appointment or idempotency write path';
  END IF;
  IF has_function_privilege('anon', 'public.book_viewing_appointment(uuid,timestamp with time zone,timestamp with time zone,uuid,text,uuid,uuid,text,text)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.book_viewing_appointment(uuid,timestamp with time zone,timestamp with time zone,uuid,text,uuid,uuid,text,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Public client roles can execute the booking procedure';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
    WHERE p.oid IN (
      'public.book_viewing_appointment(uuid,timestamp with time zone,timestamp with time zone,uuid,text,uuid,uuid,text,text)'::regprocedure,
      'public.reschedule_viewing_appointment(uuid,timestamp with time zone,timestamp with time zone,uuid,text)'::regprocedure,
      'public.confirm_viewing_appointment(uuid,uuid)'::regprocedure,
      'public.cancel_viewing_appointment(uuid,uuid,text)'::regprocedure,
      'public.expire_pending_viewing_appointments()'::regprocedure
    )
      AND (
        NOT p.prosecdef
        OR r.rolname <> 'appointment_executor'
        OR p.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, public']::TEXT[]
      )
  ) THEN
    RAISE EXCEPTION 'Appointment procedures do not have the required owner and fixed search_path';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc p
    WHERE p.oid IN (
      'public.book_viewing_appointment(uuid,timestamp with time zone,timestamp with time zone,uuid,text,uuid,uuid,text,text)'::regprocedure,
      'public.reschedule_viewing_appointment(uuid,timestamp with time zone,timestamp with time zone,uuid,text)'::regprocedure,
      'public.confirm_viewing_appointment(uuid,uuid)'::regprocedure,
      'public.cancel_viewing_appointment(uuid,uuid,text)'::regprocedure,
      'public.expire_pending_viewing_appointments()'::regprocedure
    )
      AND (
        has_function_privilege('anon', p.oid, 'EXECUTE')
        OR has_function_privilege('authenticated', p.oid, 'EXECUTE')
      )
  ) THEN
    RAISE EXCEPTION 'A public client role can execute an appointment mutation procedure';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM unnest(ARRAY['anon', 'authenticated']) AS r(role_name)
    CROSS JOIN unnest(ARRAY[
      'public.appointments',
      'public.appointment_mutation_requests'
    ]) AS t(table_name)
    WHERE has_table_privilege(r.role_name, t.table_name, 'INSERT')
       OR has_table_privilege(r.role_name, t.table_name, 'UPDATE')
       OR has_table_privilege(r.role_name, t.table_name, 'DELETE')
       OR has_table_privilege(r.role_name, t.table_name, 'TRUNCATE')
       OR has_any_column_privilege(r.role_name, t.table_name, 'INSERT')
       OR has_any_column_privilege(r.role_name, t.table_name, 'UPDATE')
  ) THEN
    RAISE EXCEPTION 'anon or authenticated retains direct appointment write privileges';
  END IF;
  IF NOT has_function_privilege(
    'service_role',
    'public.book_viewing_appointment(uuid,timestamp with time zone,timestamp with time zone,uuid,text,uuid,uuid,text,text)',
    'EXECUTE'
  ) OR NOT has_function_privilege(
    'service_role',
    'public.reschedule_viewing_appointment(uuid,timestamp with time zone,timestamp with time zone,uuid,text)',
    'EXECUTE'
  ) OR NOT has_function_privilege(
    'service_role',
    'public.confirm_viewing_appointment(uuid,uuid)',
    'EXECUTE'
  ) OR NOT has_function_privilege(
    'service_role',
    'public.cancel_viewing_appointment(uuid,uuid,text)',
    'EXECUTE'
  ) OR NOT has_function_privilege(
    'service_role',
    'public.expire_pending_viewing_appointments()',
    'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'service_role cannot execute all appointment procedures';
  END IF;
END
$$;
