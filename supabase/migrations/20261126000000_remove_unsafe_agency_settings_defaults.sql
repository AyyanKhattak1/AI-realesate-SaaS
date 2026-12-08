-- Require newly created tenant settings rows to state their own business values.
-- Existing rows are intentionally unchanged and must be reviewed by each tenant.
ALTER TABLE public.agency_settings
  ALTER COLUMN default_currency DROP DEFAULT,
  ALTER COLUMN operating_hours DROP DEFAULT,
  ALTER COLUMN qualification_criteria DROP DEFAULT;
