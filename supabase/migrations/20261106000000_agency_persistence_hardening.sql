-- Agency database hardening for the first persistent prototype.
-- Apply after 20261031000000_initial_agency_schema.sql, once, through Supabase CLI.
-- Supabase CLI owns transaction boundaries; do not embed BEGIN/COMMIT here.
-- Do not run with Supabase anon/authenticated credentials; use the migration role.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
BEGIN
  IF to_regclass('public.properties') IS NULL
     OR to_regclass('public.appointments') IS NULL
     OR to_regclass('public.conversations') IS NULL
     OR to_regclass('public.messages') IS NULL THEN
    RAISE EXCEPTION 'Initial agency schema must be applied before this migration';
  END IF;
  IF to_regprocedure('public.book_viewing_appointment(uuid,timestamp with time zone,timestamp with time zone,text,uuid,uuid,text,text)') IS NULL
     OR to_regprocedure('public.reschedule_viewing_appointment(uuid,timestamp with time zone,timestamp with time zone,text)') IS NULL THEN
    RAISE EXCEPTION 'Initial agency booking procedures must be applied before this migration';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pgcrypto') THEN
    RAISE EXCEPTION 'Required extension pgcrypto is not installed';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'btree_gist') THEN
    RAISE EXCEPTION 'Required extension btree_gist is not installed';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated')
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    RAISE EXCEPTION 'Expected Supabase roles anon, authenticated, and service_role are missing';
  END IF;
END $$;

REVOKE ALL ON FUNCTION update_timestamp_column() FROM PUBLIC, anon, authenticated;

REVOKE ALL PRIVILEGES ON TABLE public.appointments, public.leads, public.conversations,
  public.messages, public.availability_schedules, public.agency_settings
  FROM PUBLIC, anon, authenticated;
REVOKE CREATE ON SCHEMA public FROM PUBLIC, anon, authenticated, service_role;
ALTER TABLE public.appointments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.leads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.availability_schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agency_settings ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  v_table_name TEXT;
  v_columns TEXT;
BEGIN
  FOREACH v_table_name IN ARRAY ARRAY[
    'appointments',
    'leads',
    'conversations',
    'messages',
    'availability_schedules',
    'agency_settings'
  ] LOOP
    SELECT string_agg(format('%I', a.attname), ', ')
    INTO v_columns
    FROM pg_catalog.pg_attribute a
    WHERE a.attrelid = format('public.%I', v_table_name)::regclass
      AND a.attnum > 0
      AND NOT a.attisdropped;
    EXECUTE format(
      'REVOKE INSERT (%1$s), UPDATE (%1$s) ON TABLE public.%2$I FROM PUBLIC, anon, authenticated',
      v_columns,
      v_table_name
    );
  END LOOP;
END
$$;

-- `status`, `last_synced_at` and `last_verified_at` already exist. Do not derive
-- freshness from timestamps until a trustworthy policy is defined.
ALTER TABLE properties
  ADD COLUMN is_demo_sample BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN verification_status TEXT NOT NULL DEFAULT 'unknown'
    CHECK (verification_status IN ('unknown', 'verified', 'conflicted', 'withdrawn'));

CREATE INDEX idx_properties_status_verification_updated
  ON properties(status, verification_status, updated_at DESC);
CREATE INDEX idx_properties_verified_at
  ON properties(last_verified_at DESC) WHERE last_verified_at IS NOT NULL;
CREATE INDEX idx_properties_demo_sample
  ON properties(is_demo_sample, status);
CREATE INDEX idx_appointments_active_time_overlap
  ON appointments USING gist (tstzrange(start_time, end_time, '[)'))
  WHERE status IN ('pending', 'confirmed');

-- Durable turn envelope mirrors IConversationStore and IIdempotencyManager.
CREATE TABLE conversation_turns (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  idempotency_key UUID NOT NULL,
  request_fingerprint CHAR(64) NOT NULL CHECK (request_fingerprint ~ '^[0-9a-f]{64}$'),
  status TEXT NOT NULL DEFAULT 'in_flight'
    CHECK (status IN ('in_flight','completed','recovery_required')),
  response JSONB,
  recovery_reason TEXT,
  reserved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  UNIQUE (conversation_id, idempotency_key),
  CHECK ((status = 'completed') = (response IS NOT NULL AND completed_at IS NOT NULL)),
  CHECK ((status = 'recovery_required') = (recovery_reason IS NOT NULL))
);
CREATE INDEX idx_conversation_turns_status ON conversation_turns(status, reserved_at);
ALTER TABLE messages ADD COLUMN turn_id UUID REFERENCES conversation_turns(id) ON DELETE CASCADE;
ALTER TABLE messages ADD COLUMN turn_ordinal INTEGER CHECK (turn_ordinal IS NULL OR turn_ordinal >= 0);
ALTER TABLE messages ADD CONSTRAINT chk_message_turn_coordinates
  CHECK ((turn_id IS NULL) = (turn_ordinal IS NULL));
CREATE UNIQUE INDEX uq_messages_turn_ordinal ON messages(turn_id, turn_ordinal)
  WHERE turn_id IS NOT NULL;
ALTER TABLE conversation_turns ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE conversation_turns FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE conversation_turns TO service_role;

-- Append-only, purpose-specific consent history. Contact capture and consent
-- must be written in the same application transaction.
CREATE TABLE lead_contact_consent_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  lead_id UUID NOT NULL REFERENCES leads(id) ON DELETE RESTRICT,
  conversation_id UUID REFERENCES conversations(id) ON DELETE SET NULL,
  action TEXT NOT NULL CHECK (action IN ('granted', 'withdrawn')),
  purpose TEXT NOT NULL CHECK (purpose IN ('property_enquiry_follow_up')),
  contact_channel TEXT NOT NULL CHECK (contact_channel IN ('phone', 'email', 'whatsapp', 'any')),
  notice_version TEXT NOT NULL CHECK (length(notice_version) BETWEEN 1 AND 64),
  occurred_at TIMESTAMPTZ NOT NULL,
  captured_by TEXT NOT NULL DEFAULT 'visitor'
    CHECK (captured_by IN ('visitor', 'support_agent', 'system')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_lead_contact_consent_lead_time
  ON lead_contact_consent_events(lead_id, occurred_at DESC);
CREATE INDEX idx_lead_contact_consent_conversation
  ON lead_contact_consent_events(conversation_id) WHERE conversation_id IS NOT NULL;
ALTER TABLE lead_contact_consent_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE lead_contact_consent_events FROM PUBLIC, anon, authenticated;
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE lead_contact_consent_events FROM service_role;
GRANT SELECT, INSERT ON TABLE lead_contact_consent_events TO service_role;

-- Durable mutation key and request fingerprint. A reservation and its booking
-- commit in the same transaction, so no committed in-flight rows are expected.
CREATE TABLE appointment_mutation_requests (
  idempotency_key UUID PRIMARY KEY CHECK (idempotency_key::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  operation TEXT NOT NULL CHECK (operation IN ('book', 'reschedule')),
  request_fingerprint CHAR(64) NOT NULL CHECK (request_fingerprint ~ '^[0-9a-f]{64}$'),
  appointment_id UUID REFERENCES appointments(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  CHECK ((appointment_id IS NULL) = (completed_at IS NULL))
);
CREATE INDEX idx_appointment_mutation_appointment
  ON appointment_mutation_requests(appointment_id) WHERE appointment_id IS NOT NULL;
ALTER TABLE appointment_mutation_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE appointment_mutation_requests FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE appointment_mutation_requests TO service_role;

-- Reject old procedure signatures so all application booking calls must carry
-- a durable UUIDv4 key. The existing schedule locking, local-time, DST,
-- duration, boundary, and capacity checks are retained.
DROP FUNCTION book_viewing_appointment(UUID, TIMESTAMPTZ, TIMESTAMPTZ, TEXT, UUID, UUID, TEXT, TEXT);
CREATE FUNCTION book_viewing_appointment(
  p_lead_id UUID,
  p_start_time TIMESTAMPTZ,
  p_end_time TIMESTAMPTZ,
  p_idempotency_key UUID,
  p_appointment_type TEXT DEFAULT 'in_person_viewing',
  p_property_id UUID DEFAULT NULL,
  p_conversation_id UUID DEFAULT NULL,
  p_meeting_location TEXT DEFAULT NULL,
  p_notes TEXT DEFAULT NULL
) RETURNS appointments
LANGUAGE plpgsql
SET search_path = public, pg_temp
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
  v_schedule availability_schedules%ROWTYPE;
  v_offset_minutes INT;
  v_current_active_bookings INT;
  v_appointment appointments;
  v_existing appointment_mutation_requests%ROWTYPE;
  v_fingerprint CHAR(64);
  v_inserted INTEGER;
BEGIN
  IF p_idempotency_key IS NULL THEN RAISE EXCEPTION 'Idempotency key is required'; END IF;
  v_fingerprint := encode(extensions.digest(convert_to(jsonb_build_object(
    'operation','book','lead_id',p_lead_id,'start_epoch',EXTRACT(EPOCH FROM p_start_time),
    'end_epoch',EXTRACT(EPOCH FROM p_end_time),'appointment_type',p_appointment_type,
    'property_id',p_property_id,'conversation_id',p_conversation_id,
    'meeting_location',p_meeting_location,'notes',p_notes
  )::text, 'UTF8'), 'sha256'), 'hex');

  INSERT INTO appointment_mutation_requests(idempotency_key, operation, request_fingerprint)
    VALUES (p_idempotency_key, 'book', v_fingerprint)
    ON CONFLICT (idempotency_key) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  IF v_inserted = 0 THEN
    SELECT * INTO v_existing FROM appointment_mutation_requests
      WHERE idempotency_key = p_idempotency_key FOR UPDATE;
    IF v_existing.operation <> 'book' OR v_existing.request_fingerprint <> v_fingerprint THEN
      RAISE EXCEPTION 'Idempotency key reused with a different booking request';
    END IF;
    IF v_existing.appointment_id IS NULL THEN RAISE EXCEPTION 'Booking request is incomplete'; END IF;
    SELECT * INTO v_appointment FROM appointments WHERE id = v_existing.appointment_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Idempotent booking record is inconsistent'; END IF;
    RETURN v_appointment;
  END IF;

  IF p_end_time <= p_start_time THEN RAISE EXCEPTION 'Appointment end_time must be strictly after start_time'; END IF;
  SELECT timezone INTO v_agency_tz FROM agency_settings WHERE is_singleton = TRUE;
  IF v_agency_tz IS NULL OR TRIM(v_agency_tz) = '' THEN
    RAISE EXCEPTION 'Agency settings row is missing or unconfigured';
  END IF;
  IF v_agency_tz NOT LIKE '%/%' AND v_agency_tz <> 'UTC' THEN
    RAISE EXCEPTION 'Agency timezone must be a full IANA identifier';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = v_agency_tz) THEN
    RAISE EXCEPTION 'Agency timezone is invalid';
  END IF;
  IF EXTRACT(SECOND FROM p_start_time) <> 0 OR EXTRACT(SECOND FROM p_end_time) <> 0 THEN
    RAISE EXCEPTION 'Appointment times must have zero seconds';
  END IF;
  v_local_start := p_start_time AT TIME ZONE v_agency_tz;
  v_local_end := p_end_time AT TIME ZONE v_agency_tz;
  v_start_offset := EXTRACT(EPOCH FROM ((p_start_time AT TIME ZONE v_agency_tz) - (p_start_time AT TIME ZONE 'UTC')))::int;
  v_end_offset := EXTRACT(EPOCH FROM ((p_end_time AT TIME ZONE v_agency_tz) - (p_end_time AT TIME ZONE 'UTC')))::int;
  IF v_start_offset <> v_end_offset THEN RAISE EXCEPTION 'Appointment crosses a timezone offset transition'; END IF;
  IF v_local_start::date <> v_local_end::date THEN RAISE EXCEPTION 'Appointment crosses local midnight'; END IF;
  v_day_of_week := EXTRACT(DOW FROM v_local_start)::int;
  v_local_start_time := v_local_start::time;
  v_local_end_time := v_local_end::time;
  SELECT * INTO v_schedule FROM availability_schedules
    WHERE day_of_week = v_day_of_week AND is_active
      AND start_time <= v_local_start_time AND end_time >= v_local_end_time
    LIMIT 1 FOR UPDATE;
  IF v_schedule.id IS NULL THEN RAISE EXCEPTION 'Requested slot is outside active availability'; END IF;
  IF (p_end_time - p_start_time) <> (v_schedule.slot_duration_minutes * INTERVAL '1 minute')
     OR (v_local_end - v_local_start) <> (v_schedule.slot_duration_minutes * INTERVAL '1 minute') THEN
    RAISE EXCEPTION 'Appointment duration does not match configured slot duration';
  END IF;
  v_offset_minutes := (EXTRACT(HOUR FROM v_local_start_time)::int * 60 + EXTRACT(MINUTE FROM v_local_start_time)::int)
    - (EXTRACT(HOUR FROM v_schedule.start_time)::int * 60 + EXTRACT(MINUTE FROM v_schedule.start_time)::int);
  IF v_offset_minutes < 0 OR (v_offset_minutes % v_schedule.slot_duration_minutes) <> 0 THEN
    RAISE EXCEPTION 'Appointment start does not align with slot boundaries';
  END IF;
  SELECT COUNT(*) INTO v_current_active_bookings FROM appointments
    WHERE status IN ('pending','confirmed')
      AND tstzrange(start_time,end_time,'[)') && tstzrange(p_start_time,p_end_time,'[)');
  IF v_current_active_bookings >= v_schedule.max_bookings_per_slot THEN
    RAISE EXCEPTION 'Viewing slot capacity exceeded';
  END IF;
  INSERT INTO appointments(lead_id,property_id,conversation_id,appointment_type,start_time,end_time,status,meeting_location,notes)
    VALUES(p_lead_id,p_property_id,p_conversation_id,p_appointment_type,p_start_time,p_end_time,'pending',p_meeting_location,p_notes)
    RETURNING * INTO v_appointment;
  UPDATE appointment_mutation_requests SET appointment_id = v_appointment.id, completed_at = NOW()
    WHERE idempotency_key = p_idempotency_key;
  RETURN v_appointment;
END;
$$;

-- Rescheduling has its own durable key; the nested new booking gets a server-
-- generated key. Retries with the original reschedule key return the same row.
DROP FUNCTION reschedule_viewing_appointment(UUID, TIMESTAMPTZ, TIMESTAMPTZ, TEXT);
CREATE FUNCTION reschedule_viewing_appointment(
  p_appointment_id UUID,
  p_new_start_time TIMESTAMPTZ,
  p_new_end_time TIMESTAMPTZ,
  p_idempotency_key UUID,
  p_notes TEXT DEFAULT NULL
) RETURNS appointments
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_old_appointment appointments;
  v_new_appointment appointments;
  v_existing appointment_mutation_requests%ROWTYPE;
  v_fingerprint CHAR(64);
  v_inserted INTEGER;
BEGIN
  IF p_idempotency_key IS NULL THEN RAISE EXCEPTION 'Idempotency key is required'; END IF;
  v_fingerprint := encode(extensions.digest(convert_to(jsonb_build_object(
    'operation','reschedule','appointment_id',p_appointment_id,
    'new_start_epoch',EXTRACT(EPOCH FROM p_new_start_time),
    'new_end_epoch',EXTRACT(EPOCH FROM p_new_end_time),'notes',p_notes
  )::text, 'UTF8'), 'sha256'), 'hex');
  INSERT INTO appointment_mutation_requests(idempotency_key,operation,request_fingerprint)
    VALUES(p_idempotency_key,'reschedule',v_fingerprint)
    ON CONFLICT(idempotency_key) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  IF v_inserted = 0 THEN
    SELECT * INTO v_existing FROM appointment_mutation_requests WHERE idempotency_key=p_idempotency_key FOR UPDATE;
    IF v_existing.operation <> 'reschedule' OR v_existing.request_fingerprint <> v_fingerprint THEN
      RAISE EXCEPTION 'Idempotency key reused with a different reschedule request';
    END IF;
    IF v_existing.appointment_id IS NULL THEN RAISE EXCEPTION 'Reschedule request is incomplete'; END IF;
    SELECT * INTO v_new_appointment FROM appointments WHERE id=v_existing.appointment_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Idempotent reschedule record is inconsistent'; END IF;
    RETURN v_new_appointment;
  END IF;
  SELECT * INTO v_old_appointment FROM appointments WHERE id=p_appointment_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Appointment not found'; END IF;
  IF v_old_appointment.status NOT IN ('pending','confirmed') THEN
    RAISE EXCEPTION 'Only pending or confirmed appointments can be rescheduled';
  END IF;
  UPDATE appointments SET status='rescheduled',updated_at=NOW() WHERE id=p_appointment_id;
  v_new_appointment := book_viewing_appointment(
    v_old_appointment.lead_id,p_new_start_time,p_new_end_time,gen_random_uuid(),
    v_old_appointment.appointment_type,v_old_appointment.property_id,
    v_old_appointment.conversation_id,v_old_appointment.meeting_location,
    COALESCE(p_notes,v_old_appointment.notes)
  );
  UPDATE appointments SET rescheduled_from_appointment_id=p_appointment_id WHERE id=v_new_appointment.id;
  v_new_appointment.rescheduled_from_appointment_id := p_appointment_id;
  UPDATE appointment_mutation_requests SET appointment_id=v_new_appointment.id,completed_at=NOW()
    WHERE idempotency_key=p_idempotency_key;
  RETURN v_new_appointment;
END;
$$;

REVOKE ALL ON FUNCTION book_viewing_appointment(UUID,TIMESTAMPTZ,TIMESTAMPTZ,UUID,TEXT,UUID,UUID,TEXT,TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION book_viewing_appointment(UUID,TIMESTAMPTZ,TIMESTAMPTZ,UUID,TEXT,UUID,UUID,TEXT,TEXT) TO service_role;
REVOKE ALL ON FUNCTION reschedule_viewing_appointment(UUID,TIMESTAMPTZ,TIMESTAMPTZ,UUID,TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION reschedule_viewing_appointment(UUID,TIMESTAMPTZ,TIMESTAMPTZ,UUID,TEXT) TO service_role;

DO $$
DECLARE
  v_role_name TEXT;
  v_table_name TEXT;
BEGIN
  IF has_schema_privilege('anon', 'public', 'CREATE')
     OR has_schema_privilege('authenticated', 'public', 'CREATE')
     OR has_schema_privilege('service_role', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'A public or application role retains CREATE on schema public';
  END IF;
  FOREACH v_role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    FOREACH v_table_name IN ARRAY ARRAY[
      'appointments',
      'leads',
      'conversations',
      'messages',
      'availability_schedules',
      'agency_settings'
    ] LOOP
      IF has_table_privilege(v_role_name, 'public.' || v_table_name, 'INSERT')
         OR has_table_privilege(v_role_name, 'public.' || v_table_name, 'UPDATE')
         OR has_table_privilege(v_role_name, 'public.' || v_table_name, 'DELETE')
         OR has_table_privilege(v_role_name, 'public.' || v_table_name, 'TRUNCATE')
         OR has_any_column_privilege(v_role_name, 'public.' || v_table_name, 'INSERT')
         OR has_any_column_privilege(v_role_name, 'public.' || v_table_name, 'UPDATE') THEN
        RAISE EXCEPTION '% retains direct write privileges on public.%', v_role_name, v_table_name;
      END IF;
    END LOOP;
  END LOOP;
  IF has_function_privilege(
       'anon',
       'public.book_viewing_appointment(uuid,timestamp with time zone,timestamp with time zone,uuid,text,uuid,uuid,text,text)',
       'EXECUTE'
     )
     OR has_function_privilege(
       'authenticated',
       'public.book_viewing_appointment(uuid,timestamp with time zone,timestamp with time zone,uuid,text,uuid,uuid,text,text)',
       'EXECUTE'
     )
     OR has_function_privilege(
       'anon',
       'public.reschedule_viewing_appointment(uuid,timestamp with time zone,timestamp with time zone,uuid,text)',
       'EXECUTE'
     )
     OR has_function_privilege(
       'authenticated',
       'public.reschedule_viewing_appointment(uuid,timestamp with time zone,timestamp with time zone,uuid,text)',
       'EXECUTE'
     ) THEN
    RAISE EXCEPTION 'A public client role can execute an appointment mutation procedure';
  END IF;
  IF NOT has_function_privilege(
    'service_role',
    'public.book_viewing_appointment(uuid,timestamp with time zone,timestamp with time zone,uuid,text,uuid,uuid,text,text)',
    'EXECUTE'
  ) OR NOT has_function_privilege(
    'service_role',
    'public.reschedule_viewing_appointment(uuid,timestamp with time zone,timestamp with time zone,uuid,text)',
    'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'service_role cannot execute the hardened appointment procedures';
  END IF;
END
$$;

-- Preserve the existing zero-public-access posture for added columns/indexes;
-- new tables have explicit RLS and grants above.
