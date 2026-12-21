-- 105_historical_monthly_portions.sql
-- Stores pre-App historical monthly portion averages (2024-12 to 2026-07) and exposes a
-- Production-Center-only hybrid RPC (`get_historical_monthly_portions`) that automatically
-- merges pre-App history with live monthly `sales` metrics from 2026-08 onward.

BEGIN;

CREATE TABLE IF NOT EXISTS public.historical_monthly_portions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  year_month text NOT NULL CHECK (year_month ~ '^\d{4}-\d{2}$'),
  store_id uuid NULL REFERENCES public.stores(id) ON DELETE SET NULL,
  store_key text NOT NULL,
  store_label text NOT NULL,
  total_portions numeric NULL,
  operating_days integer NULL,
  daily_avg_portions numeric(10, 1) NOT NULL,
  source text NOT NULL DEFAULT 'HISTORICO',
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT historical_monthly_portions_ym_store_unique UNIQUE (year_month, store_key)
);

ALTER TABLE public.historical_monthly_portions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "CP and Gerente read historical_monthly_portions" ON public.historical_monthly_portions;
CREATE POLICY "CP and Gerente read historical_monthly_portions"
  ON public.historical_monthly_portions
  FOR SELECT
  TO authenticated
  USING (public.get_user_role() IN ('GERENTE', 'RODY'));

DROP POLICY IF EXISTS "Gerente manage historical_monthly_portions" ON public.historical_monthly_portions;
CREATE POLICY "Gerente manage historical_monthly_portions"
  ON public.historical_monthly_portions
  FOR ALL
  TO authenticated
  USING (public.get_user_role() = 'GERENTE')
  WITH CHECK (public.get_user_role() = 'GERENTE');

-- Seed pre-App historical series (2024-12 through 2026-07)
DO $$
DECLARE
  v_san_juan_id uuid;
BEGIN
  SELECT id INTO v_san_juan_id
  FROM public.stores
  WHERE name ILIKE '%San Juan%'
  LIMIT 1;

  INSERT INTO public.historical_monthly_portions
    (year_month, store_id, store_key, store_label, total_portions, operating_days, daily_avg_portions, source)
  VALUES
    -- Local 1: La Dalia (2024-12 .. 2025-10, closed Oct 2025)
    ('2024-12', NULL, 'la_dalia', 'La Dalia', NULL, NULL, 69.9, 'HISTORICO'),
    ('2025-01', NULL, 'la_dalia', 'La Dalia', NULL, NULL, 88.4, 'HISTORICO'),
    ('2025-02', NULL, 'la_dalia', 'La Dalia', NULL, NULL, 79.1, 'HISTORICO'),
    ('2025-03', NULL, 'la_dalia', 'La Dalia', NULL, NULL, 68.8, 'HISTORICO'),
    ('2025-04', NULL, 'la_dalia', 'La Dalia', NULL, NULL, 61.6, 'HISTORICO'),
    ('2025-05', NULL, 'la_dalia', 'La Dalia', NULL, NULL, 63.4, 'HISTORICO'),
    ('2025-06', NULL, 'la_dalia', 'La Dalia', NULL, NULL, 64.1, 'HISTORICO'),
    ('2025-07', NULL, 'la_dalia', 'La Dalia', NULL, NULL, 61.8, 'HISTORICO'),
    ('2025-08', NULL, 'la_dalia', 'La Dalia', NULL, NULL, 59.5, 'HISTORICO'),
    ('2025-09', NULL, 'la_dalia', 'La Dalia', NULL, NULL, 45.2, 'HISTORICO'),
    ('2025-10', NULL, 'la_dalia', 'La Dalia', NULL, NULL, 47.7, 'HISTORICO'),

    -- Local 2: San Juan (2025-03 .. 2025-12 historical chart)
    ('2025-03', v_san_juan_id, 'san_juan', 'San Juan', NULL, NULL, 103.8, 'HISTORICO'),
    ('2025-04', v_san_juan_id, 'san_juan', 'San Juan', NULL, NULL, 83.8, 'HISTORICO'),
    ('2025-05', v_san_juan_id, 'san_juan', 'San Juan', NULL, NULL, 86.0, 'HISTORICO'),
    ('2025-06', v_san_juan_id, 'san_juan', 'San Juan', NULL, NULL, 80.5, 'HISTORICO'),
    ('2025-07', v_san_juan_id, 'san_juan', 'San Juan', NULL, NULL, 74.3, 'HISTORICO'),
    ('2025-08', v_san_juan_id, 'san_juan', 'San Juan', NULL, NULL, 74.4, 'HISTORICO'),
    ('2025-09', v_san_juan_id, 'san_juan', 'San Juan', NULL, NULL, 60.6, 'HISTORICO'),
    ('2025-10', v_san_juan_id, 'san_juan', 'San Juan', NULL, NULL, 58.8, 'HISTORICO'),
    ('2025-11', v_san_juan_id, 'san_juan', 'San Juan', NULL, NULL, 79.5, 'HISTORICO'),
    ('2025-12', v_san_juan_id, 'san_juan', 'San Juan', NULL, NULL, 76.1, 'HISTORICO'),

    -- Local 2: San Juan (2026-01 .. 2026-07 pre-App Excel sheet, real sale date)
    ('2026-01', v_san_juan_id, 'san_juan', 'San Juan', 2333, 31, 75.3, 'EXCEL_PRE_APP'),
    ('2026-02', v_san_juan_id, 'san_juan', 'San Juan', 1601, 28, 57.2, 'EXCEL_PRE_APP'),
    ('2026-03', v_san_juan_id, 'san_juan', 'San Juan', 2092, 31, 67.5, 'EXCEL_PRE_APP'),
    ('2026-04', v_san_juan_id, 'san_juan', 'San Juan', 1872, 30, 62.4, 'EXCEL_PRE_APP'),
    ('2026-05', v_san_juan_id, 'san_juan', 'San Juan', 2007, 31, 64.7, 'EXCEL_PRE_APP'),
    ('2026-06', v_san_juan_id, 'san_juan', 'San Juan', 1875, 30, 62.5, 'EXCEL_PRE_APP'),
    ('2026-07', v_san_juan_id, 'san_juan', 'San Juan', 1817, 31, 58.6, 'EXCEL_PRE_APP')
  ON CONFLICT (year_month, store_key) DO UPDATE SET
    store_id = EXCLUDED.store_id,
    store_label = EXCLUDED.store_label,
    total_portions = EXCLUDED.total_portions,
    operating_days = EXCLUDED.operating_days,
    daily_avg_portions = EXCLUDED.daily_avg_portions,
    source = EXCLUDED.source;
END $$;

CREATE OR REPLACE FUNCTION public.get_historical_monthly_portions(
  p_start_month text DEFAULT NULL,
  p_end_month text DEFAULT NULL
) RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_role public.user_role;
  v_result json;
BEGIN
  -- Allow server/service administration when auth.uid() is null; enforce GERENTE/RODY for client sessions
  IF auth.uid() IS NOT NULL OR current_user NOT IN ('postgres', 'service_role') THEN
    v_role := public.get_user_role();
    IF v_role IS DISTINCT FROM 'GERENTE' AND v_role IS DISTINCT FROM 'RODY' THEN
      RAISE EXCEPTION 'Acceso restringido al Centro de Producción';
    END IF;
  END IF;

  WITH combined AS (
    -- 1. Pre-App historical records (< 2026-08)
    SELECT
      h.year_month,
      h.store_id::text AS store_id,
      h.store_key,
      h.store_label,
      h.total_portions,
      h.operating_days,
      h.daily_avg_portions,
      NULL::numeric AS total_pesos,
      h.source
    FROM public.historical_monthly_portions h
    WHERE h.year_month < '2026-08'

    UNION ALL

    -- 2. Live App records (>= 2026-08), auto-updating month over month and scaling to new stores
    SELECT
      to_char((s.created_at AT TIME ZONE 'America/Bogota')::date, 'YYYY-MM') AS year_month,
      st.id::text AS store_id,
      CASE
        WHEN st.name ILIKE '%San Juan%' THEN 'san_juan'
        WHEN st.name ILIKE '%Margaritas%' THEN 'margaritas'
        ELSE lower(regexp_replace(trim(st.name), '[^a-zA-Z0-9]+', '_', 'g'))
      END AS store_key,
      st.name AS store_label,
      COALESCE(SUM(s.total_portions), 0)::numeric AS total_portions,
      COUNT(DISTINCT (s.created_at AT TIME ZONE 'America/Bogota')::date)::integer AS operating_days,
      ROUND(
        COALESCE(SUM(s.total_portions), 0)::numeric /
        NULLIF(COUNT(DISTINCT (s.created_at AT TIME ZONE 'America/Bogota')::date), 0),
        1
      ) AS daily_avg_portions,
      COALESCE(SUM(s.total_amount), 0)::numeric AS total_pesos,
      'APP'::text AS source
    FROM public.sales s
    JOIN public.stores st ON st.id = s.store_id
    WHERE st.is_production_center = false
      AND (s.created_at AT TIME ZONE 'America/Bogota')::date >= DATE '2026-08-01'
    GROUP BY 1, 2, 3, 4
  ),
  filtered AS (
    SELECT *
    FROM combined c
    WHERE (p_start_month IS NULL OR c.year_month >= p_start_month)
      AND (p_end_month IS NULL OR c.year_month <= p_end_month)
    ORDER BY c.year_month ASC, c.store_key ASC
  )
  SELECT COALESCE(
    json_agg(
      json_build_object(
        'yearMonth', f.year_month,
        'storeId', f.store_id,
        'storeKey', f.store_key,
        'storeLabel', f.store_label,
        'totalPortions', f.total_portions,
        'operatingDays', f.operating_days,
        'dailyAvgPortions', f.daily_avg_portions,
        'totalPesos', f.total_pesos,
        'source', f.source
      )
    ),
    '[]'::json
  )
  INTO v_result
  FROM filtered f;

  RETURN v_result;
END;
$function$;

GRANT EXECUTE ON FUNCTION public.get_historical_monthly_portions(text, text) TO authenticated;

COMMIT;
