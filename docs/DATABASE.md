# Database Architecture & Schema Specification — UqabAI Real Estate AI Assistant

> **Current production runtime:** each independently deployed agency instance connects directly to its own configured Supabase project. The Central Registry schema described in this document is retained for legacy/platform administration and is not used for production tenant resolution, credential lookup, embed policy, rate limits, or quota RPCs. Deployment identity, verified domains, status, and limits come from server-only configuration; visitor inputs cannot override them.

## 1. Architectural Model: Dedicated Database Per Agency

UqabAI operates on a **Single Codebase, Dedicated Database** model. Every real estate agency onboarded receives its own completely independent Supabase project and PostgreSQL database.

```
+---------------------------------------------------------------------------------------------------+
|                                  SHARED APPLICATION CODEBASE                                      |
|                               (Next.js App Router on Vercel)                                      |
+---------------------------------------------------------------------------------------------------+
                                                  |
                         (1) Resolves Tenant via Public Token + Domain
                                                  v
+---------------------------------------------------------------------------------------------------+
|                                     CENTRAL TENANT REGISTRY                                       |
|  - Dedicated administrative Supabase / PostgreSQL project.                                        |
|  - SOLE AUTHORITATIVE SOURCE for domain verification, routing, rate limits, and quotas.           |
|  - Strictly stores routing and AES-256-GCM encrypted credentials.                                 |
|  - NEVER stores property listings, customer leads, conversations, or appointments.                |
|  - Stored securely in an encrypted administrative store (accessible ONLY by trusted backend).    |
+---------------------------------------------------------------------------------------------------+
                                                  |
                         (2) Resolves Authorized Backend Service Connection
                                                  |
         +----------------------------------------+----------------------------------------+
         |                                        |                                        |
         v                                        v                                        v
+------------------------+               +------------------------+               +------------------------+
|   Agency A Database    |               |   Agency B Database    |               |   Agency C Database    |
| (Dedicated Supabase DB)|               | (Dedicated Supabase DB)|               | (Dedicated Supabase DB)|
|                        |               |                        |               |                        |
| - Agency Settings      |               | - Agency Settings      |               | - Agency Settings      |
|   (Explicit IANA TZ)   |               |   (Explicit IANA TZ)   |               |   (Explicit IANA TZ)   |
| - Properties & Images  |               | - Properties & Images  |               | - Properties & Images  |
|   (Composite Unique)   |               |   (Composite Unique)   |               |   (Composite Unique)   |
| - Leads & Notes        |               | - Leads & Notes        |               | - Leads & Notes        |
| - Conversations/Msgs   |               | - Conversations/Msgs   |               | - Conversations/Msgs   |
| - Appointments         |               | - Appointments         |               | - Appointments         |
|   (Procedure Invariant)|               |   (Procedure Invariant)|               |   (Procedure Invariant)|
| - Lead Events (Queue)  |               | - Lead Events (Queue)  |               | - Lead Events (Queue)  |
| - Private Integrations |               | - Private Integrations |               | - Private Integrations |
+------------------------+               +------------------------+               +------------------------+
```

---

## 2. Distinction of Core Layers

| Layer | Responsibility | What It Stores / Operates |
| :--- | :--- | :--- |
| **Shared Product Code** | Application logic, conversational engine, tool dispatching, API route handlers, and embeddable widget runtime. | Code only. Deployed once on Vercel. Contains zero tenant-specific business data. |
| **Central Agency Registry** | Single authoritative source for tenant routing, domain whitelisting, quota enforcement, and encrypted credentials. | Agency ID/Slug, verified domain names, public embed token (identifier), quota/rate limits, encrypted Supabase project URL, encrypted service-role key, encrypted direct PostgreSQL password. **No business data.** |
| **Individual Agency Databases** | Dedicated persistent store for each agency's operational data. | Complete business entities: properties, images, leads, conversations, messages, appointments, availability rules, lead event queue, private integrations. |
| **Individual AI Assistant Configurations** | Defines how the AI behaves for a specific agency. | Persona prompt, instructions, brand tone, qualifying criteria, operating hours, and tool configuration (stored in each agency's singleton `agency_settings` table). |

---

## 3. Central Tenant Registry Design

The central tenant registry is a lightweight routing and governance table housed in a **dedicated administrative Supabase/PostgreSQL database**. It is accessible **strictly** to trusted backend services and administrative deployment scripts.

### 3.1 Credential Separation Architecture

Direct PostgreSQL TCP connections (e.g., running DDL schema migrations via `pg`) and Supabase HTTP/PostgREST API requests require **fundamentally different credentials**:
- **Supabase Project URL & Service-Role Key**: Used by the Next.js runtime for API/PostgREST data access, vector queries, and storage operations.
- **Direct PostgreSQL Password & Host**: Used by migration runners and administrative tools to connect directly to PostgreSQL.

> [!CAUTION]
> **Prohibition of Transaction Pooler Port 6543 for Migrations**:
> Supabase Port 6543 connects to PgBouncer in **transaction pooling mode**. Transaction poolers do not support session-level features, `SET` statements, advisory locks, prepared statements, or transactional DDL scripts containing multiple statements.
> The migration runner must connect directly to PostgreSQL on **Port 5432** (direct database connection) or an explicitly configured session pooler. Port 6543 must **NEVER** be used for migration runners.

### 3.2 Registry Schema (`central_agency_registry`)

```sql
CREATE TYPE agency_status AS ENUM ('active', 'suspended', 'revoked', 'pending_setup');

CREATE TABLE central_agency_registry (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    agency_slug TEXT NOT NULL UNIQUE,                 -- e.g. 'summit-realty'
    agency_name TEXT NOT NULL,

    -- Public Identifier digest (token itself is never stored as a credential)
    public_embed_token_hash CHAR(64) NOT NULL UNIQUE, -- lowercase SHA-256 hex digest

    -- SOLE AUTHORITATIVE SOURCE FOR DOMAIN ROUTING & CORS
    verified_domains TEXT[] NOT NULL DEFAULT '{}',     -- Whitelisted origins for browser CORS

    -- Status & Governance
    status agency_status NOT NULL DEFAULT 'active',
    suspension_reason TEXT,                           -- e.g. 'quota_exceeded', 'compromised_token'

    -- Rate Limiting & Usage Quotas
    rate_limit_rpm INT NOT NULL DEFAULT 60,           -- Maximum API requests per minute
    monthly_message_quota INT NOT NULL DEFAULT 5000,  -- Maximum AI assistant messages per billing cycle
    current_month_message_count INT NOT NULL DEFAULT 0,
    quota_reset_at TIMESTAMPTZ NOT NULL DEFAULT NOW() + INTERVAL '1 month',

    -- Supabase API Credentials (Encrypted AES-256-GCM)
    supabase_project_url TEXT NOT NULL,               -- e.g. 'https://xyzcompany.supabase.co'
    supabase_anon_key TEXT NOT NULL,                  -- Public key for that project
    supabase_service_role_key_encrypted TEXT NOT NULL,-- Used for backend PostgREST/Supabase client

    -- Direct PostgreSQL Connection Credentials (Encrypted AES-256-GCM)
    -- Required for DDL migrations via Port 5432 (NEVER use transaction pooler 6543)
    database_host TEXT NOT NULL,                      -- e.g. 'db.xyzcompany.supabase.co'
    database_port INT NOT NULL DEFAULT 5432,          -- Direct port 5432 ONLY
    database_name TEXT NOT NULL DEFAULT 'postgres',
    database_user TEXT NOT NULL DEFAULT 'postgres',
    database_password_encrypted TEXT NOT NULL,        -- Dedicated database user password

    -- Encryption Metadata
    encryption_key_version VARCHAR(16) NOT NULL DEFAULT 'v1', -- Active master key version
    credentials_rotated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_registry_embed_token_hash ON central_agency_registry(public_embed_token_hash);
CREATE INDEX idx_registry_status ON central_agency_registry(status);

-- Administrative Audit Log
CREATE TABLE tenant_audit_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    agency_id UUID REFERENCES central_agency_registry(id) ON DELETE CASCADE,
    action TEXT NOT NULL,                             -- 'key_rotated', 'status_changed', 'quota_updated'
    actor TEXT NOT NULL,                              -- 'admin_cli', 'billing_webhook', 'support_engineer'
    details JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_audit_agency_id ON tenant_audit_logs(agency_id);
```

---

### 3.3 Distributed Request Rate Limits

The authored Central Registry migration `20261119000000_distributed_rate_limit_counters.sql` adds `distributed_rate_limit_counters` and the `consume_distributed_rate_limit(scope, bucket_hash, limit, window_seconds)` RPC. The RPC uses database-clock-aligned fixed windows and an atomic `INSERT ... ON CONFLICT ... DO UPDATE ... WHERE request_count < limit`, so concurrent serverless instances share one counter and accepted requests do not exceed the current allowance. Expired buckets are pruned with a bounded cleanup tail; the table has RLS enabled and no browser or direct service-role table grants, while `service_role` can execute the RPC.

The application sends only a purpose-scoped HMAC-SHA256 digest, using the dedicated `DISTRIBUTED_RATE_LIMIT_HMAC_KEY`; raw IP addresses, tenant IDs, session IDs, embed tokens, and session tokens are not stored. The migration is authored locally only, and the limiter is not wired into production routes. It is separate from monthly message quota accounting.

## 4. Dedicated Agency Database Schema

The canonical schema for an agency's isolated database is version-controlled at `supabase/migrations/20261031000000_initial_agency_schema.sql`.

### 4.1 Strict Zero Anonymous Access Model
- Direct browser access remains disabled. `PUBLIC`, `anon`, and `authenticated` cannot execute the Gate 1 mutation procedures.
- The contact, appointment, and conversation mutation procedures are narrowly scoped `SECURITY DEFINER` functions owned by distinct `NOLOGIN`, non-superuser executor roles. Each function fixes `search_path` to `pg_catalog, public`, qualifies application objects with `public`, and grants execute only to the backend `service_role` and its non-login owner role.
- `service_role` has no direct write privileges for consent events, captured lead columns, conversation-to-lead linking, appointment rows, appointment mutation requests, conversation turns, or messages. Delete/truncate access to leads and conversations is also revoked so cascade deletion cannot erase the consent or completed-turn audit trail. It can read the relevant records and use the explicit procedure APIs.
- These protections do not rely on RLS to restrict `service_role`; the role bypasses RLS. Table and column privileges enforce the procedure-only write paths.

### 4.2 The Booking Invariant & RLS Bypass Warning

> [!IMPORTANT]
> **Database-enforced appointment invariant:** `service_role` cannot directly insert, update, or delete appointments or their idempotency records. Booking and rescheduling go through their atomic procedures; confirmation, cancellation, and expiration use their lifecycle procedures. RLS alone is insufficient because Supabase `service_role` bypasses RLS.

### 4.3 Detailed Table Specifications

#### 1. `_schema_migrations`
Tracks applied migrations and integrity checksums per agency.
- `version` (VARCHAR(64) PK), `name` (VARCHAR(255)), `applied_at` (TIMESTAMPTZ), `checksum` (VARCHAR(64)).

#### 2. `agency_settings` (Enforced Singleton with UUID PK)
- **Singleton Enforcement**: Has a proper UUID Primary Key `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`, combined with `is_singleton BOOLEAN NOT NULL DEFAULT TRUE CHECK (is_singleton = TRUE) UNIQUE`.
- **Surrogate Settings PK vs. Tenant ID**: The `agency_settings.id` column (e.g., `'90000000-0000-4000-8000-000000000001'` in the demo seed) is strictly the primary key of the settings record in this isolated database. It is **fundamentally different** from the platform agency tenant ID (`agencies.id` in the Central Tenant Registry, e.g., `'b209970e-76fc-4cd1-88f0-a053e6b06a2a'`).
- **Mandatory IANA Timezone Requirement**:
  - `timezone TEXT NOT NULL` has **NO default value**.
  - The provisioning process must explicitly supply a valid IANA geographical timezone identifier (e.g., `Europe/Istanbul`, `America/New_York`, `Europe/London`, `Asia/Dubai`).
  - Abbreviations (such as `EST`, `EDT`, `GMT`, `BST`) or arbitrary fixed offsets (`+03:00`, `UTC-5`) are strictly rejected.
  - The booking stored procedure verifies that `agency_settings` is provisioned and that its timezone exists in PostgreSQL's `pg_timezone_names` catalog before processing any appointments.

#### 3. `property_sources`
Tracks listing ingestion targets (website scraper configs, CRM feeds, MLS APIs).
- `sync_interval_hours` has constraint `CHECK (sync_interval_hours > 0)`.

#### 4. `properties`
Grounded listing catalog with composite uniqueness and strict domain constraints:
- **Composite Uniqueness**:
  - `idx_properties_source_external`: Unique on `(source_id, external_id)` when `source_id IS NOT NULL`.
  - `idx_properties_null_source_external`: Unique on `(external_id)` when `source_id IS NULL`.
- **Validation Constraints**:
  - `price NUMERIC(14, 2) NOT NULL CHECK (price >= 0)`
  - `bedrooms INT CHECK (bedrooms IS NULL OR bedrooms >= 0)`
  - `bathrooms NUMERIC(3, 1) CHECK (bathrooms IS NULL OR bathrooms >= 0)`
  - `area_value NUMERIC(10, 2) CHECK (area_value IS NULL OR area_value >= 0)`
  - `area_unit VARCHAR(10) NOT NULL DEFAULT 'sqft' CHECK (area_unit IN ('sqft', 'sqm'))`
  - `latitude CHECK (latitude IS NULL OR (latitude >= -90.0 AND latitude <= 90.0))`
  - `longitude CHECK (longitude IS NULL OR (longitude >= -180.0 AND longitude <= 180.0))`
  - `currency VARCHAR(3) NOT NULL` (supports any ISO currency without hardcoded assumptions)
- **Timestamps**: `last_synced_at`, `last_verified_at`, `published_at`, `created_at`, `updated_at`.

#### Inventory discovery aggregation
The `get_inventory_facets(p_demo_only BOOLEAN)` RPC returns only aggregate counts for `available` and `under_offer` property rows. It groups trimmed/collapsed city and community names case-insensitively, keeps neighbourhood groups associated with their city, and returns property-type counts plus the eligible inventory total. Missing city/community values are omitted from those facets while their eligible records remain in `inventoryCount`. Demo callers set `p_demo_only = TRUE`; production callers use `FALSE`. The function is `SECURITY INVOKER`, has a fixed search path, and is executable only by `service_role`; the caller's already-selected agency database remains the tenant boundary. The migration is authored locally and must be applied separately to each agency database before the feature is enabled.

#### 5. `property_images`
Normalized gallery images linked to properties (`property_id` FK -> `properties` ON DELETE CASCADE).

#### 6. `leads`
Captured prospects and qualification data:
- `budget_min >= 0`, `budget_max >= 0`.
- `capture_purpose` is `general_enquiry` (the backward-compatible default) or `viewing_request`; viewing requests require a valid `property_id` foreign key to the same agency database's `properties` table.
- The atomic contact-consent and email-event capture RPC persists purpose/property together with the lead and existing consent and CRM/email outbox events. Viewing property association is resolved from the validated session's persisted conversation evidence before the RPC; browser selectors are only matched against that evidence.
- **Budget Range Check**: `CONSTRAINT chk_leads_budget_range CHECK (budget_min IS NULL OR budget_max IS NULL OR budget_max >= budget_min)`.

#### 7. `conversations` & `messages`
Chat sessions and turns with cascade deletion on messages when conversation is deleted.

#### 8. `availability_schedules` (Precision & Non-Overlapping Exclusion)
Defines agency viewing time windows by day of week:
- `slot_duration_minutes INT NOT NULL CHECK (slot_duration_minutes > 0 AND slot_duration_minutes <= 1440)`
- `max_bookings_per_slot INT NOT NULL DEFAULT 1 CHECK (max_bookings_per_slot >= 1)`
- `CONSTRAINT chk_availability_time_range CHECK (end_time > start_time)`
- **Time Precision**:
  `CONSTRAINT chk_availability_start_precision CHECK (EXTRACT(SECOND FROM start_time) = 0)`
  `CONSTRAINT chk_availability_end_precision CHECK (EXTRACT(SECOND FROM end_time) = 0)`
- **Non-Overlapping Exclusion Constraint**:
  Utilizes the custom range type `timerange` (subtype = `time`) and `btree_gist`:
  ```sql
  CONSTRAINT uq_availability_no_overlapping_active_schedules EXCLUDE USING gist (
      day_of_week WITH =,
      (timerange(start_time, end_time, '[)')) WITH &&
  ) WHERE (is_active = TRUE)
  ```
  Guarantees at the database engine level that no two active schedules on the same day of the week can overlap in time, preventing race conditions during concurrent schedule modifications.

#### 9. `appointments`
Scheduled viewings and consultations:
- `CONSTRAINT chk_appointment_time_range CHECK (end_time > start_time)`
- Status: `pending`, `confirmed`, `cancelled`, `rescheduled`, `completed`, `no_show`.
- `rescheduled_from_appointment_id UUID REFERENCES appointments(id) ON DELETE SET NULL`.
- Pending reservations have an immutable `pending_expires_at` timestamp (15 minutes after creation). Expired pending rows are excluded from capacity checks even if the optional expiration cleanup procedure has not yet run.
- Database trigger transitions permit pending -> confirmed/cancelled/rescheduled and confirmed -> cancelled/rescheduled/completed/no_show. Rescheduled appointments cannot be cancelled. Mutation RPCs bind each idempotency key to the request fingerprint.

### 4.4 Gate 1 persistence procedures

The ordered additive migrations after the existing agency hardening migration establish these persistence boundaries:

1. **Consent capture** (`20261107000000_atomic_contact_consent.sql`): `lead_contact_consent_notices` stores immutable, versioned notice text. `capture_lead_with_contact_consent()` fingerprints the request, checks the session/conversation relationship, upserts the lead, appends the grant event, and records the idempotency result in one transaction. A failure at any step rolls the transaction back. Same-key/same-request retries return the original lead result; a different request is rejected. `withdraw_lead_contact_consent()` appends a withdrawal event. Contact and consent writes are restricted to these procedures.
2. **Appointment lifecycle** (`20261108000000_appointment_lifecycle.sql`): schedule-row locking remains the capacity serialization point. Booking, rescheduling, confirmation, cancellation, and expiration execute through fixed-search-path procedures. The reschedule procedure changes the old state and creates/links the replacement in one transaction; failure preserves the original state. `service_role` has read-only appointment table access and cannot bypass the procedures with direct DML.
3. **Conversation turns** (`20261109000000_atomic_conversation_turns.sql`): reserve, complete, recovery, and release procedures persist a conversation-scoped idempotency key and request fingerprint. Completion inserts ordered messages and stores the final response/status atomically. Duplicate matching requests resolve to the durable result; fingerprint mismatch is rejected. Direct `service_role` writes to turn and message tables are revoked.

Consent audit metadata stores no contact details beyond the event's foreign keys and channel. The immutable notice registry retains exact notice copy; changing notice wording requires inserting a new version, not updating an existing row.

The Fixed Demo Agency now has a server-only `SupabaseLeadService` adapter for the existing `capture_lead_with_contact_consent()` RPC. The RPC atomically records contact and consent and links the lead to the verified conversation. After that succeeds, the adapter updates only the matching conversation's explicitly granted `status` column to `handed_over`; this status update is a separate, idempotent request, so the HTTP flow reports failure if it cannot be confirmed and the visitor must retry with the same key. Structured contact-free qualification is stored in durable conversation tool-result messages for this fixed demo, not in the `leads` qualification columns. There is no active notification dispatcher, so the handoff is recorded but staff are not automatically notified. This does not activate the production tenant resolver or provide a general multi-agency lead service. No hosted database has been validated or migrated by this implementation. Contact-free qualification into structured lead fields would require a separately scoped database operation rather than broad direct lead-write privileges. The database turn record remains authoritative for completed chat turns, but the application does not promise exactly-once external mutations. If a process fails after an external side effect but before persisting recovery state, the durable turn may remain `in_flight`; retry is blocked and operator recovery is required.

The application contact regression is `npx tsx scripts/test-gate1-app.ts`. The database regression harness is in `supabase/tests/gate1_regression.sql`; it runs in a transaction and rolls back its fixtures. Run it only on a disposable migrated database with a migration-owner/postgres connection. The concurrent capacity test is `scripts/test-gate1-concurrent-bookings.mjs`; use either `TEST_DATABASE_URL` with a local `psql` client or `PSQL_DOCKER_CONTAINER` with the local Supabase database container. Run it on a disposable database using a migration-owner/postgres connection, because it commits and cleans up fixture rows. Both appointment test fixtures use Sunday to avoid overlapping the demo seed's Monday–Saturday schedules; the concurrent test preserves an existing agency timezone. These harnesses still require an actual PostgreSQL run for SQL validation.

---

## 5. Concurrency, Time Zones, DST & Booking Architecture

### 5.1 Concurrency Serialization Pattern
In PostgreSQL, `SELECT COUNT(*) ... FOR UPDATE` is an illegal query because aggregate functions cannot lock rows.
To prevent concurrent requests from double-booking or exceeding `max_bookings_per_slot`, the booking procedure employs **schedule row locking**:
1. When booking a slot, the transaction queries the matching `availability_schedules` row and locks it:
   ```sql
   SELECT * INTO v_schedule
   FROM availability_schedules
   WHERE day_of_week = v_day_of_week
     AND is_active = TRUE
     AND start_time <= v_local_start_time
     AND end_time >= v_local_end_time
   ORDER BY max_bookings_per_slot DESC
   LIMIT 1
   FOR UPDATE;
   ```
2. Any concurrent transaction attempting to book a viewing under the same schedule row must wait for this lock.
3. While holding the lock, the transaction counts confirmed appointments and only unexpired pending appointments overlapping the requested window `[start_time, end_time)`.
4. If `v_current_active_bookings >= v_schedule.max_bookings_per_slot`, the transaction raises an exception and rolls back.
5. If capacity remains, the appointment is inserted, and the transaction commits, releasing the lock.

### 5.2 Time Zone Policy & Daylight Saving Time (DST) Handling

#### 1. Input Specification & Offset Loss in PostgreSQL
- The database booking procedure accepts `TIMESTAMPTZ` values (`p_start_time`, `p_end_time`).
- **PostgreSQL Offset Normalization**: In PostgreSQL, `TIMESTAMPTZ` values are converted to and stored as UTC epoch microseconds. PostgreSQL normalizes the timestamp and discards the original representation, timezone name, or offset passed by the client. PostgreSQL `TIMESTAMPTZ` cannot determine whether the original incoming request string contained an explicit timezone offset.
- **Next.js Booking API Requirement**: The backend API layer (e.g., `/api/appointments/book`) MUST validate incoming `start_time` and `end_time` strings using schema validation (Zod) to ensure they are valid ISO 8601 strings containing an **explicit UTC offset** (e.g., `2026-11-01T10:00:00+03:00` or `2026-11-01T07:00:00Z`). Any naive timestamp lacking an explicit offset (e.g., `2026-11-01T10:00:00`) must be rejected with HTTP 400 Bad Request before calling `book_viewing_appointment()`. Bare timestamps must not be passed to PostgreSQL, avoiding reliance on server session default time zones.

#### 2. Daylight Saving Time (DST) & Offset Transition Policy
- **Cross-Transition Rejection**: The procedure calculates the UTC offset at both the start and end instants in the agency's geographical time zone:
  ```sql
  v_start_offset := EXTRACT(EPOCH FROM ((p_start_time AT TIME ZONE v_agency_tz) - (p_start_time AT TIME ZONE 'UTC')))::int;
  v_end_offset   := EXTRACT(EPOCH FROM ((p_end_time AT TIME ZONE v_agency_tz) - (p_end_time AT TIME ZONE 'UTC')))::int;

  IF v_start_offset <> v_end_offset THEN
      RAISE EXCEPTION 'Appointment crosses a daylight-saving or timezone offset transition in %', v_agency_tz;
  END IF;
  ```
  If an offset transition occurs between `start_time` and `end_time` (e.g., clocks shifting forward or backward during a DST transition), the appointment is rejected.
- **Repeated Autumn Hour (Fall-Back) Handling**:
  During an autumn fall-back transition, the local wall-clock hour between 1:00 AM and 2:00 AM repeats (first in daylight time, then in standard time).
  - Appointments entirely within this repeated hour are accepted when the caller supplies an explicit UTC offset identifying the intended occurrence (e.g., `-04:00` for the first occurrence [EDT] or `-05:00` for the second occurrence [EST]).
  - Because `book_viewing_appointment()` receives an absolute `TIMESTAMPTZ` instant, no offset transition occurs within that hour (`v_start_offset = v_end_offset`), and local wall-clock duration equals actual elapsed duration, the appointment is booked for that exact intended occurrence without ambiguity.
- **Real-Estate Viewing Operational Reality**: Normal viewing appointments take place during daytime business hours (e.g., 9:00 AM to 6:00 PM), far from 2:00 AM DST clock shift hours.

#### 3. Dual Duration Invariant
The procedure verifies both the actual elapsed UTC duration and the local wall-clock duration:
- `(p_end_time - p_start_time) = (v_schedule.slot_duration_minutes * INTERVAL '1 minute')`
- `(v_local_end - v_local_start) = (v_schedule.slot_duration_minutes * INTERVAL '1 minute')`
This guarantees that the actual physical duration and the agency's local wall-clock duration are identical and match the configured slot duration down to the second.

#### 4. Midnight Boundary Rule
Viewings are daytime events. The function validates `v_local_start::date = v_local_end::date`. Appointments crossing midnight in the agency's local time zone are rejected.

### 5.3 Slot Duration & Alignment Enforcement
- **Exact Duration Check (No Rounding)**:
  `IF (p_end_time - p_start_time) <> (v_schedule.slot_duration_minutes * INTERVAL '1 minute') THEN RAISE EXCEPTION ...`
  Rejects any appointment differing by even one second.
- **Exact Boundary Alignment**:
  `EXTRACT(SECOND FROM p_start_time) = 0` and `(offset_minutes % slot_duration_minutes) = 0`.
  Appointments that do not start on an exact slot boundary are rejected.

---

## 6. Reliable Lead Event Worker & Recovery Architecture

The `lead_events` table functions as a reliable transactional outbox for n8n automations.

### 6.1 Worker Claiming & Abandonment Recovery
To support multiple background workers without double-dispatch:
```sql
UPDATE lead_events
SET status = 'processing',
    attempt_count = attempt_count + 1,
    locked_at = NOW(),
    locked_by = :worker_id,
    lease_timeout_at = NOW() + INTERVAL '5 minutes',
    updated_at = NOW()
WHERE id IN (
    SELECT id FROM lead_events
    WHERE (status IN ('pending', 'failed') AND next_retry_at <= NOW())
       OR (status = 'processing' AND lease_timeout_at <= NOW())
    ORDER BY created_at ASC
    FOR UPDATE SKIP LOCKED
    LIMIT 10
)
RETURNING *;
```
- **Crash Recovery**: If a worker crashes while processing an event, the event's lease expires (`lease_timeout_at <= NOW()`). Subsequent claim queries automatically recover and re-process the abandoned event.
- **At-Least-Once Delivery**: Because a crash can occur after dispatching to n8n but before updating PostgreSQL, delivery is guaranteed **at-least-once**.
- **Receiver-Side Idempotency**: Every dispatch includes the `idempotency_key` in the webhook header (`X-Idempotency-Key`). n8n workflows and CRM connectors must de-duplicate against this key.
- **Retry & Dead-Letter**:
  - Success: `status = 'dispatched'`, `dispatched_at = NOW()`.
  - Failure: If `attempt_count >= max_attempts`, sets `status = 'dead_letter'`, records `last_error`, and alerts engineering. Otherwise sets `status = 'failed'` and computes exponential backoff: `next_retry_at = NOW() + (attempt_count ^ 3 * INTERVAL '30 seconds')`.

---

## 7. Migration Bootstrap & Runner Design (`scripts/migrate-agencies.ts`)

### 7.0 Agency migration order

For a fresh agency database, apply the complete ordered sequence:

1. `20261031000000_initial_agency_schema.sql`
2. `20261106000000_agency_persistence_hardening.sql`
3. `20261107000000_atomic_contact_consent.sql`
4. `20261108000000_appointment_lifecycle.sql`
5. `20261109000000_atomic_conversation_turns.sql`

The three Gate 1 files are additive follow-ups and must not be reordered. They have not been executed against PostgreSQL as part of this implementation.

### 7.1 Bootstrap Query for Fresh Databases
When onboarding an agency with a brand new, empty Supabase PostgreSQL database, `_schema_migrations` does not exist yet.
Before querying migration history, the runner executes a preliminary bootstrap statement:
```sql
CREATE TABLE IF NOT EXISTS _schema_migrations (
    version VARCHAR(64) PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    checksum VARCHAR(64) NOT NULL
);
```
Once bootstrapped, the runner queries `SELECT version, checksum FROM _schema_migrations` to determine pending files.

### 7.2 Connection Specification
- **Strictly Port 5432**: Connects via `database_host:5432/database_name` using `database_password_encrypted`.
- **Prohibited**: Port 6543 (transaction pooling) is forbidden for migration runners.
- **Transactional Application**: Every `.sql` migration file is wrapped in `BEGIN ... COMMIT`. If any statement fails, PostgreSQL rolls back the entire file.
- **Stop-on-Failure**: If any agency database migration fails, the process halts immediately.
- **Sanitized Output**: Passwords, connection URIs, and encryption keys are scrubbed from logs.
