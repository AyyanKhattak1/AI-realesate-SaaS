-- Allow only the executor roles that call extensions.digest to resolve it.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = 'extensions'
  ) THEN
    RAISE EXCEPTION 'Required schema extensions is missing; install pgcrypto in the extensions schema first';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'lead_contact_executor'
  ) THEN
    RAISE EXCEPTION 'Required executor role lead_contact_executor is missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'appointment_executor'
  ) THEN
    RAISE EXCEPTION 'Required executor role appointment_executor is missing';
  END IF;
END
$$;

GRANT USAGE ON SCHEMA extensions TO lead_contact_executor, appointment_executor;

DO $$
BEGIN
  IF NOT has_schema_privilege('lead_contact_executor', 'extensions', 'USAGE')
     OR NOT has_schema_privilege('appointment_executor', 'extensions', 'USAGE') THEN
    RAISE EXCEPTION 'Required executor roles do not have USAGE on schema extensions';
  END IF;

  IF has_schema_privilege('lead_contact_executor', 'extensions', 'CREATE')
     OR has_schema_privilege('appointment_executor', 'extensions', 'CREATE') THEN
    RAISE EXCEPTION 'Executor roles must not have CREATE on schema extensions';
  END IF;
END
$$;
