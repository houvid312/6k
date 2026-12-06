-- 104_fix_pnl_timezone.sql
-- Fixes inverted double AT TIME ZONE conversion on timestamptz columns in get_accounting_pnl.
-- Previous code used `date(col AT TIME ZONE 'UTC' AT TIME ZONE 'America/Bogota')`, which
-- shifted UTC timestamps +5h forward (UTC+5 instead of UTC-5), pushing sales after 2:00 PM
-- Colombia time into the next calendar day.

CREATE OR REPLACE FUNCTION public.get_accounting_pnl(
  p_store_id uuid,
  p_start_date date,
  p_end_date date
) RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_is_prod boolean;
  v_net_sales numeric := 0;
  v_internal_transfer_income numeric := 0;

  v_cogs_sales numeric := 0;
  v_cogs_transfers_out numeric := 0;
  v_cogs_total numeric := 0;

  v_gross_profit numeric := 0;
  v_fixed_expenses numeric := 0;
  v_variable_expenses numeric := 0;
  v_payroll_advances numeric := 0;
  v_operational_profit numeric := 0;

  v_cash_sales numeric := 0;
  v_bank_sales numeric := 0;
BEGIN
  SELECT is_production_center INTO v_is_prod FROM stores WHERE id = p_store_id;

  IF v_is_prod THEN
    SELECT COALESCE(SUM(total_price_cop), 0)
    INTO v_internal_transfer_income
    FROM transfers
    WHERE from_store_id = p_store_id
      AND status = 'RECEIVED'
      AND (received_at AT TIME ZONE 'America/Bogota')::date >= p_start_date
      AND (received_at AT TIME ZONE 'America/Bogota')::date <= p_end_date;

    v_net_sales := v_internal_transfer_income;

    SELECT COALESCE(SUM(total_cost_cop), 0)
    INTO v_cogs_transfers_out
    FROM transfers
    WHERE from_store_id = p_store_id
      AND status = 'RECEIVED'
      AND (received_at AT TIME ZONE 'America/Bogota')::date >= p_start_date
      AND (received_at AT TIME ZONE 'America/Bogota')::date <= p_end_date;

    v_cogs_total := v_cogs_transfers_out;
    v_cash_sales := 0;
    v_bank_sales := v_internal_transfer_income;
  ELSE
    SELECT
      COALESCE(SUM(total_cost_cop), 0),
      COALESCE(SUM(CASE WHEN payment_method = 'EFECTIVO' THEN total_amount ELSE 0 END), 0),
      COALESCE(SUM(CASE WHEN payment_method != 'EFECTIVO' THEN total_amount ELSE 0 END), 0)
    INTO v_cogs_sales, v_cash_sales, v_bank_sales
    FROM sales
    WHERE store_id = p_store_id
      AND (created_at AT TIME ZONE 'America/Bogota')::date >= p_start_date
      AND (created_at AT TIME ZONE 'America/Bogota')::date <= p_end_date;

    v_net_sales := v_cash_sales + v_bank_sales;
    v_cogs_total := v_cogs_sales;
  END IF;

  v_gross_profit := v_net_sales - v_cogs_total;

  SELECT COALESCE(SUM(amount), 0) INTO v_fixed_expenses FROM expenses
  WHERE store_id = p_store_id AND is_fixed = true AND date >= p_start_date AND date <= p_end_date;

  SELECT COALESCE(SUM(amount), 0) INTO v_variable_expenses FROM expenses
  WHERE store_id = p_store_id AND is_fixed = false AND date >= p_start_date AND date <= p_end_date;

  v_operational_profit := v_gross_profit - (v_fixed_expenses + v_variable_expenses);

  RETURN json_build_object(
    'netSales', v_net_sales,
    'cogsTotal', v_cogs_total,
    'grossProfit', v_gross_profit,
    'fixedExpenses', v_fixed_expenses,
    'variableExpenses', v_variable_expenses,
    'payrollAdvances', v_payroll_advances,
    'operationalProfit', v_operational_profit,
    'cashSales', v_cash_sales,
    'bankSales', v_bank_sales
  );
END;
$function$;
