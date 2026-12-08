# GEMINI.md — Antigravity Agent Guidelines

Welcome to the **UqabAI Real Estate AI Assistant** project.

## Source of Truth

- **Coding Conventions & Agent Rules**: Follow [AGENTS.md](./AGENTS.md).
- **Product Vision & Requirements**: Refer to [docs/PRODUCT_SPEC.md](./docs/PRODUCT_SPEC.md).
- **Technical Architecture & Data Flows**: Refer to [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md).
- **Database Schema & Multi-Tenant Model**: Refer to [docs/DATABASE.md](./docs/DATABASE.md).

Always consult the documentation in `docs/` as the single source of truth before suggesting, designing, or implementing new functionality. Do not recreate or duplicate the full architectural specification here.

---

## Operating Instructions for Antigravity

1. **Adhere to AGENTS.md**: Strict TypeScript, modular design, dedicated-database architecture, and zero client-side secret exposure apply to every change.
2. **Consult Docs Before Action**: Check `docs/PRODUCT_SPEC.md` to ensure any requested feature is within scope (remember: **no agency dashboard** in the initial product). Check `docs/ARCHITECTURE.md` to verify system boundaries (e.g., core Next.js app vs. external n8n automations).
3. **Dedicated Database Guardrail**: Every agency has its own isolated Supabase database. Do not add `agency_id` columns to agency business tables. Ensure the backend resolves the tenant via the Central Registry before querying the agency's dedicated database.
4. **Data Reliability**: Property information must always be backed by reliable data sources (database, extraction, CRM). The AI agent must never hallucinate listings or pricing.
5. **Concise and Focused Changes**: Make surgical, clean modifications. Update documentation in `docs/` when architectural decisions evolve.
