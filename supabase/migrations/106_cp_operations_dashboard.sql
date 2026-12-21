-- 106_cp_operations_dashboard.sql
-- Single fast RPC (<100ms) for Production Center "Operación y Consolidado Red" tab.
-- Eliminates ~294 client HTTP queries (N+1 production_record_items + chunked sales/transfers)
-- and removes PostgREST's 1,000-row silent truncation on network sales.

CREATE OR REPLACE FUNCTION public.get_cp_operations_dashboard(
  p_cp_store_id uuid,
  p_start_date date,
  p_end_date date
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_role text;
  v_from_utc timestamptz;
  v_to_utc timestamptz;
  v_calendar_days integer;
  v_operating_days integer := 0;
  v_total_portions numeric := 0;
  v_total_pesos numeric := 0;
  v_daily_avg_portions numeric := 0;
  v_flavors jsonb := '[]'::jsonb;

  v_shipments_count integer := 0;
  v_shipments_value numeric := 0;
  v_shipments_avg_ticket numeric := 0;
  v_shipments_by_store jsonb := '[]'::jsonb;
  v_top_supplies jsonb := '[]'::jsonb;

  v_prod_orders integer := 0;
  v_prod_batches numeric := 0;
  v_prod_recipes jsonb := '[]'::jsonb;
BEGIN
  -- Security guard: only Production Center / Management roles
  IF auth.uid() IS NOT NULL THEN
    v_role := COALESCE(public.get_user_role()::text, '');
    IF v_role NOT IN ('GERENTE', 'RODY') THEN
      RAISE EXCEPTION 'Acceso restringido al Centro de Producción';
    END IF;
  END IF;

  v_from_utc := (p_start_date::timestamp AT TIME ZONE 'America/Bogota');
  v_to_utc   := ((p_end_date + 1)::timestamp AT TIME ZONE 'America/Bogota');
  v_calendar_days := GREATEST(1, (p_end_date - p_start_date) + 1);

  -- =========================================================================
  -- 1. NETWORK CONSOLIDATED SALES & PIZZA FLAVOR MIX (ALL NON-CP STORES)
  -- =========================================================================
  SELECT
    COALESCE(SUM(s.total_portions), 0),
    COALESCE(SUM(s.total_amount), 0),
    COUNT(DISTINCT (s.created_at AT TIME ZONE 'America/Bogota')::date)
  INTO v_total_portions, v_total_pesos, v_operating_days
  FROM public.sales s
  JOIN public.stores st ON st.id = s.store_id
  WHERE COALESCE(st.is_production_center, false) = false
    AND s.created_at >= v_from_utc
    AND s.created_at < v_to_utc;

  IF v_operating_days > 0 THEN
    v_daily_avg_portions := ROUND(v_total_portions / v_operating_days, 1);
  ELSE
    v_daily_avg_portions := 0;
  END IF;

  WITH flavor_agg AS (
    SELECT
      UPPER(p.name) AS flavor_name,
      SUM(COALESCE(NULLIF(si.portions, 0), si.quantity, 1))::numeric AS portions_sum,
      SUM(COALESCE(si.subtotal, 0))::numeric AS pesos_sum
    FROM public.sales s
    JOIN public.stores st ON st.id = s.store_id
    JOIN public.sale_items si ON si.sale_id = s.id
    JOIN public.products p ON p.id = si.product_id
    WHERE COALESCE(st.is_production_center, false) = false
      AND s.created_at >= v_from_utc
      AND s.created_at < v_to_utc
      AND p.category::text = 'PIZZA'
    GROUP BY UPPER(p.name)
  ),
  flavor_tot AS (
    SELECT COALESCE(SUM(portions_sum), 0) AS all_pizza_portions FROM flavor_agg
  )
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'flavorName', fa.flavor_name,
        'totalPortions', fa.portions_sum,
        'dailyAvgPortions', CASE WHEN v_operating_days > 0 THEN ROUND(fa.portions_sum / v_operating_days, 1) ELSE 0 END,
        'totalPesos', ROUND(fa.pesos_sum),
        'percentage', CASE WHEN ft.all_pizza_portions > 0 THEN ROUND((fa.portions_sum / ft.all_pizza_portions) * 100, 1) ELSE 0 END
      )
      ORDER BY fa.portions_sum DESC
    ),
    '[]'::jsonb
  )
  INTO v_flavors
  FROM flavor_agg fa
  CROSS JOIN flavor_tot ft;

  -- =========================================================================
  -- 2. PLANT SHIPMENTS TO STORES (RECEIVED TRANSFERS) + TOP SUPPLIES
  -- =========================================================================
  WITH transfer_vals AS (
    SELECT
      t.id,
      t.to_store_id,
      COALESCE(
        NULLIF(t.total_price_cop, 0)::numeric,
        NULLIF(t.total_cost_cop, 0)::numeric,
        (
          SELECT COALESCE(SUM(
            COALESCE(
              NULLIF(ti.total_price_cop_snapshot, 0)::numeric,
              ti.bags_to_send * COALESCE(NULLIF(ti.unit_price_cop_snapshot, 0)::numeric, s.commercial_price_cop::numeric, s.production_cost_cop, 0)
            )
          ), 0)
          FROM public.transfer_items ti
          LEFT JOIN public.supplies s ON s.id = ti.supply_id
          WHERE ti.transfer_id = t.id
        ),
        0
      ) AS val_cop
    FROM public.transfers t
    WHERE t.from_store_id = p_cp_store_id
      AND t.status::text = 'RECEIVED'
      AND t.received_at >= v_from_utc
      AND t.received_at < v_to_utc
  ),
  store_agg AS (
    SELECT
      COALESCE(st.name, 'Sede') AS store_name,
      COUNT(tv.id)::integer AS transfer_count,
      COALESCE(SUM(tv.val_cop), 0) AS total_val
    FROM transfer_vals tv
    LEFT JOIN public.stores st ON st.id = tv.to_store_id
    GROUP BY COALESCE(st.name, 'Sede')
  ),
  grand AS (
    SELECT
      COALESCE(SUM(transfer_count), 0)::integer AS cnt,
      COALESCE(SUM(total_val), 0) AS val
    FROM store_agg
  )
  SELECT
    g.cnt,
    ROUND(g.val),
    CASE WHEN g.cnt > 0 THEN ROUND(g.val / g.cnt) ELSE 0 END,
    COALESCE(
      (
        SELECT jsonb_agg(
          jsonb_build_object(
            'storeName', sa.store_name,
            'transferCount', sa.transfer_count,
            'totalValueCop', ROUND(sa.total_val),
            'percentage', CASE WHEN g.val > 0 THEN ROUND((sa.total_val / g.val) * 100, 1) ELSE 0 END
          )
          ORDER BY sa.total_val DESC
        )
        FROM store_agg sa
      ),
      '[]'::jsonb
    )
  INTO v_shipments_count, v_shipments_value, v_shipments_avg_ticket, v_shipments_by_store
  FROM grand g;

  WITH top_sup AS (
    SELECT
      s.name AS supply_name,
      UPPER(COALESCE(s.unit, 'UNIDADES')) AS unit,
      SUM(ti.bags_to_send)::numeric AS total_bags,
      SUM(ti.bags_to_send * COALESCE(ti.grams_per_bag_snapshot, s.grams_per_bag, 1))::numeric AS total_raw_qty,
      SUM(
        COALESCE(
          NULLIF(ti.total_price_cop_snapshot, 0)::numeric,
          ti.bags_to_send * COALESCE(NULLIF(ti.unit_price_cop_snapshot, 0)::numeric, s.commercial_price_cop::numeric, s.production_cost_cop, 0)
        )
      )::numeric AS total_val
    FROM public.transfers t
    JOIN public.transfer_items ti ON ti.transfer_id = t.id
    JOIN public.supplies s ON s.id = ti.supply_id
    WHERE t.from_store_id = p_cp_store_id
      AND t.status::text = 'RECEIVED'
      AND t.received_at >= v_from_utc
      AND t.received_at < v_to_utc
    GROUP BY s.id, s.name, s.unit
    ORDER BY total_val DESC, total_bags DESC
    LIMIT 12
  )
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'supplyName', ts.supply_name,
        'unit', ts.unit,
        'totalBags', ts.total_bags,
        'totalKg', CASE WHEN ts.unit LIKE 'GRAM%' THEN ROUND(ts.total_raw_qty / 1000.0, 1) ELSE NULL END,
        'totalValueCop', ROUND(ts.total_val)
      )
      ORDER BY ts.total_val DESC, ts.total_bags DESC
    ),
    '[]'::jsonb
  )
  INTO v_top_supplies
  FROM top_sup ts;

  -- =========================================================================
  -- 3. PLANT PRODUCTION BY REAL RECIPE (production_recipes)
  -- =========================================================================
  WITH rec_agg AS (
    SELECT
      COALESCE(pr.name, 'Receta') AS recipe_name,
      UPPER(COALESCE(s.unit, 'GRAMOS')) AS unit,
      COUNT(rec.id)::integer AS orders_count,
      ROUND(COALESCE(SUM(rec.batches), 0), 1) AS total_batches,
      ROUND(COALESCE(SUM(rec.total_grams_produced), 0) / 1000.0, 1) AS total_kg
    FROM public.production_records rec
    LEFT JOIN public.production_recipes pr ON pr.id = rec.production_recipe_id
    LEFT JOIN public.supplies s ON s.id = pr.supply_id
    WHERE rec.store_id = p_cp_store_id
      AND rec.created_at >= v_from_utc
      AND rec.created_at < v_to_utc
    GROUP BY COALESCE(pr.name, 'Receta'), UPPER(COALESCE(s.unit, 'GRAMOS'))
  )
  SELECT
    COALESCE(SUM(orders_count), 0)::integer,
    ROUND(COALESCE(SUM(total_batches), 0), 1),
    COALESCE(
      (
        SELECT jsonb_agg(
          jsonb_build_object(
            'recipeName', ra.recipe_name,
            'unit', ra.unit,
            'ordersCount', ra.orders_count,
            'totalBatches', ra.total_batches,
            'totalKg', ra.total_kg
          )
          ORDER BY ra.total_kg DESC, ra.total_batches DESC
        )
        FROM rec_agg ra
      ),
      '[]'::jsonb
    )
  INTO v_prod_orders, v_prod_batches, v_prod_recipes
  FROM rec_agg;

  RETURN jsonb_build_object(
    'calendarDays', v_calendar_days,
    'operatingDays', v_operating_days,
    'networkSales', jsonb_build_object(
      'totalPortions', v_total_portions,
      'dailyAvgPortions', v_daily_avg_portions,
      'totalPesos', ROUND(v_total_pesos),
      'flavors', v_flavors
    ),
    'shipments', jsonb_build_object(
      'totalCount', v_shipments_count,
      'totalValueCop', v_shipments_value,
      'avgTicketCop', v_shipments_avg_ticket,
      'byStore', v_shipments_by_store,
      'topSupplies', v_top_supplies
    ),
    'production', jsonb_build_object(
      'totalOrders', v_prod_orders,
      'totalBatches', v_prod_batches,
      'recipes', v_prod_recipes
    )
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_cp_operations_dashboard(uuid, date, date) TO authenticated;
