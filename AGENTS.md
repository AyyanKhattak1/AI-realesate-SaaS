<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

# AGENTS.md — Instructions for AI Coding Agents

This document defines core conventions and operating principles for AI coding agents (such as Codex, Claude, Gemini, etc.) working on the **UqabAI Real Estate AI Assistant** codebase.

---

## 1. Core Principles

- **Preserve Existing Architecture**: Respect the directory structure, component patterns, and dedicated-database multi-tenant paradigm established in `docs/ARCHITECTURE.md` and `docs/DATABASE.md`. Do not introduce ad-hoc architectural paradigms or alternative routing patterns.
- **Strict TypeScript Throughout**: All new and modified code must be strictly typed. Avoid `any` types; define and share explicit domain interfaces and types under `src/types/`.
- **Reusable, Modular Components**: Build clean, single-responsibility components and utility modules. Keep UI components decoupled from business logic and database queries.
- **Secure Coding Practices**:
  - Never expose API keys, database credentials, service role keys, or secrets in client-side code or public environment variables.
  - Public environment variables must be strictly limited to non-sensitive identifiers (e.g., `NEXT_PUBLIC_...`).
  - Validate all inputs on the server using schema validation (e.g., Zod).
  - Enforce tenant verification and domain whitelisting on every API route before connecting to an agency database.
- **Avoid Unnecessary Dependencies**: Prefer native web APIs, standard library functions, and existing dependencies. Do not install new packages without explicit architectural justification.
- **Check Architecture First**: Never implement features without checking `docs/ARCHITECTURE.md`, `docs/PRODUCT_SPEC.md`, and `docs/DATABASE.md` first. Ensure your implementation aligns with documented technical choices and non-goals.
- **Keep Documentation Updated**: Whenever architectural decisions or technical patterns evolve, update the relevant files in `docs/` in the same pull request/commit.
- **Explain Large Architectural Changes**: Do not make large architectural changes or refactors without explaining the rationale, impact, and alternatives first.

---

## 2. Dedicated-Database Architecture Rules

- **Dedicated Agency Databases**: Every real estate agency onboarded has its own independent Supabase project and PostgreSQL database.
- **No `agency_id` in Dedicated Agency Tables**: Because each database is isolated, agency business tables (`properties`, `leads`, `conversations`, `messages`, `appointments`, etc.) do **NOT** use `agency_id` columns or cross-tenant partitioning keys.
- **Zero Direct Anonymous Access**: Browser clients must **never** connect directly to an agency's Supabase instance. All reads, writes, and AI tool operations are mediated strictly through authenticated Next.js backend services.
- **Credential Separation**: The Supabase service-role key (used for Supabase API / PostgREST) and direct PostgreSQL database password (used for direct TCP DDL migration scripts) are fundamentally different credentials and must never be conflated.
- **Central Registry as Single Source of Truth for Routing**: The Central Tenant Registry authoritatively stores verified domains, embed token mappings, rate limits, and encrypted credentials. It must **NEVER** store business data.
- **Atomic Appointments & Settings Singleton**: Appointments must be booked using the database-level atomic booking procedure to prevent concurrency overbooking. Agency settings are strictly guarded as singletons.
- **Zero Cross-Agency Data Access**: No agency may ever access or query another agency's database.
- **Service Layer & Tenant Context Propagation**: Core business logic (`src/modules/`) must remain decoupled from HTTP presentation layers. All domain service operations must accept an explicit `TenantContext` resolved on the server. Public embed tokens are strictly identifiers, never secrets or authentication credentials.

---

## 3. Real Estate Data Integrity

- **Zero Hallucination Rule**: The AI assistant must never fabricate or invent property listings, prices, availability, locations, or amenities.
- Property details presented to prospects must originate directly from verified data sources within that agency's dedicated database catalog (populated via website extraction or verified CRM/API connectors).
