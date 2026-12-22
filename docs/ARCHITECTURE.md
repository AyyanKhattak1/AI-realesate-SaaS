# UqabAI — Real Estate AI Assistant

> A reusable conversational AI application deployed independently for each real estate agency.

> **Current production model:** each deployment is pinned to exactly one agency by server-only configuration and connects directly to that deployment's dedicated Supabase database. Production request resolution and embed CSP do not call the Central Registry. Registry schema and resolver sections below describe retained legacy/platform components and test abstractions; they are not part of the production request path.

## 1. Project Overview

UqabAI Real Estate AI Assistant is a cloud-based platform that enables real estate agencies to deploy an AI-powered assistant directly on their websites.

The assistant helps prospective buyers and renters discover properties, ask questions about listings, compare available options, and share their contact details with an agency. Its architecture is designed around tenant isolation, server-side data access, grounded AI responses, and modular integrations.

### Core objectives

- Give website visitors an interactive way to discover properties.
- Help agencies capture and qualify potential leads.
- Keep each agency's data and configuration isolated.
- Prevent AI-generated property claims that are not supported by actual listing data.
- Provide a reusable codebase that can be deployed independently for each agency.
- Allow integrations and automation workflows to evolve independently of the core application.

## 2. Product Features

### Conversational property discovery

- Natural-language conversations with an AI assistant.
- Property searches using structured listing data.
- Property details and comparison experiences.
- Inventory filters and property-specific information.
- Context-aware conversation history and session restoration.
- Structured responses for property cards and other supported interface components.

### Lead capture

- Visitor contact information collection.
- Consent-aware lead capture.
- Agency-specific lead handling.
- Persistent lead records and supporting consent information.
- Email notification integration through the notification provider layer.

### Agency-specific experiences

- Dedicated agency database.
- Agency-specific presentation and assistant configuration.
- Verified website domains for widget installation.
- Hosted embeddable assistant experience.
- Agency information and branding components.

### Deployment capabilities

- Deployment-pinned server-side tenant resolution.
- One dedicated database connection per deployment.
- Configurable AI provider abstractions.
- Rate-limiting and quota infrastructure.
- Modular integration interfaces.
- Automated workflow integration through external services.

> Appointment booking, calendar synchronization, CRM synchronization, and additional notification channels depend on the corresponding services and deployment configuration. They should not be considered universally enabled platform features.

## 3. High-Level Architecture

The product follows a **shared codebase, independent deployment and database per agency** architecture.

Each agency deployment is configured for one agency and one Supabase PostgreSQL project. A request cannot select another deployment or agency.

```mermaid
flowchart TB
    V["Visitor on Agency Website"]
    W["Embeddable UqabAI Widget"]
    APP["Agency-specific Next.js Deployment"]
    CFG["Server-only pinned configuration"]
    RES["Tenant Resolution and Security"]
    AI["AI Conversation Engine"]
    EVID["Property Evidence and Validation"]
    DB1[("This Deployment's Agency Database")]
    INT["Integration and Notification Layer"]
    N8N["External Automation Workflows"]

    V --> W
    W -->|"HTTPS requests"| APP
    APP --> RES
    RES --> CFG
    RES --> AI
    AI --> EVID
    EVID -->|"Deployment-scoped access"| DB1
    DB1 --> INT
    INT --> N8N
```

### Architectural layers

| Layer | Responsibility |
|---|---|
| Widget | Visitor-facing chat and property experiences |
| Application | HTTP routes, application orchestration, and server-side execution |
| Deployment configuration | One agency identity, public embed identifier, allowed domains, status, and trusted limits |
| AI engine | Conversation processing, model interaction, and tool execution |
| Evidence layer | Validation and projection of property information |
| Agency databases | Agency-specific listings, leads, conversations, and operational data |
| Integration layer | External notifications, automation, and provider connections |

## 4. Agency Deployment Isolation

### Reusable code, isolated deployments

The codebase is reused, but each production deployment is pinned to one agency and that agency's dedicated Supabase database.

This design separates application reuse from business-data isolation.

```mermaid
flowchart TD
    CODE["Reusable codebase"]
    DEP_A["Agency A deployment + config"]
    CODE --> DEP_A
    DEP_A --> DB_A[("Agency A Database")]
    CODE --> DEP_B["Agency B deployment + config"]
    DEP_B --> DB_B[("Agency B Database")]
```

### Deployment-pinned tenant configuration

The production runtime reads validated server-only configuration for its one agency.

It contains:

- Agency UUID and display identity.
- One public embed token identifier.
- Explicit verified website domains and active status.
- Trusted rate limit and monthly quota values.
- The deployment's Supabase project URL and service-role key in server-only variables.

Visitors cannot override any of these values. Production session, chat, lead, origin-assertion, and embed-policy paths do not call the Central Registry or its credential resolver. Atomic rate-limit and quota RPCs run in the agency deployment database.

The pinned configuration contract uses `AGENCY_DEPLOYMENT_AGENCY_ID`, `AGENCY_DEPLOYMENT_EMBED_TOKEN`, `AGENCY_DEPLOYMENT_VERIFIED_DOMAINS_JSON`, `AGENCY_DEPLOYMENT_STATUS`, `AGENCY_DEPLOYMENT_RATE_LIMIT_RPM`, `AGENCY_DEPLOYMENT_MONTHLY_MESSAGE_QUOTA`, `AGENCY_DEPLOYMENT_SLUG`, `AGENCY_DEPLOYMENT_NAME`, and `AGENCY_DEPLOYMENT_TIMEZONE`. The database connection remains in server-only `AGENCY_DEPLOYMENT_SUPABASE_URL` and `AGENCY_DEPLOYMENT_SUPABASE_SERVICE_ROLE_KEY`. Existing `APP_URL`, `SESSION_ACTIVE_KID`, `SESSION_SIGNING_KEYS`, and `DISTRIBUTED_RATE_LIMIT_HMAC_KEY` continue to support origin assertions, session signing, and pseudonymous rate-limit buckets.

### Dedicated agency databases

Each agency database contains its own operational data, including:

- Agency configuration.
- Property listings and related information.
- Leads and consent records.
- Conversation history.
- Appointment-related records and procedures.
- Integration and event-outbox data.

A request resolved for one agency must execute only against that agency's database.

## 5. Request Lifecycle and Tenant Resolution

All production widget requests are processed through the server.

```mermaid
sequenceDiagram
    participant Visitor
    participant Widget
    participant App as Next.js Backend
    participant Config as Deployment configuration
    participant AgencyDB as Agency Database
    participant AI as AI Engine

    Visitor->>Widget: Open assistant
    Widget->>App: Initialize with embed token and Origin
    App->>Config: Match pinned public token and verify origin
    Config-->>App: Pinned agency context
    App-->>Widget: Session initialization

    Visitor->>Widget: Ask a property question
    Widget->>App: Send message and session
    App->>Config: Validate the same pinned token and origin
    App->>AgencyDB: Retrieve scoped property and conversation data
    AgencyDB-->>App: Agency-specific data
    App->>AI: Process conversation with validated evidence
    AI-->>App: Structured response plan
    App-->>Widget: Validated response and UI blocks
    Widget-->>Visitor: Display answer and property information
```

### Tenant resolution principles

1. The widget supplies its public embed identifier and request origin.
2. The backend matches the token to this deployment's configured public identifier.
3. Server-only configuration supplies agency identity, active status, trusted limits, and verified domains.
4. The backend establishes a server-owned tenant context.
5. Application services receive that context and use only the deployment's configured agency database.
6. Invalid or unresolved tenant requests fail closed.

The public embed token is an identifier, not an administrative credential. It does not grant access to database credentials or agency administration.

## 6. AI Conversation and Property Evidence

The AI engine is designed to answer property questions using agency-provided listing data rather than relying on model-generated assumptions.

### Conversation pipeline

```mermaid
flowchart TD
    Q["Visitor Message"]
    C["Conversation Context"]
    T["Tenant-Scoped Services"]
    S["Property Search and Retrieval"]
    P["Property Evidence Projection"]
    M["AI Model and Tool Calling"]
    R["Structured Response Plan"]
    V["Server Validation"]
    UI["Widget Response Components"]

    Q --> C
    C --> T
    T --> S
    S --> P
    P --> M
    M --> R
    R --> V
    V --> UI
```

### Grounded property responses

Property records are projected into an allowlisted evidence structure before they enter the model's conversation context.

The evidence layer is responsible for:

- Exposing only visitor-relevant property fields.
- Rejecting malformed or cross-agency records.
- Handling duplicate property identifiers safely.
- Preserving internal source and agency provenance.
- Preventing unsupported comparisons and numerical claims.

The model is not treated as the source of truth for property availability, prices, dimensions, or listing details.

### Deterministic response rendering

The assistant uses a structured response plan rather than trusting arbitrary model-generated interface content.

The backend validates the plan and resolves property references against available evidence. The widget then renders approved response components, such as:

- Property cards.
- Property comparisons.
- Inventory information.
- Agency information.
- Appointment-related information where supported.

Unsupported or invalid model output is not treated as verified property information.

## 7. Widget and User Experience Architecture

The visitor-facing widget is built with React, TypeScript, and Tailwind CSS.

Its components separate conversation behavior from the rendering of individual response types.

### Main experience areas

- Chat drawer and conversation interface.
- Message list and individual message rendering.
- Contact capture form.
- Proactive notification components.
- Property cards and verified listing details.
- Inventory filters.
- Agency information display.
- Session initialization and restoration.

The application also provides a hosted tenant-specific embed experience.

### Widget security

The widget is designed to operate without direct access to agency database credentials.

Security controls include:

- Server-side tenant resolution.
- Origin verification against registered domains.
- Tenant-specific frame policies for hosted embeds.
- Signed session tokens.
- Request validation.
- Rate-limiting infrastructure.
- Server-side enforcement of tenant boundaries.

CORS and browser origin checks are not treated as substitutes for authentication or authorization.

## 8. Data and Database Architecture

Supabase PostgreSQL provides the persistence layer.

The database architecture uses dedicated agency environments and database-enforced mutation boundaries for critical operations.

### Data responsibilities

| Data area | Responsibility |
|---|---|
| Agency settings | Agency-specific assistant and business configuration |
| Properties | Listing information and searchable property data |
| Leads | Visitor contact and qualification records |
| Consent | Lead consent history and related metadata |
| Conversations | Persisted visitor and assistant messages |
| Appointments | Viewing-related records and controlled lifecycle operations |
| Event outbox | Reliable asynchronous event delivery |

### Critical mutation boundaries

Sensitive operations are not treated as ordinary unrestricted database writes.

Database procedures and restricted permissions are used for important mutation workflows, including lead capture, consent persistence, appointment lifecycle operations, and conversation persistence.

The application must not assume that Row Level Security alone protects against privileged service-role access.

### Conversation persistence

Conversation history is stored through tenant-aware persistence services.

The architecture supports:

- Saving conversation turns.
- Restoring previous conversation history.
- Separating demo and production conversation stores.
- Validating structured response metadata before restoring it.

## 9. Integrations and Provider Architecture

External dependencies are organized behind provider and service interfaces to reduce vendor lock-in.

### AI providers

The AI provider abstraction separates model-specific communication from the conversation engine.

Google Gemini is the configured production provider in the current implementation. Additional providers can be integrated through the provider abstraction.

### Notification and automation

The integration layer provides boundaries for external services such as:

- Email delivery.
- SMS and messaging providers.
- Calendar systems.
- CRM platforms.
- External workflow automation.

Resend is implemented as an email notification integration. n8n can be used to orchestrate external workflows, including notifications and CRM-related automation.

### Reliable event delivery

The event-outbox architecture supports asynchronous processing.

Events can be claimed by workers using database concurrency controls, with leases and idempotency mechanisms designed to make retries safer.

External side effects still require appropriate recovery and idempotency handling; a database transaction alone cannot guarantee exactly-once execution across external systems.

## 10. Technology Stack

| Area | Technology |
|---|---|
| Language | TypeScript |
| Application framework | Next.js App Router |
| Frontend | React |
| Styling | Tailwind CSS |
| Validation | Zod |
| Database | PostgreSQL |
| Backend services | Supabase |
| AI provider | Google Gemini |
| Email integration | Resend |
| Workflow automation | n8n |
| Hosting | Vercel |
| Version control | Git and GitHub |

## 11. Codebase Organization

The project separates application routing, domain logic, provider integrations, shared utilities, and database assets.

```text
src/
├── app/                  # Next.js pages and API routes
├── components/
│   └── widget/           # Visitor-facing assistant components
├── config/               # Application and demo configuration
├── lib/
│   ├── api/              # API handlers
│   ├── runtime/          # Runtime composition
│   ├── security/         # Security and request protections
│   └── validation/       # Runtime input validation
├── modules/
│   ├── appointments/     # Appointment domain services
│   ├── chat/             # Conversation engine and persistence
│   ├── demo/             # Fixed demo environment
│   ├── properties/       # Property services
│   └── tenant/           # Tenant resolution and agency services
├── providers/
│   ├── ai/               # AI provider implementations
│   └── integrations/     # External service integrations
└── types/                # Shared TypeScript contracts

supabase/
├── migrations/           # Agency database migrations
├── registry/
│   └── supabase/
│       └── migrations/  # Central registry migrations
├── seeds/                # Demo data
└── tests/                # Database regression tests

scripts/                  # Test, evaluation, and provisioning scripts
docs/                     # Architecture and engineering documentation
```

## 12. Deployment Model

The shared Next.js application is deployed through Vercel.

Supabase provides the central registry and dedicated agency database environments.

The deployment model separates:

- Application deployment.
- Central registry configuration.
- Agency database provisioning.
- Database migrations.
- Environment-specific credentials.
- External provider configuration.

A successful application deployment does not, by itself, prove that every tenant database has the required migrations or that every external integration is configured.

Each environment must be validated against its required database schema, server-side configuration, and integration dependencies.

## 13. Implementation Status and Engineering Boundaries

The project contains implemented application features as well as infrastructure and integrations that require additional deployment or operational configuration.

| Area | Current position |
|---|---|
| Shared Next.js application | Implemented |
| Embeddable widget | Implemented |
| Hosted tenant embed | Implemented |
| Central tenant resolution | Implemented |
| Dedicated tenant database access | Implemented in application architecture |
| Tenant-aware conversation persistence | Implemented; database migration deployment must be verified per environment |
| Grounded property evidence | Implemented |
| Structured response validation | Implemented |
| Lead capture and consent workflows | Implemented in application and database code; deployment must be verified |
| AI provider abstraction | Implemented; Gemini is the configured production provider |
| Email notification integration | Resend adapter implemented |
| Distributed rate limiting | Infrastructure and migration work exists; production activation must be verified |
| Appointment lifecycle | Application and database workflow code exists; operational readiness depends on deployed schema and configured services |
| Complete agency onboarding | Still requires operational validation and automation |
| CRM and calendar integrations | Extension points exist; individual provider integrations require configuration and implementation |

This distinction is intentional: source-code implementation, successful automated tests, deployed database migrations, and production operational readiness are separate milestones.

## 14. Engineering Principles

The project is guided by the following principles:

1. **Tenant isolation by design** — agency data access must remain scoped to the resolved tenant.
2. **Server-side trust boundaries** — browser clients never receive privileged database credentials.
3. **Evidence-based AI** — property claims must be supported by retrieved agency data.
4. **Deterministic critical operations** — important mutations and response rendering should be validated by application or database logic.
5. **Modular integrations** — external providers should not dictate the core domain architecture.
6. **Explicit operational boundaries** — implemented code must not be confused with deployed or production-ready infrastructure.
7. **Recoverable workflows** — asynchronous operations should account for retries, idempotency, and failure recovery.

---

**Project:** UqabAI Real Estate AI Assistant
**Architecture:** Multi-tenant, shared application with dedicated agency databases
**Primary stack:** Next.js, TypeScript, React, Supabase, PostgreSQL, Gemini, and Vercel
