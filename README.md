# AI Real Estate Assistant

A multi-tenant AI platform that helps real estate agencies engage website visitors, answer property-related questions, and capture qualified leads through an embeddable conversational assistant.

Built with **Next.js, TypeScript, Supabase, and Google Gemini**, the platform uses a shared application layer with isolated agency databases and a central tenant registry.

---

## Overview

Real estate websites receive enquiries outside business hours, repeat the same questions, and often lose potential leads before an agent can respond.

This project aims to address that gap with an AI-powered website assistant that can:

- Answer visitor questions using available property and agency information.
- Help visitors discover relevant properties.
- Maintain conversational context across interactions.
- Capture lead details and support human follow-up.
- Be embedded into agency websites without requiring a separate application for each agency.

The platform is designed around tenant isolation, server-side data access, and modular integrations.

## Architecture

The system uses a shared application deployment while keeping agency data isolated.

```mermaid
flowchart TB
    Visitor[Website Visitor]
    Widget[Embeddable Chat Widget]
    App[Next.js Application]
    Registry[(Central Tenant Registry)]
    AI[AI Conversation Engine]
    AgencyA[(Agency A Database)]
    AgencyB[(Agency B Database)]
    Integrations[External Integrations]

    Visitor --> Widget
    Widget --> App
    App --> Registry
    Registry --> App
    App --> AI
    AI --> AgencyA
    AI --> AgencyB
    App --> Integrations
```

### Multi-tenant design

- **Shared application:** One application serves multiple agencies.
- **Central registry:** Resolves tenant identity and routing information.
- **Dedicated agency databases:** Each agency has its own database boundary.
- **Server-side access:** Database credentials and privileged operations remain on the server.
- **Tenant-aware requests:** Requests are resolved against the appropriate agency context before tenant data is accessed.

This design avoids relying on browser-provided tenant database credentials.

For a deeper explanation, see [Architecture Documentation](docs/ARCHITECTURE.md).

## Key Features

### Conversational AI
- AI-powered visitor conversations.
- Context-aware response handling.
- Property and agency information retrieval.
- Structured response processing and validation.
- Provider abstraction for AI integrations.

### Embeddable Website Assistant
- Tenant-specific widget installation.
- Website-origin validation.
- Secure session initialization.
- Cross-origin embedding controls.
- Conversation history and visitor preferences.

### Lead Management
- Structured lead capture.
- Lead recipient validation.
- Email delivery integration through Resend.
- Tenant-specific lead handling.

### Multi-Tenant Infrastructure
- Centralized tenant resolution.
- Agency-specific database routing.
- Server-side credential handling.
- Tenant isolation boundaries.
- Secure session and request validation.

### Engineering and Testing
- TypeScript throughout the application.
- Automated tests for critical application behavior.
- Database migrations and SQL-level tests.
- Dedicated provisioning and validation scripts.

## Technology Stack

| Layer | Technology |
|---|---|
| Application | Next.js |
| Language | TypeScript |
| Styling | Tailwind CSS |
| Database | Supabase / PostgreSQL |
| AI | Google Gemini |
| Email | Resend |
| Automation | n8n integrations |
| Deployment | Vercel |
| Version Control | Git / GitHub |

## Security Principles

Security is a core architectural concern, particularly because the application serves multiple independent agencies.

The implementation is designed around:

- Keeping privileged credentials out of browser code.
- Resolving tenant context on the server.
- Isolating agency data at the database boundary.
- Validating website origins for embedded sessions.
- Using signed session and request-validation mechanisms.
- Applying controlled database operations for sensitive mutations.
- Avoiding trust in client-supplied tenant identifiers as proof of authorization.

See the architecture and database documentation for implementation details.

## Repository Structure

```text
.
├── docs/                 # Architecture and technical documentation
├── scripts/              # Provisioning and validation scripts
├── src/
│   ├── app/               # Next.js routes and application entry points
│   ├── components/        # UI and widget components
│   ├── lib/               # Shared infrastructure and utilities
│   ├── modules/           # Domain and application modules
│   └── services/          # External and internal service integrations
├── supabase/
│   ├── migrations/        # Database migrations
│   ├── registry/          # Central registry database resources
│   └── tests/             # Database tests
└── README.md
```

## Documentation

| Document | Description |
|---|---|
| [Architecture](docs/ARCHITECTURE.md) | System design, components, data flow, and security boundaries |
| [Database](docs/DATABASE.md) | Database structure and data-access design |
| [Widget Installation](docs/AGENCY_WIDGET_INSTALLATION.md) | Installing the assistant on an agency website |
| [Lead Email Delivery](docs/LEAD_EMAIL_DELIVERY.md) | Lead notification and email delivery behavior |

## Development

### Prerequisites

- Node.js
- npm
- A Supabase project
- Required AI and integration credentials

### Setup

Clone the repository:

```bash
git clone https://github.com/AyyanKhattak1/ai-realestate-assistant.git
cd ai-realestate-assistant
```

Install dependencies:

```bash
npm install
```

Configure the required environment variables using your own development credentials. Never commit `.env` files or production secrets.

Start the development server:

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

Additional configuration and database setup are required before the application can run as a complete multi-tenant deployment.

## Project Status

This is an actively developed engineering project.

The repository includes the core application architecture, tenant-resolution infrastructure, widget security mechanisms, database migrations, AI conversation functionality, lead-handling components, and automated tests.

Some deployment-dependent capabilities require correctly configured infrastructure, database migrations, credentials, and external integrations. The presence of implementation code does not necessarily mean every capability is enabled in a live production environment.

## Engineering Goals

The project is being developed with an emphasis on:

- Secure multi-tenant architecture.
- Clear separation of application and infrastructure concerns.
- Reliable AI-assisted workflows.
- Maintainable and testable TypeScript code.
- Controlled database access and migrations.
- Practical deployment and operational readiness.
