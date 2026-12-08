-- Run on a disposable agency database after applying
-- 20261128000000_tenant_lead_email_outbox.sql. This test is read-only.
BEGIN;

DO $$
DECLARE
  v_case RECORD;
BEGIN
  FOR v_case IN
    SELECT * FROM (VALUES
      ('alice@example.com', TRUE),
      ('first.last+tag@example.co.uk', TRUE),
      ('a_b@example.test', TRUE),
      ('o''brien@example.travel', TRUE),
      ('a+@example.test', TRUE),
      ('a@x.eu', TRUE),
      ('a@sub-domain.example', TRUE),
      ('a..b@example.test', FALSE),
      ('.ab@example.test', FALSE),
      ('ab.@example.test', FALSE),
      ('a@b.c', FALSE),
      ('a@-bad.example', FALSE),
      ('a@bad-.example', FALSE),
      ('a@a-.example', FALSE),
      ('a@bad..example', FALSE),
      ('a@.example', FALSE),
      ('a@example-.test', FALSE),
      ('a@example.c0m', FALSE),
      ('a@@example.test', FALSE),
      (' a@example.test', FALSE),
      ('a@example.test ', FALSE),
      ('name @example.test', FALSE),
      ('a@example.test.', FALSE),
      ('a@exa_mple.test', FALSE),
      ('@example.test', FALSE)
    ) AS cases(email, expected)
  LOOP
    IF public.is_valid_notification_email(v_case.email) IS DISTINCT FROM v_case.expected THEN
      RAISE EXCEPTION 'Notification email validation mismatch for case %', v_case.email;
    END IF;
  END LOOP;

  IF public.is_valid_notification_email(repeat('a', 310) || '@example.test') THEN
    RAISE EXCEPTION 'Notification email validation accepted an address longer than 320 characters';
  END IF;
  IF public.is_valid_notification_email(NULL) IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION 'Notification email validation accepted NULL';
  END IF;
END
$$;

ROLLBACK;
