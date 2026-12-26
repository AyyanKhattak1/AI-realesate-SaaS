# Product Specification — UqabAI Real Estate AI Assistant

## 1. Product Vision & Business Model

**UqabAI Real Estate AI Assistant** is a reusable AI lead-generation and appointment-booking product engineered specifically for real estate agencies.

The business operates a **Single Codebase, Dedicated Agency Environment** model:
- The product is built once and deployed as a unified application codebase.
- Every agency onboarded receives its own completely independent assistant environment and dedicated Supabase PostgreSQL database.
- Each agency retains complete ownership and physical isolation of its property listings, customer leads, conversation transcripts, appointments, and CRM credentials.
- No real estate agency ever shares business or customer data with another agency.

Its primary objective is to convert website visitors into qualified leads, property enquiries, booked viewings, and agent consultations around the clock.

---

## 2. Target Audience & Personas

- **Website Visitors (End Prospects)**:
  - **Buyers**: Looking for residential or commercial properties within specific locations, budgets, and specifications.
  - **Renters**: Seeking rental listings matching move-in dates, budgets, pet policies, and lease terms.
  - **Sellers & Landlords**: Inquiring about property valuations, listing services, agency fees, and selling procedures.
- **Real Estate Agencies (Tenants)**:
  - Multi-agent or boutique brokerages wanting 24/7 lead capture, qualification, and automated appointment bookings integrated with their operational workflows without manual triage.

---

## 3. Core Capabilities

1. **Conversational Website AI Assistant**:
   - Lightweight, responsive embeddable chat interface deployed on agency websites via a single script tag.
   - Natural language dialogue tuned for real estate domain interactions.

2. **Intent Recognition**:
   - Detects and categorizes prospect intent (buying, renting, selling/valuation, general agency inquiry, viewing request).
   - Dynamically steers the conversation based on user goals.

3. **Property & Agency Knowledge Base**:
   - Accurately answers questions regarding agency services, working hours, coverage areas, listing processes, and buyer/tenant FAQs.

4. **Property Discovery & Recommendation**:
   - Dynamically searches and presents matching listings based on prospect criteria (budget, bedrooms, property type, location, amenities).
   - Generates clickable property previews with direct links to full listing pages on the agency's website.
   - Supports evidence-grounded comparison of retrieved properties; unavailable or incompatible fields are shown as unknown.

5. **Property Data Ingestion**:
   - **Website Extraction**: Scrapes and synchronizes property listings directly from the agency's existing website catalog.
   - **CRM & API Connectors**: Pulls live inventory from agency property management CRMs and MLS/listing APIs into the agency's dedicated database.

6. **Lead Qualification**:
   - Collects and validates critical qualification parameters:
     - Target budget / price ceiling.
     - Preferred locations / neighborhoods.
     - Property category and type (e.g., apartment, villa, townhouse, commercial).
     - Timeline (e.g., immediate, 1–3 months, exploratory).
     - Financing status (pre-approved mortgage, cash buyer, investor).

7. **Contact Information Capture**:
   - Contextually collects prospect full name, phone/WhatsApp number, email, and preferred contact method once interest is established.

8. **Viewing & Consultation Scheduling**:
   - Coordinates viewing availability for specific properties or general agent consultations against agency availability rules.
   - Collects preferred date and time slots directly within the conversation.
   - When times cannot be verified, visitors can explicitly request an agent-confirmed viewing for a property already verified in their conversation. A saved request is not a booked appointment.

9. **Confirmations & Reminders**:
   - Triggers booking acknowledgments and automated appointment reminders to prospects via external automations (n8n).

10. **Automated Follow-Ups**:
    - Re-engages drop-off prospects who initiated inquiries or requested further details.

11. **Agency Staff Notifications**:
    - Instantly alerts agency agents/sales teams via WhatsApp, email, SMS, or CRM webhook upon receiving a qualified lead or viewing booking.

---

## 4. Scope Boundaries & Initial Non-Goals

- **NO Customer-Facing Agency Dashboard**: In the initial product release, there is **no** agency-facing web portal or dashboard UI. Agency configuration, lead routing, and notifications are managed via administrative database records, dedicated Supabase instances, and automated external pipelines (n8n / webhooks).
- **NO Shared Tenant Databases**: There is no shared multi-tenant database table where multiple agencies' records reside together. Every agency has its own Supabase project.
- **NO Invented Information (Zero Hallucination)**: The AI assistant will never speculate, make up, or extrapolate listings, pricing, dimensions, or availability. If a property is not in the verified agency catalog, the assistant politely informs the user and captures their requirements for an agent to follow up.
- **NO Direct In-Chat Financial Transactions**: The assistant does not process deposits, fees, or lease agreements directly in chat.
