import { spawn } from 'node:child_process';

const databaseUrl = process.env.TEST_DATABASE_URL;
const psqlContainer = process.env.PSQL_DOCKER_CONTAINER;
if (!databaseUrl && !psqlContainer) {
  throw new Error('Set TEST_DATABASE_URL or PSQL_DOCKER_CONTAINER for a disposable database with all agency migrations applied.');
}

const psql = psqlContainer ? 'docker' : process.env.PSQL_PATH || 'psql';
const psqlPrefixArgs = psqlContainer
  ? ['exec', '-i', psqlContainer, 'psql', '-U', 'postgres', '-d', 'postgres']
  : [];
const leadId = '15151515-1515-4515-8515-151515151515';
const conversationId = '16161616-1616-4616-8616-161616161616';
const scheduleId = '17171717-1717-4717-8717-171717171717';
const keys = [
  '18181818-1818-4818-8818-181818181818',
  '19191919-1919-4919-8919-191919191919',
];

function runPsql(sql) {
  return new Promise((resolve, reject) => {
    const process = spawn(psql, [
      ...psqlPrefixArgs,
      '-X',
      '-A',
      '-t',
      '-v',
      'ON_ERROR_STOP=1',
      ...(!psqlContainer ? ['-d', databaseUrl] : []),
    ], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    process.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    process.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    process.on('error', reject);
    process.on('close', (code) => resolve({ code, stdout: stdout.trim(), stderr }));
    process.stdin.end(sql);
  });
}

const setup = await runPsql(`
SET TIME ZONE 'UTC';
BEGIN;
INSERT INTO public.agency_settings (
  agency_name, timezone, default_currency, operating_hours, qualification_criteria
)
VALUES (
  'Gate 1 concurrent booking test', 'UTC', 'USD',
  '{"sunday":{"start":"00:00","end":"23:59"}}'::jsonb,
  '{"collect_budget":true}'::jsonb
)
ON CONFLICT (is_singleton) DO NOTHING;
INSERT INTO public.leads (id, full_name, phone, preferred_contact_channel)
VALUES ('${leadId}', 'Gate 1 Concurrent Test', '+971501234571', 'phone')
ON CONFLICT (id) DO NOTHING;
INSERT INTO public.conversations (id, session_id)
VALUES ('${conversationId}', 'gate1-concurrent-booking-session')
ON CONFLICT (id) DO NOTHING;
INSERT INTO public.availability_schedules (
  id, day_of_week, start_time, end_time, slot_duration_minutes, max_bookings_per_slot
)
VALUES ('${scheduleId}', 0, '09:00', '17:00', 60, 1)
ON CONFLICT (id) DO NOTHING;
COMMIT;
SELECT to_char(
  (
    date_trunc('week', clock_timestamp() AT TIME ZONE settings.timezone)
    + INTERVAL '13 days' + INTERVAL '10 hours'
  ) AT TIME ZONE settings.timezone,
  'YYYY-MM-DD"T"HH24:MI:SS'
) || '+00:00'
FROM public.agency_settings AS settings
WHERE settings.is_singleton = TRUE;
`);
if (setup.code !== 0) throw new Error(`Could not prepare concurrency fixture: ${setup.stderr}`);
const startTime = setup.stdout.split(/\r?\n/).at(-1)?.trim();
if (!startTime) throw new Error('Database did not return the test slot start time.');
const endTime = new Date(Date.parse(startTime) + 60 * 60 * 1000).toISOString();

const attempts = await Promise.all(keys.map((key) => runPsql(`
SET TIME ZONE 'UTC';
SELECT (public.book_viewing_appointment(
  '${leadId}',
  '${startTime}'::timestamptz,
  '${endTime}'::timestamptz,
  '${key}',
  'in_person_viewing',
  NULL,
  '${conversationId}',
  NULL,
  NULL
)).id;
`)));

const successful = attempts.filter((result) => result.code === 0);
const rejected = attempts.filter((result) => result.code !== 0);
if (successful.length !== 1 || rejected.length !== 1
  || !rejected[0].stderr.includes('Viewing slot capacity exceeded')) {
  throw new Error(`Expected one booking and one capacity rejection. Results: ${JSON.stringify(attempts)}`);
}

const count = await runPsql(`
SELECT count(*)
FROM public.appointments
WHERE lead_id = '${leadId}'
  AND start_time = '${startTime}'::timestamptz
  AND status IN ('pending', 'confirmed')
  AND (status <> 'pending' OR pending_expires_at > clock_timestamp());
`);
if (count.code !== 0 || count.stdout !== '1') {
  throw new Error(`Concurrent booking left an unexpected active appointment count: ${count.stdout} ${count.stderr}`);
}

const cleanup = await runPsql(`
BEGIN;
DELETE FROM public.appointment_mutation_requests
WHERE idempotency_key IN ('${keys[0]}', '${keys[1]}');
DELETE FROM public.appointments WHERE lead_id = '${leadId}';
DELETE FROM public.conversations WHERE id = '${conversationId}';
DELETE FROM public.leads WHERE id = '${leadId}';
DELETE FROM public.availability_schedules WHERE id = '${scheduleId}';
COMMIT;
`);
if (cleanup.code !== 0) throw new Error(`Could not clean concurrency fixture: ${cleanup.stderr}`);

console.log('Gate 1 concurrent booking test passed (one request succeeded; the competing request hit capacity).');
