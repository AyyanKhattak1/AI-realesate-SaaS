-- Milestone 4: database-side inventory aggregation for one dedicated agency DB.
-- This function runs as the caller; it has no tenant selector or cross-DB access.
CREATE OR REPLACE FUNCTION public.get_inventory_facets(p_demo_only BOOLEAN DEFAULT FALSE)
RETURNS JSONB
LANGUAGE SQL
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
  WITH eligible AS (
    SELECT
      NULLIF(btrim(regexp_replace(city, '\s+', ' ', 'g')), '') AS city_display,
      NULLIF(btrim(regexp_replace(community, '\s+', ' ', 'g')), '') AS neighbourhood_display,
      property_type
    FROM public.properties
    WHERE status IN ('available', 'under_offer')
      AND (NOT p_demo_only OR is_demo_sample IS TRUE)
  ),
  normalized AS (
    SELECT
      city_display,
      lower(city_display) AS city_key,
      neighbourhood_display,
      lower(neighbourhood_display) AS neighbourhood_key,
      property_type
    FROM eligible
  ),
  city_groups AS (
    SELECT city_key, min(city_display COLLATE "C") AS name, count(*) AS count
    FROM normalized
    WHERE city_key IS NOT NULL
    GROUP BY city_key
  ),
  neighbourhood_groups AS (
    SELECT city_key, neighbourhood_key,
      min(city_display COLLATE "C") AS city,
      min(neighbourhood_display COLLATE "C") AS name,
      count(*) AS count
    FROM normalized
    WHERE city_key IS NOT NULL AND neighbourhood_key IS NOT NULL
    GROUP BY city_key, neighbourhood_key
  ),
  property_type_groups AS (
    SELECT property_type AS type, count(*) AS count
    FROM normalized
    GROUP BY property_type
  )
  SELECT jsonb_build_object(
    'inventoryCount', (SELECT count(*) FROM eligible),
    'cities', COALESCE((SELECT jsonb_agg(jsonb_build_object('name', name, 'count', count) ORDER BY city_key) FROM city_groups), '[]'::jsonb),
    'neighbourhoods', COALESCE((SELECT jsonb_agg(jsonb_build_object('name', name, 'city', city, 'count', count) ORDER BY city_key, neighbourhood_key) FROM neighbourhood_groups), '[]'::jsonb),
    'propertyTypes', COALESCE((SELECT jsonb_agg(jsonb_build_object('type', type, 'count', count) ORDER BY type) FROM property_type_groups), '[]'::jsonb)
  );
$$;

REVOKE ALL ON FUNCTION public.get_inventory_facets(BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_inventory_facets(BOOLEAN) TO service_role;
