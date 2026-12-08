-- Deterministic, fictional UqabAI demo data. Never use for a real agency.
-- Requires agency migrations through 20261106000000_agency_persistence_hardening.sql.
-- All listing URLs use the reserved .example domain; no live listing images or
-- real visitor/contact data are inserted.
BEGIN;

INSERT INTO agency_settings (
  id, is_singleton, agency_name, brand_color, timezone, default_currency,
  assistant_name, assistant_instructions, operating_hours, qualification_criteria
) VALUES (
  '90000000-0000-4000-8000-000000000001', TRUE,
  'UqabAI Demo Agency', '#9b7a42', 'Europe/London', 'GBP',
  'UqabAI Demo Assistant',
  'This fictional UK demonstration agency serves London. Every property is synthetic sample data, not real inventory. Clearly disclose that fact when discussing listings. Never imply sample prices, availability, or booking slots are real.',
  '{"monday":{"start":"09:00","end":"17:30"},"tuesday":{"start":"09:00","end":"17:30"},"wednesday":{"start":"09:00","end":"17:30"},"thursday":{"start":"09:00","end":"17:30"},"friday":{"start":"09:00","end":"17:00"},"saturday":{"start":"10:00","end":"14:00"},"sunday":null}'::jsonb,
  '{"collect_budget":true,"collect_timeline":true,"collect_property_type":true}'::jsonb
)
ON CONFLICT (is_singleton) DO UPDATE SET
  agency_name=EXCLUDED.agency_name, brand_color=EXCLUDED.brand_color,
  timezone=EXCLUDED.timezone, default_currency=EXCLUDED.default_currency,
  assistant_name=EXCLUDED.assistant_name,
  assistant_instructions=EXCLUDED.assistant_instructions,
  operating_hours=EXCLUDED.operating_hours,
  qualification_criteria=EXCLUDED.qualification_criteria;

INSERT INTO property_sources (id, source_name, source_type, status, config)
VALUES ('90000000-0000-4000-8000-000000000002', 'UqabAI fictional demo catalog', 'manual', 'active',
  '{"is_demo_sample":true,"notice":"Synthetic sample inventory only"}'::jsonb)
ON CONFLICT (id) DO UPDATE SET source_name=EXCLUDED.source_name,
  source_type=EXCLUDED.source_type, status=EXCLUDED.status, config=EXCLUDED.config;

INSERT INTO properties (
  id, source_id, external_id, title, description, listing_type, property_type,
  status, price, currency, rental_frequency, bedrooms, bathrooms, area_value,
  area_unit, city, community, amenities, features, listing_url, featured,
  last_synced_at, last_verified_at, is_demo_sample, verification_status
) VALUES
(
  '90000000-0000-4000-8000-000000000101','90000000-0000-4000-8000-000000000002','DEMO-SALE-001',
  'DEMO SAMPLE — Camden Garden Flat',
  'Fictional two-bedroom London flat created solely to demonstrate search and comparison.',
  'sale','apartment','available',725000,'GBP',NULL,2,1,850,'sqft','London','Camden',
  ARRAY['balcony','shared_garden'],
  '{"demo_notice":"Synthetic sample listing; not real agency inventory."}'::jsonb,
  'https://uqabai-demo.example/properties/DEMO-SALE-001',FALSE,NULL,NULL,TRUE,'unknown'
),
(
  '90000000-0000-4000-8000-000000000102','90000000-0000-4000-8000-000000000002','DEMO-SALE-002',
  'DEMO SAMPLE — Greenwich Terraced-Style Home',
  'Fictional three-bedroom terraced-style London home created solely to demonstrate property details.',
  'sale','townhouse','available',675000,'GBP',NULL,3,1.5,1100,'sqft','London','Greenwich',
  ARRAY['courtyard','parking'],
  '{"demo_notice":"Synthetic sample listing; not real agency inventory."}'::jsonb,
  'https://uqabai-demo.example/properties/DEMO-SALE-002',FALSE,NULL,NULL,TRUE,'unknown'
),
(
  '90000000-0000-4000-8000-000000000103','90000000-0000-4000-8000-000000000002','DEMO-RENT-001',
  'DEMO SAMPLE — Hackney City Flat',
  'Fictional one-bedroom London rental created solely to demonstrate rent search.',
  'rent','apartment','available',2200,'GBP','monthly',1,1,560,'sqft','London','Hackney',
  ARRAY['balcony','lift'],
  '{"demo_notice":"Synthetic sample listing; not real agency inventory."}'::jsonb,
  'https://uqabai-demo.example/properties/DEMO-RENT-001',FALSE,NULL,NULL,TRUE,'unknown'
)
ON CONFLICT (id) DO UPDATE SET
  source_id=EXCLUDED.source_id, external_id=EXCLUDED.external_id, title=EXCLUDED.title,
  description=EXCLUDED.description, listing_type=EXCLUDED.listing_type,
  property_type=EXCLUDED.property_type, status=EXCLUDED.status, price=EXCLUDED.price,
  currency=EXCLUDED.currency, rental_frequency=EXCLUDED.rental_frequency,
  bedrooms=EXCLUDED.bedrooms, bathrooms=EXCLUDED.bathrooms, area_value=EXCLUDED.area_value,
  area_unit=EXCLUDED.area_unit, city=EXCLUDED.city, community=EXCLUDED.community,
  amenities=EXCLUDED.amenities, features=EXCLUDED.features, listing_url=EXCLUDED.listing_url,
  featured=EXCLUDED.featured, is_demo_sample=TRUE, verification_status='unknown';

INSERT INTO availability_schedules (
  id, day_of_week, start_time, end_time, slot_duration_minutes,
  max_bookings_per_slot, is_active
) VALUES
('90000000-0000-4000-8000-000000000201',1,'10:00','17:00',30,1,TRUE),
('90000000-0000-4000-8000-000000000202',2,'10:00','17:00',30,1,TRUE),
('90000000-0000-4000-8000-000000000203',3,'10:00','17:00',30,1,TRUE),
('90000000-0000-4000-8000-000000000204',4,'10:00','17:00',30,1,TRUE),
('90000000-0000-4000-8000-000000000205',5,'10:00','17:00',30,1,TRUE),
('90000000-0000-4000-8000-000000000206',6,'10:00','14:00',30,1,TRUE)
ON CONFLICT (id) DO UPDATE SET day_of_week=EXCLUDED.day_of_week,
  start_time=EXCLUDED.start_time, end_time=EXCLUDED.end_time,
  slot_duration_minutes=EXCLUDED.slot_duration_minutes,
  max_bookings_per_slot=EXCLUDED.max_bookings_per_slot, is_active=EXCLUDED.is_active;

COMMIT;
