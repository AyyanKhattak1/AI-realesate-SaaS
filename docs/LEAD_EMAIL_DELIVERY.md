# Tenant lead email delivery

Production contact capture uses the tenant database's `agency_settings.primary_contact_email` to snapshot a recipient into a dedicated `lead.email_notification_requested` outbox event. The existing `lead.captured` CRM event and the email event are both created in the same transaction as the lead and consent. Missing or invalid recipient configuration creates a visible terminal `dead_letter` email event while preserving the lead and CRM event; infrastructure or either outbox insertion failure rolls back the entire capture transaction and returns an unavailable response for retry.

The migration file `supabase/migrations/20261128000000_tenant_lead_email_outbox.sql` exists and remains unapplied per the current project handoff. No database was queried to independently verify deployment state. No runtime consumer or scheduled tenant worker currently invokes the dispatcher, so automatic email delivery is inactive. Delivery requires both applying the migration to the intended tenant databases and deploying a tenant worker.

The dispatcher is tenant-scoped and uses separate email-only claim and finalization RPCs. `dispatched` means Resend accepted the request, not that it reached an inbox. Finalization requires the current unique lease owner and an unexpired lease. Demo Zoho continues to use the original general claim RPC.

The sender, recipient, subject, and plain-text body are stored as an immutable event snapshot. Resend idempotency uses `lead-email/<event-id>` and the same request payload on retry. Resend idempotency is limited to its documented 24-hour window; retries outside that window may send a duplicate. Delivery is therefore at least once, not indefinite exactly once. Missing/invalid recipient events remain terminal; operator recovery is manual and no recovery API or dashboard is provided.

No scheduled tenant worker is included. No historical `lead.captured` events are backfilled.
