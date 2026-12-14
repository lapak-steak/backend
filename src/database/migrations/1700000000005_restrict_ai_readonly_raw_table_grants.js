exports.shorthands = undefined;

const RAW_ANALYTICS_TABLES = [
  'financial_records',
  'stock_mutations',
  'ingredients',
  'stock_batches',
  'cashier_transactions',
  'cashier_transaction_items',
  'menus',
];

exports.up = (pgm) => {
  const dropPoliciesSql = RAW_ANALYTICS_TABLES.map(
    (table) => `DROP POLICY IF EXISTS lapak_ai_readonly_select ON public.${table};`,
  ).join('\n');

  pgm.sql(`
    -- =========================================================================
    -- 1. AUD-11: Cabut seluruh akses SELECT & policy tabel mentah dari lapak_ai_readonly
    --    (3 semantic views tetap security_invoker = true tanpa peringatan Supabase Advisor)
    -- =========================================================================
    ${dropPoliciesSql}

    REVOKE SELECT ON
      ${RAW_ANALYTICS_TABLES.map((t) => `public.${t}`).join(',\n      ')}
    FROM lapak_ai_readonly;

    REVOKE SELECT ON
      public.v_daily_financial_summary,
      public.v_daily_stock_flow,
      public.v_daily_menu_sales
    FROM lapak_ai_readonly;

    -- =========================================================================
    -- 2. Sediakan 3 fungsi agregat harian SECURITY DEFINER terbatas (search_path terkunci)
    --    khusus bila layanan AI Mode 3 membutuhkan bacaan agregat WITA terisolasi
    -- =========================================================================
    CREATE OR REPLACE FUNCTION public.fn_ai_daily_financial_summary(p_days INTEGER DEFAULT 30)
    RETURNS TABLE (
      wita_date DATE,
      type VARCHAR(20),
      category VARCHAR(50),
      payment_method VARCHAR(30),
      source VARCHAR(20),
      tx_count INTEGER,
      total_amount NUMERIC,
      avg_amount NUMERIC
    )
    LANGUAGE sql
    STABLE
    SECURITY DEFINER
    SET search_path = public, pg_temp
    AS $$
      SELECT
        v.wita_date,
        v.type,
        v.category,
        v.payment_method,
        v.source,
        v.tx_count,
        v.total_amount,
        v.avg_amount
      FROM public.v_daily_financial_summary v
      WHERE v.wita_date >= ((NOW() AT TIME ZONE 'Asia/Makassar')::date - (LEAST(GREATEST(COALESCE(p_days, 30), 1), 365) - 1))
      ORDER BY v.wita_date DESC;
    $$;

    CREATE OR REPLACE FUNCTION public.fn_ai_daily_stock_flow(p_days INTEGER DEFAULT 30)
    RETURNS TABLE (
      wita_date DATE,
      ingredient_id UUID,
      ingredient_name VARCHAR(100),
      category VARCHAR(50),
      base_unit VARCHAR(20),
      in_qty NUMERIC,
      used_qty NUMERIC,
      wasted_qty NUMERIC,
      in_value_rp NUMERIC,
      used_value_rp NUMERIC,
      wasted_value_rp NUMERIC,
      has_missing_unit_cost BOOLEAN
    )
    LANGUAGE sql
    STABLE
    SECURITY DEFINER
    SET search_path = public, pg_temp
    AS $$
      SELECT
        v.wita_date,
        v.ingredient_id,
        v.ingredient_name,
        v.category,
        v.base_unit,
        v.in_qty,
        v.used_qty,
        v.wasted_qty,
        v.in_value_rp,
        v.used_value_rp,
        v.wasted_value_rp,
        v.has_missing_unit_cost
      FROM public.v_daily_stock_flow v
      WHERE v.wita_date >= ((NOW() AT TIME ZONE 'Asia/Makassar')::date - (LEAST(GREATEST(COALESCE(p_days, 30), 1), 365) - 1))
      ORDER BY v.wita_date DESC, v.ingredient_name ASC;
    $$;

    CREATE OR REPLACE FUNCTION public.fn_ai_daily_menu_sales(p_days INTEGER DEFAULT 30)
    RETURNS TABLE (
      wita_date DATE,
      menu_id UUID,
      menu_name VARCHAR(100),
      menu_category VARCHAR(50),
      service_type VARCHAR(20),
      tx_count INTEGER,
      total_portions INTEGER,
      total_revenue NUMERIC
    )
    LANGUAGE sql
    STABLE
    SECURITY DEFINER
    SET search_path = public, pg_temp
    AS $$
      SELECT
        v.wita_date,
        v.menu_id,
        v.menu_name,
        v.menu_category,
        v.service_type,
        v.tx_count,
        v.total_portions,
        v.total_revenue
      FROM public.v_daily_menu_sales v
      WHERE v.wita_date >= ((NOW() AT TIME ZONE 'Asia/Makassar')::date - (LEAST(GREATEST(COALESCE(p_days, 30), 1), 365) - 1))
      ORDER BY v.wita_date DESC, v.menu_name ASC;
    $$;

    REVOKE ALL ON FUNCTION public.fn_ai_daily_financial_summary(INTEGER) FROM PUBLIC;
    REVOKE ALL ON FUNCTION public.fn_ai_daily_stock_flow(INTEGER) FROM PUBLIC;
    REVOKE ALL ON FUNCTION public.fn_ai_daily_menu_sales(INTEGER) FROM PUBLIC;

    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        REVOKE ALL ON FUNCTION public.fn_ai_daily_financial_summary(INTEGER) FROM anon;
        REVOKE ALL ON FUNCTION public.fn_ai_daily_stock_flow(INTEGER) FROM anon;
        REVOKE ALL ON FUNCTION public.fn_ai_daily_menu_sales(INTEGER) FROM anon;
      END IF;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        REVOKE ALL ON FUNCTION public.fn_ai_daily_financial_summary(INTEGER) FROM authenticated;
        REVOKE ALL ON FUNCTION public.fn_ai_daily_stock_flow(INTEGER) FROM authenticated;
        REVOKE ALL ON FUNCTION public.fn_ai_daily_menu_sales(INTEGER) FROM authenticated;
      END IF;
    END
    $$;

    GRANT EXECUTE ON FUNCTION public.fn_ai_daily_financial_summary(INTEGER) TO lapak_ai_readonly;
    GRANT EXECUTE ON FUNCTION public.fn_ai_daily_stock_flow(INTEGER) TO lapak_ai_readonly;
    GRANT EXECUTE ON FUNCTION public.fn_ai_daily_menu_sales(INTEGER) TO lapak_ai_readonly;
  `);
};

exports.down = (pgm) => {
  const recreatePoliciesSql = RAW_ANALYTICS_TABLES.map(
    (table) => `
      DROP POLICY IF EXISTS lapak_ai_readonly_select ON public.${table};
      CREATE POLICY lapak_ai_readonly_select ON public.${table} FOR SELECT TO lapak_ai_readonly USING (true);`,
  ).join('\n');

  pgm.sql(`
    DROP FUNCTION IF EXISTS public.fn_ai_daily_menu_sales(INTEGER);
    DROP FUNCTION IF EXISTS public.fn_ai_daily_stock_flow(INTEGER);
    DROP FUNCTION IF EXISTS public.fn_ai_daily_financial_summary(INTEGER);

    GRANT SELECT ON
      public.v_daily_financial_summary,
      public.v_daily_stock_flow,
      public.v_daily_menu_sales
    TO lapak_ai_readonly;

    GRANT SELECT ON
      ${RAW_ANALYTICS_TABLES.map((t) => `public.${t}`).join(',\n      ')}
    TO lapak_ai_readonly;

    ${recreatePoliciesSql}
  `);
};
