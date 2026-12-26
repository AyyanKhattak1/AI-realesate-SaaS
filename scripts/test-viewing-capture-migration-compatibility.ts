import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const previousSql = await readFile(
  new URL('../supabase/migrations/20261128000000_tenant_lead_email_outbox.sql', import.meta.url),
  'utf8',
);
const leadPrivilegesSql = await readFile(
  new URL('../supabase/migrations/20261114153648_record_lead_crm_sync.sql', import.meta.url),
  'utf8',
);
const migrationSql = await readFile(
  new URL('../supabase/migrations/20261226000000_viewing_request_lead_capture.sql', import.meta.url),
  'utf8',
);

const rpcName = 'capture_lead_with_contact_consent_and_email_event';
const oldIdentity = 'UUID, TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT';
const newIdentity = 'UUID, TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, UUID';

assert.match(previousSql, /SET LOCAL ROLE lead_contact_executor;[\s\S]*?CREATE OR REPLACE FUNCTION public\.capture_lead_with_contact_consent_and_email_event\(/);
assert.match(previousSql, new RegExp(`REVOKE ALL ON FUNCTION public\\.${rpcName}\\(${oldIdentity.replaceAll(', ', ',\\s*')}\\)\\s+FROM PUBLIC, anon, authenticated`));
assert.match(previousSql, new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${rpcName}\\(${oldIdentity.replaceAll(', ', ',\\s*')}\\)\\s+TO service_role`));

assert.match(leadPrivilegesSql, /REVOKE UPDATE ON TABLE public\.leads FROM lead_contact_executor/);
assert.match(leadPrivilegesSql, /GRANT UPDATE \([\s\S]*?updated_at[\s\S]*?\) ON TABLE public\.leads TO lead_contact_executor/);
assert.doesNotMatch(leadPrivilegesSql, /GRANT UPDATE ON TABLE public\.leads TO lead_contact_executor/);

assert.match(migrationSql, new RegExp(`DROP FUNCTION public\\.${rpcName}\\(\\s*${oldIdentity.replaceAll(', ', ',\\s*')}\\s*\\)`));
assert.equal((migrationSql.match(new RegExp(`CREATE FUNCTION public\\.${rpcName}\\(`, 'g')) ?? []).length, 1);
assert.match(migrationSql, /p_capture_purpose TEXT DEFAULT 'general_enquiry',[\s\S]*?p_property_id UUID DEFAULT NULL\s*\)/);
assert.match(migrationSql, /SET LOCAL ROLE lead_contact_executor;[\s\S]*?CREATE FUNCTION public\.capture_lead_with_contact_consent_and_email_event\(/);
assert.match(migrationSql, /RESET ROLE;[\s\S]*?REVOKE CREATE ON SCHEMA public FROM lead_contact_executor/);
assert.match(migrationSql, new RegExp(`REVOKE ALL ON FUNCTION public\\.${rpcName}\\(\\s*${newIdentity.replaceAll(', ', ',\\s*')}\\s*\\) FROM PUBLIC, anon, authenticated`));
assert.match(migrationSql, new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${rpcName}\\(\\s*${newIdentity.replaceAll(', ', ',\\s*')}\\s*\\) TO service_role`));
assert.match(migrationSql, /GRANT UPDATE \(capture_purpose, property_id\) ON TABLE public\.leads TO lead_contact_executor/);
assert.match(migrationSql, /has_table_privilege\('lead_contact_executor', 'public\.leads', 'UPDATE'\)/);
assert.match(migrationSql, /has_column_privilege\('lead_contact_executor', 'public\.leads', 'capture_purpose', 'UPDATE'\)/);
assert.match(migrationSql, /has_column_privilege\('lead_contact_executor', 'public\.leads', 'property_id', 'UPDATE'\)/);
assert.match(migrationSql, /p\.oid = 'public\.capture_lead_with_contact_consent_and_email_event\(uuid,text,uuid,text,text,text,text,text,text,text,text,text,uuid\)'::regprocedure[\s\S]*?p\.prosecdef[\s\S]*?p\.pronargs = 13[\s\S]*?p\.pronargdefaults = 2[\s\S]*?r\.rolname = 'lead_contact_executor'/);
assert.match(migrationSql, /has_function_privilege\([\s\S]*?'service_role'[\s\S]*?'EXECUTE'[\s\S]*?has_function_privilege\([\s\S]*?'anon'[\s\S]*?'EXECUTE'[\s\S]*?has_function_privilege\([\s\S]*?'authenticated'[\s\S]*?'EXECUTE'/);
assert.doesNotMatch(migrationSql, /GRANT UPDATE ON TABLE public\.leads TO lead_contact_executor/);
assert.doesNotMatch(migrationSql, /SELECT\s+1\s+FROM\s+public\.properties/i);
assert.match(migrationSql, /property_id UUID REFERENCES public\.properties\(id\) ON DELETE RESTRICT/);
assert.match(migrationSql, /p_capture_purpose = 'viewing_request' AND p_property_id IS NULL/);
assert.match(migrationSql, /v_existing_purpose IS DISTINCT FROM p_capture_purpose[\s\S]*?v_existing_property_id IS DISTINCT FROM p_property_id/);
assert.equal((migrationSql.match(/INSERT INTO public\.lead_events/g) ?? []).length, 2);
assert.match(migrationSql, /'lead\.captured'/);
assert.match(migrationSql, /'lead\.email_notification_requested'/);

process.stdout.write('Passed viewing capture migration compatibility checks (static SQL inspection; no PostgreSQL catalog queried).\n');
