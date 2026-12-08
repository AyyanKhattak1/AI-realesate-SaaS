-- ==============================================================================
-- UqabAI Real Estate AI Assistant - Dedicated Agency Database Schema
-- Migration: 20261031000000_initial_agency_schema.sql
-- 
-- Architectural Model: Dedicated Supabase project / PostgreSQL database per agency.
-- Security & Access Model:
-- - All agency business records reside exclusively in this isolated database.
-- - No cross-tenant agency_id columns or cross-tenant foreign keys.
-- - All application data access is mediated through trusted Next.js backend services.
-- - ZERO DIRECT ANONYMOUS ACCESS: The browser client never connects directly to Supabase.
--   Row Level Security (RLS) is enabled on all tables, and no public anon policies exist.
-- - INVARIANT: All appointment creation and rescheduling must execute through
--   book_viewing_appointment() and reschedule_viewing_appointment(). Direct backend
--   inserts into appointments are strictly prohibited.
-- ==============================================================================

-- Enable essential extensions
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pgcrypto";
CREATE EXTENSION IF NOT EXISTS "btree_gist";

-- Define custom range type for time of day (used for exclusion constraints on schedules)
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'timerange') THEN
        CREATE TYPE timerange AS RANGE (
            subtype = time
        );
    END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 0. Schema Migration Version Tracking
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS _schema_migrations (
    version VARCHAR(64) PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    checksum VARCHAR(64) NOT NULL
);

-- ------------------------------------------------------------------------------
-- 1. Helper Functions & Triggers
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION update_timestamp_column()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ------------------------------------------------------------------------------
-- 2. Agency Settings & Identity (Enforced Singleton with UUID PK)
-- ------------------------------------------------------------------------------
-- Database-level singleton constraint: id is UUID Primary Key, is_singleton defaults to TRUE,
-- is CHECK-constrained to TRUE, and has a UNIQUE constraint, guaranteeing that at most one row can ever exist.
-- NOTE: timezone has NO default. Provisioning must explicitly supply a valid IANA timezone.
CREATE TABLE agency_settings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    is_singleton BOOLEAN NOT NULL DEFAULT TRUE CHECK (is_singleton = TRUE),
    agency_name TEXT NOT NULL,
    brand_color TEXT DEFAULT '#0f172a',
    logo_url TEXT,
    primary_contact_email TEXT,
    primary_contact_phone TEXT,
    timezone TEXT NOT NULL,
    default_currency VARCHAR(3) NOT NULL DEFAULT 'USD',
    
    -- Assistant Persona & Behavioral Instructions
    assistant_name TEXT NOT NULL DEFAULT 'UqabAI Assistant',
    assistant_instructions TEXT,
    assistant_personality TEXT DEFAULT 'professional, knowledgeable, helpful and courteous',
    
    -- Operational & Qualification Rules
    operating_hours JSONB NOT NULL DEFAULT '{
        "monday": {"start": "09:00", "end": "18:00"},
        "tuesday": {"start": "09:00", "end": "18:00"},
        "wednesday": {"start": "09:00", "end": "18:00"},
        "thursday": {"start": "09:00", "end": "18:00"},
        "friday": {"start": "09:00", "end": "18:00"},
        "saturday": {"start": "10:00", "end": "16:00"},
        "sunday": null
    }'::jsonb,
    qualification_criteria JSONB NOT NULL DEFAULT '{
        "require_phone": true,
        "require_budget": true,
        "require_timeline": true
    }'::jsonb,
    fallback_contact_info JSONB DEFAULT '{}'::jsonb,
    
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT uq_agency_settings_singleton UNIQUE (is_singleton)
);

DROP TRIGGER IF EXISTS trg_agency_settings_updated_at ON agency_settings;
CREATE TRIGGER trg_agency_settings_updated_at
    BEFORE UPDATE ON agency_settings
    FOR EACH ROW EXECUTE FUNCTION update_timestamp_column();

-- ------------------------------------------------------------------------------
-- 3. Property Sources (Extraction Targets & Feed Configurations)
-- ------------------------------------------------------------------------------
CREATE TABLE property_sources (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    source_name TEXT NOT NULL,
    source_type TEXT NOT NULL CHECK (source_type IN ('website_scrape', 'crm_feed', 'manual', 'api')),
    source_url TEXT,
    config JSONB NOT NULL DEFAULT '{}'::jsonb,
    sync_interval_hours INT NOT NULL DEFAULT 24 CHECK (sync_interval_hours > 0),
    last_synced_at TIMESTAMPTZ,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'error')),
    last_error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS trg_property_sources_updated_at ON property_sources;
CREATE TRIGGER trg_property_sources_updated_at
    BEFORE UPDATE ON property_sources
    FOR EACH ROW EXECUTE FUNCTION update_timestamp_column();

-- ------------------------------------------------------------------------------
-- 4. Properties (Grounded Real Estate Catalog)
-- ------------------------------------------------------------------------------
CREATE TABLE properties (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    source_id UUID REFERENCES property_sources(id) ON DELETE SET NULL,
    external_id TEXT,
    
    title TEXT NOT NULL,
    slug TEXT,
    description TEXT,
    listing_type TEXT NOT NULL CHECK (listing_type IN ('sale', 'rent')),
    property_type TEXT NOT NULL CHECK (property_type IN ('apartment', 'villa', 'townhouse', 'penthouse', 'duplex', 'land', 'commercial', 'office', 'other')),
    status TEXT NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'under_offer', 'reserved', 'sold', 'rented', 'off_market')),
    
    -- Financial & Pricing Constraints
    price NUMERIC(14, 2) NOT NULL CHECK (price >= 0),
    currency VARCHAR(3) NOT NULL,
    rental_frequency TEXT CHECK (rental_frequency IN ('yearly', 'monthly', 'weekly', 'daily')),
    
    -- Dimensions & Specifications
    bedrooms INT CHECK (bedrooms IS NULL OR bedrooms >= 0),
    bathrooms NUMERIC(3, 1) CHECK (bathrooms IS NULL OR bathrooms >= 0),
    area_value NUMERIC(10, 2) CHECK (area_value IS NULL OR area_value >= 0),
    area_unit VARCHAR(10) NOT NULL DEFAULT 'sqft' CHECK (area_unit IN ('sqft', 'sqm')),
    
    -- Location & Geographic Coordinates Validation
    address TEXT,
    city TEXT NOT NULL,
    community TEXT,
    sub_community TEXT,
    latitude NUMERIC(10, 7) CHECK (latitude IS NULL OR (latitude >= -90.0 AND latitude <= 90.0)),
    longitude NUMERIC(10, 7) CHECK (longitude IS NULL OR (longitude >= -180.0 AND longitude <= 180.0)),
    
    -- Features & Media
    amenities TEXT[] DEFAULT '{}',
    features JSONB DEFAULT '{}'::jsonb,
    listing_url TEXT NOT NULL,
    featured BOOLEAN NOT NULL DEFAULT FALSE,
    
    -- Verification & Ingestion Timestamps
    last_synced_at TIMESTAMPTZ,
    last_verified_at TIMESTAMPTZ,
    published_at TIMESTAMPTZ DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Composite uniqueness handling:
-- 1) Multiple sources can contain the same external_id without collision.
-- 2) Uniqueness within a specific source is strictly enforced when source_id is not null.
-- 3) Uniqueness for manual/null-source entries is enforced separately.
CREATE UNIQUE INDEX idx_properties_source_external 
    ON properties (source_id, external_id) 
    WHERE source_id IS NOT NULL AND external_id IS NOT NULL;

CREATE UNIQUE INDEX idx_properties_null_source_external 
    ON properties (external_id) 
    WHERE source_id IS NULL AND external_id IS NOT NULL;

CREATE INDEX idx_properties_listing_type ON properties(listing_type);
CREATE INDEX idx_properties_property_type ON properties(property_type);
CREATE INDEX idx_properties_status ON properties(status);
CREATE INDEX idx_properties_price ON properties(price);
CREATE INDEX idx_properties_bedrooms ON properties(bedrooms);
CREATE INDEX idx_properties_city_community ON properties(city, community);

DROP TRIGGER IF EXISTS trg_properties_updated_at ON properties;
CREATE TRIGGER trg_properties_updated_at
    BEFORE UPDATE ON properties
    FOR EACH ROW EXECUTE FUNCTION update_timestamp_column();

-- ------------------------------------------------------------------------------
-- 5. Property Images (Normalized Visual Assets)
-- ------------------------------------------------------------------------------
CREATE TABLE property_images (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    property_id UUID NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
    image_url TEXT NOT NULL,
    caption TEXT,
    display_order INT NOT NULL DEFAULT 0,
    is_primary BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_property_images_property_id ON property_images(property_id);
CREATE INDEX idx_property_images_order ON property_images(property_id, display_order);

-- ------------------------------------------------------------------------------
-- 6. Leads (Captured Prospects & Qualification Parameters)
-- ------------------------------------------------------------------------------
CREATE TABLE leads (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    full_name TEXT,
    email TEXT,
    phone TEXT,
    preferred_contact_channel TEXT CHECK (preferred_contact_channel IN ('whatsapp', 'phone', 'email', 'any')),
    
    intent TEXT CHECK (intent IN ('buy', 'rent', 'sell', 'valuation', 'general')),
    budget_min NUMERIC(14, 2) CHECK (budget_min IS NULL OR budget_min >= 0),
    budget_max NUMERIC(14, 2) CHECK (budget_max IS NULL OR budget_max >= 0),
    currency VARCHAR(3),
    target_locations TEXT[] DEFAULT '{}',
    target_property_types TEXT[] DEFAULT '{}',
    bedrooms_preference INT CHECK (bedrooms_preference IS NULL OR bedrooms_preference >= 0),
    timeline TEXT,
    financing_status TEXT,
    
    qualification_status TEXT NOT NULL DEFAULT 'in_progress' CHECK (qualification_status IN ('prospect', 'in_progress', 'qualified', 'unqualified', 'contacted', 'closed')),
    qualification_score INT DEFAULT 0,
    qualification_notes TEXT,
    
    external_crm_lead_id TEXT,
    last_synced_to_crm_at TIMESTAMPTZ,
    
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    -- Range check: budget_max must not be lower than budget_min when both are specified
    CONSTRAINT chk_leads_budget_range CHECK (
        budget_min IS NULL OR budget_max IS NULL OR budget_max >= budget_min
    )
);

CREATE INDEX idx_leads_qualification_status ON leads(qualification_status);
CREATE INDEX idx_leads_email ON leads(email);
CREATE INDEX idx_leads_phone ON leads(phone);
CREATE INDEX idx_leads_created_at ON leads(created_at);

DROP TRIGGER IF EXISTS trg_leads_updated_at ON leads;
CREATE TRIGGER trg_leads_updated_at
    BEFORE UPDATE ON leads
    FOR EACH ROW EXECUTE FUNCTION update_timestamp_column();

-- ------------------------------------------------------------------------------
-- 7. Conversations (Chat Sessions)
-- ------------------------------------------------------------------------------
CREATE TABLE conversations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id TEXT NOT NULL UNIQUE,
    lead_id UUID REFERENCES leads(id) ON DELETE SET NULL,
    
    initial_referrer TEXT,
    landing_page TEXT,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'abandoned', 'handed_over')),
    summary TEXT,
    metadata JSONB DEFAULT '{}'::jsonb,
    
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_conversations_session_id ON conversations(session_id);
CREATE INDEX idx_conversations_lead_id ON conversations(lead_id);
CREATE INDEX idx_conversations_created_at ON conversations(created_at);

DROP TRIGGER IF EXISTS trg_conversations_updated_at ON conversations;
CREATE TRIGGER trg_conversations_updated_at
    BEFORE UPDATE ON conversations
    FOR EACH ROW EXECUTE FUNCTION update_timestamp_column();

-- ------------------------------------------------------------------------------
-- 8. Messages (Conversational Turn History & Tool Execution Logs)
-- ------------------------------------------------------------------------------
CREATE TABLE messages (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system', 'tool')),
    content TEXT NOT NULL,
    tool_calls JSONB,
    tool_call_id TEXT,
    metadata JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_messages_conversation_id ON messages(conversation_id);
CREATE INDEX idx_messages_created_at ON messages(conversation_id, created_at);

-- ------------------------------------------------------------------------------
-- 9. Availability Schedules (Viewing Slots & Schedule Precision)
-- ------------------------------------------------------------------------------
CREATE TABLE availability_schedules (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    day_of_week INT NOT NULL CHECK (day_of_week BETWEEN 0 AND 6),
    start_time TIME NOT NULL,
    end_time TIME NOT NULL,
    slot_duration_minutes INT NOT NULL CHECK (slot_duration_minutes > 0 AND slot_duration_minutes <= 1440),
    max_bookings_per_slot INT NOT NULL DEFAULT 1 CHECK (max_bookings_per_slot >= 1),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    
    CONSTRAINT chk_availability_time_range CHECK (end_time > start_time),
    
    -- Schedule precision constraints: zero seconds and fractional seconds
    CONSTRAINT chk_availability_start_precision CHECK (EXTRACT(SECOND FROM start_time) = 0),
    CONSTRAINT chk_availability_end_precision CHECK (EXTRACT(SECOND FROM end_time) = 0),
    
    -- Prevent overlapping active schedules on the same day of the week
    CONSTRAINT uq_availability_no_overlapping_active_schedules EXCLUDE USING gist (
        day_of_week WITH =,
        (timerange(start_time, end_time, '[)')) WITH &&
    ) WHERE (is_active = TRUE)
);

CREATE INDEX idx_availability_schedules_lookup 
    ON availability_schedules(day_of_week, is_active, start_time, end_time);

-- ------------------------------------------------------------------------------
-- 10. Appointments (Viewing Bookings & Consultations)
-- ------------------------------------------------------------------------------
CREATE TABLE appointments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    lead_id UUID NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
    property_id UUID REFERENCES properties(id) ON DELETE SET NULL,
    conversation_id UUID REFERENCES conversations(id) ON DELETE SET NULL,
    
    appointment_type TEXT NOT NULL CHECK (appointment_type IN ('in_person_viewing', 'virtual_viewing', 'agent_consultation', 'valuation_visit')),
    start_time TIMESTAMPTZ NOT NULL,
    end_time TIMESTAMPTZ NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'cancelled', 'rescheduled', 'completed', 'no_show')),
    
    meeting_location TEXT,
    meeting_link TEXT,
    cancellation_reason TEXT,
    rescheduled_from_appointment_id UUID REFERENCES appointments(id) ON DELETE SET NULL,
    notes TEXT,
    
    external_calendar_event_id TEXT,
    reminder_sent_at TIMESTAMPTZ,
    
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    
    -- End time must strictly follow start time
    CONSTRAINT chk_appointment_time_range CHECK (end_time > start_time)
);

CREATE INDEX idx_appointments_lead_id ON appointments(lead_id);
CREATE INDEX idx_appointments_property_id ON appointments(property_id);
CREATE INDEX idx_appointments_time_range ON appointments(start_time, end_time);
CREATE INDEX idx_appointments_status ON appointments(status);

DROP TRIGGER IF EXISTS trg_appointments_updated_at ON appointments;
CREATE TRIGGER trg_appointments_updated_at
    BEFORE UPDATE ON appointments
    FOR EACH ROW EXECUTE FUNCTION update_timestamp_column();

-- ------------------------------------------------------------------------------
-- 11. Atomic Concurrency Control & Slot Booking Stored Procedure
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION book_viewing_appointment(
    p_lead_id UUID,
    p_start_time TIMESTAMPTZ,
    p_end_time TIMESTAMPTZ,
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
BEGIN
    IF p_end_time <= p_start_time THEN
        RAISE EXCEPTION 'Appointment end_time must be strictly after start_time';
    END IF;

    -- 1. Require configured agency settings with valid full IANA timezone (no default)
    SELECT timezone INTO v_agency_tz 
    FROM agency_settings 
    WHERE is_singleton = TRUE;
    
    IF v_agency_tz IS NULL OR TRIM(v_agency_tz) = '' THEN
        RAISE EXCEPTION 'Agency settings row is missing or unconfigured. Settings must be provisioned before booking viewings.';
    END IF;

    -- Require full IANA identifier format (e.g. 'America/New_York', 'Europe/Istanbul')
    IF v_agency_tz NOT LIKE '%/%' AND v_agency_tz <> 'UTC' THEN
        RAISE EXCEPTION 'Agency timezone must be a full IANA identifier (e.g. "Europe/Istanbul", "America/New_York"), got: %', v_agency_tz;
    END IF;

    -- Validate timezone exists in PostgreSQL pg_timezone_names catalog
    IF NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = v_agency_tz) THEN
        RAISE EXCEPTION 'Agency settings contains invalid or unrecognized IANA timezone: %', v_agency_tz;
    END IF;

    -- 2. Precision check: reject appointment times containing seconds or fractional seconds
    IF EXTRACT(SECOND FROM p_start_time) <> 0 OR EXTRACT(SECOND FROM p_end_time) <> 0 THEN
        RAISE EXCEPTION 'Appointment start and end times must have zero seconds and fractional seconds';
    END IF;

    -- 3. Local Wall-Clock Translation & Timezone Offset Consistency
    -- Convert input absolute UTC timestamptz to agency local wall-clock timestamp (TIMESTAMP WITHOUT TIME ZONE)
    v_local_start := p_start_time AT TIME ZONE v_agency_tz;
    v_local_end   := p_end_time AT TIME ZONE v_agency_tz;

    -- Calculate UTC offsets in seconds for start and end instants in the agency timezone
    v_start_offset := EXTRACT(EPOCH FROM ((p_start_time AT TIME ZONE v_agency_tz) - (p_start_time AT TIME ZONE 'UTC')))::int;
    v_end_offset   := EXTRACT(EPOCH FROM ((p_end_time AT TIME ZONE v_agency_tz) - (p_end_time AT TIME ZONE 'UTC')))::int;

    -- Reject appointments crossing a daylight-saving or timezone offset transition
    IF v_start_offset <> v_end_offset THEN
        RAISE EXCEPTION 'Appointment crosses a daylight-saving or timezone offset transition in % (% to % offset change)',
            v_agency_tz, v_start_offset, v_end_offset;
    END IF;

    -- 4. Reject appointments crossing midnight in agency local time
    IF v_local_start::date <> v_local_end::date THEN
        RAISE EXCEPTION 'Appointment must start and end on the same calendar day in agency time zone (%)', v_agency_tz;
    END IF;

    v_day_of_week := EXTRACT(DOW FROM v_local_start)::int;
    v_local_start_time := v_local_start::time;
    v_local_end_time := v_local_end::time;

    -- 5. Lock matching availability schedule row FOR UPDATE for concurrency serialization
    SELECT * INTO v_schedule
    FROM availability_schedules
    WHERE day_of_week = v_day_of_week
      AND is_active = TRUE
      AND start_time <= v_local_start_time
      AND end_time >= v_local_end_time
    ORDER BY max_bookings_per_slot DESC
    LIMIT 1
    FOR UPDATE;

    IF v_schedule.id IS NULL THEN
        RAISE EXCEPTION 'Requested time (% to %) is outside the active agency availability schedule for day % in %',
            v_local_start_time, v_local_end_time, v_day_of_week, v_agency_tz;
    END IF;

    -- 6. Enforce exact duration without rounding (both actual elapsed UTC interval and local wall-clock interval)
    IF (p_end_time - p_start_time) <> (v_schedule.slot_duration_minutes * INTERVAL '1 minute') THEN
        RAISE EXCEPTION 'Invalid appointment duration. Schedule requires exactly % minutes (expected %, got %)',
            v_schedule.slot_duration_minutes,
            (v_schedule.slot_duration_minutes * INTERVAL '1 minute'),
            (p_end_time - p_start_time);
    END IF;

    IF (v_local_end - v_local_start) <> (v_schedule.slot_duration_minutes * INTERVAL '1 minute') THEN
        RAISE EXCEPTION 'Local wall-clock duration (%) does not match required slot duration (%)',
            (v_local_end - v_local_start),
            (v_schedule.slot_duration_minutes * INTERVAL '1 minute');
    END IF;

    -- 7. Validate exact slot boundary alignment
    v_offset_minutes := (
        (EXTRACT(HOUR FROM v_local_start_time)::int * 60 + EXTRACT(MINUTE FROM v_local_start_time)::int) -
        (EXTRACT(HOUR FROM v_schedule.start_time)::int * 60 + EXTRACT(MINUTE FROM v_schedule.start_time)::int)
    );

    IF (v_offset_minutes % v_schedule.slot_duration_minutes) <> 0 THEN
        RAISE EXCEPTION 'Appointment start time (%) does not align with schedule slot boundaries (every % mins from %)',
            v_local_start_time, v_schedule.slot_duration_minutes, v_schedule.start_time;
    END IF;

    -- 8. Atomic Capacity Check (Holding schedule row lock guarantees atomic serialization)
    SELECT COUNT(*) INTO v_current_active_bookings
    FROM appointments
    WHERE status IN ('pending', 'confirmed')
      AND tstzrange(start_time, end_time, '[)') && tstzrange(p_start_time, p_end_time, '[)');

    IF v_current_active_bookings >= v_schedule.max_bookings_per_slot THEN
        RAISE EXCEPTION 'Viewing slot capacity exceeded: maximum % concurrent booking(s) reached',
            v_schedule.max_bookings_per_slot;
    END IF;

    -- 9. Insert Appointment
    INSERT INTO appointments (
        lead_id,
        property_id,
        conversation_id,
        appointment_type,
        start_time,
        end_time,
        status,
        meeting_location,
        notes
    ) VALUES (
        p_lead_id,
        p_property_id,
        p_conversation_id,
        p_appointment_type,
        p_start_time,
        p_end_time,
        'pending',
        p_meeting_location,
        p_notes
    ) RETURNING * INTO v_appointment;

    RETURN v_appointment;
END;
$$;

-- Stored procedure for atomic rescheduling
CREATE OR REPLACE FUNCTION reschedule_viewing_appointment(
    p_appointment_id UUID,
    p_new_start_time TIMESTAMPTZ,
    p_new_end_time TIMESTAMPTZ,
    p_notes TEXT DEFAULT NULL
) RETURNS appointments
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    v_old_appointment appointments;
    v_new_appointment appointments;
BEGIN
    SELECT * INTO v_old_appointment 
    FROM appointments 
    WHERE id = p_appointment_id 
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Appointment not found';
    END IF;

    IF v_old_appointment.status NOT IN ('pending', 'confirmed') THEN
        RAISE EXCEPTION 'Only pending or confirmed appointments can be rescheduled (current status: %)', 
            v_old_appointment.status;
    END IF;

    -- Mark prior appointment as rescheduled to release its capacity
    UPDATE appointments 
    SET status = 'rescheduled', updated_at = NOW() 
    WHERE id = p_appointment_id;

    -- Book new slot atomically linked to the original
    v_new_appointment := book_viewing_appointment(
        v_old_appointment.lead_id,
        p_new_start_time,
        p_new_end_time,
        v_old_appointment.appointment_type,
        v_old_appointment.property_id,
        v_old_appointment.conversation_id,
        v_old_appointment.meeting_location,
        COALESCE(p_notes, v_old_appointment.notes)
    );

    UPDATE appointments 
    SET rescheduled_from_appointment_id = p_appointment_id 
    WHERE id = v_new_appointment.id;

    -- Update in-memory record so returned tuple reflects the updated reference
    v_new_appointment.rescheduled_from_appointment_id := p_appointment_id;

    RETURN v_new_appointment;
END;
$$;

-- ------------------------------------------------------------------------------
-- 12. Function Execution Privileges (Exact Signatures & Role Guards)
-- ------------------------------------------------------------------------------
-- Revoke execution from PUBLIC, anon, and authenticated roles using exact argument signatures.
-- Grant execution strictly to service_role (used by Next.js backend services).
REVOKE ALL ON FUNCTION book_viewing_appointment(UUID, TIMESTAMPTZ, TIMESTAMPTZ, TEXT, UUID, UUID, TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION book_viewing_appointment(UUID, TIMESTAMPTZ, TIMESTAMPTZ, TEXT, UUID, UUID, TEXT, TEXT) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION book_viewing_appointment(UUID, TIMESTAMPTZ, TIMESTAMPTZ, TEXT, UUID, UUID, TEXT, TEXT) TO service_role;

REVOKE ALL ON FUNCTION reschedule_viewing_appointment(UUID, TIMESTAMPTZ, TIMESTAMPTZ, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION reschedule_viewing_appointment(UUID, TIMESTAMPTZ, TIMESTAMPTZ, TEXT) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION reschedule_viewing_appointment(UUID, TIMESTAMPTZ, TIMESTAMPTZ, TEXT) TO service_role;

-- ------------------------------------------------------------------------------
-- 13. Integrations (CRM, Webhooks & Notification Endpoints)
-- ------------------------------------------------------------------------------
CREATE TABLE integrations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    integration_type TEXT NOT NULL CHECK (integration_type IN ('n8n_webhook', 'hubspot', 'salesforce', 'follow_up_boss', 'google_calendar', 'whatsapp_cloud', 'custom_webhook')),
    name TEXT NOT NULL,
    is_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    endpoint_url TEXT,
    
    -- Authenticated Encryption ciphertext (AES-256-GCM format: iv:ciphertext:tag)
    credentials_encrypted TEXT,
    encryption_key_version VARCHAR(16) NOT NULL DEFAULT 'v1',
    credentials_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    
    config JSONB NOT NULL DEFAULT '{}'::jsonb,
    last_dispatched_at TIMESTAMPTZ,
    last_status TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS trg_integrations_updated_at ON integrations;
CREATE TRIGGER trg_integrations_updated_at
    BEFORE UPDATE ON integrations
    FOR EACH ROW EXECUTE FUNCTION update_timestamp_column();

-- ------------------------------------------------------------------------------
-- 14. Lead Events (Reliable Asynchronous Outbox with Worker Lease & Recovery)
-- ------------------------------------------------------------------------------
CREATE TABLE lead_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    lead_id UUID REFERENCES leads(id) ON DELETE CASCADE,
    conversation_id UUID REFERENCES conversations(id) ON DELETE SET NULL,
    event_type TEXT NOT NULL,
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    
    -- Queue & Execution State
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'dispatched', 'failed', 'dead_letter')),
    attempt_count INT NOT NULL DEFAULT 0,
    max_attempts INT NOT NULL DEFAULT 5 CHECK (attempt_count >= 0 AND max_attempts > 0 AND max_attempts <= 20),
    next_retry_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_error TEXT,
    dispatched_at TIMESTAMPTZ,
    
    -- Worker Lease & Abandonment Recovery
    locked_at TIMESTAMPTZ,
    locked_by TEXT,
    lease_timeout_at TIMESTAMPTZ,
    
    -- Receiver-Side Idempotency Key
    idempotency_key TEXT UNIQUE NOT NULL,
    
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Fast partial index for worker claiming:
-- Selects un-dispatched pending/failed events whose retry time has arrived,
-- OR abandoned processing events whose lease has expired.
CREATE INDEX idx_lead_events_claim ON lead_events(status, next_retry_at, lease_timeout_at) 
    WHERE status IN ('pending', 'processing', 'failed');
CREATE INDEX idx_lead_events_lead_id ON lead_events(lead_id);

DROP TRIGGER IF EXISTS trg_lead_events_updated_at ON lead_events;
CREATE TRIGGER trg_lead_events_updated_at
    BEFORE UPDATE ON lead_events
    FOR EACH ROW EXECUTE FUNCTION update_timestamp_column();

-- ------------------------------------------------------------------------------
-- 15. Row Level Security (RLS) & Access Control
-- ------------------------------------------------------------------------------
-- RLS enabled on all tables. ZERO policies for the public anon role.
ALTER TABLE _schema_migrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE agency_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE property_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE properties ENABLE ROW LEVEL SECURITY;
ALTER TABLE property_images ENABLE ROW LEVEL SECURITY;
ALTER TABLE leads ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE availability_schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE appointments ENABLE ROW LEVEL SECURITY;
ALTER TABLE integrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE lead_events ENABLE ROW LEVEL SECURITY;
