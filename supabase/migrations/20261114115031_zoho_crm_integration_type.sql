-- Migration: 20261114115031_zoho_crm_integration_type.sql
-- Add 'zoho_crm' to integrations.integration_type check constraint
--
-- The initial agency schema strictly enumerated 7 allowed integration types:
-- ('n8n_webhook', 'hubspot', 'salesforce', 'follow_up_boss', 'google_calendar', 'whatsapp_cloud', 'custom_webhook')
--
-- This migration expands the allowed types to include 'zoho_crm' for the Zoho CRM OAuth milestone,
-- and adds a unique partial index to ensure at most one Zoho CRM integration configuration per agency.

ALTER TABLE integrations DROP CONSTRAINT IF EXISTS integrations_integration_type_check;

ALTER TABLE integrations ADD CONSTRAINT integrations_integration_type_check
    CHECK (integration_type IN (
        'n8n_webhook',
        'hubspot',
        'salesforce',
        'follow_up_boss',
        'google_calendar',
        'whatsapp_cloud',
        'custom_webhook',
        'zoho_crm'
    ));

-- Enforce singleton pattern per integration type where applicable
CREATE UNIQUE INDEX IF NOT EXISTS idx_integrations_unique_zoho_crm
    ON integrations (integration_type)
    WHERE integration_type = 'zoho_crm';

