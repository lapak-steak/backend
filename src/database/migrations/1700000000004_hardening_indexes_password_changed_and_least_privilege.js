exports.shorthands = undefined;

const OPERATIONAL_TABLES = [
  'users',
  'authentications',
  'idempotency_keys',
  'ingredients',
  'stock_batches',
  'stock_mutations',
  'ai_recommendations_history',
  'menus',
  'menu_recipes',
  'cashier_transactions',
  'cashier_transaction_items',
  'financial_records',
  'receipt_uploads',
];

exports.up = (pgm) => {
  const createPoliciesSql = OPERATIONAL_TABLES.map(
    (table) => `
      DROP POLICY IF EXISTS p_app_backend_all ON ${table};
      CREATE POLICY p_app_backend_all
        ON ${table}
        FOR ALL
        TO app_backend
        USING (true)
        WITH CHECK (true);`,
  ).join('\n');

  pgm.sql(`
    -- =========================================================================
    -- 1. AUD-42: Kolom users.password_changed_at untuk revokasi Access JWT instan
    -- =========================================================================
    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ NULL;

    -- =========================================================================
    -- 2. AUD-28: 4 Performance Indexes untuk query stok usable, analitik, pruning & OCR
    -- =========================================================================
    CREATE INDEX IF NOT EXISTS idx_stock_batches_ing_expired_active
      ON stock_batches (ingredient_id, expired_at)
      WHERE remaining_qty > 0;

    CREATE INDEX IF NOT EXISTS idx_stock_mutations_type_created
      ON stock_mutations (type, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_ai_history_cleanup_finished
      ON ai_recommendations_history (created_at)
      WHERE status IN ('succeeded', 'failed');

    CREATE INDEX IF NOT EXISTS idx_receipt_uploads_status_created
      ON receipt_uploads (status, created_at DESC);

    -- =========================================================================
    -- 3. AUD-38: Role least-privilege NOLOGIN app_backend (DML-only, tanpa DDL)
    --    + kebijakan RLS eksplisit pada 13 tabel operasional & SELECT 3 semantic views
    -- =========================================================================
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_backend') THEN
        CREATE ROLE app_backend NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOSUPERUSER;
      END IF;
    END
    $$;

    GRANT USAGE ON SCHEMA public TO app_backend;
    REVOKE CREATE ON SCHEMA public FROM app_backend;
    REVOKE ALL ON ALL TABLES IN SCHEMA public FROM app_backend;

    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
      ${OPERATIONAL_TABLES.join(',\n      ')}
      TO app_backend;

    GRANT SELECT ON
      v_daily_financial_summary,
      v_daily_stock_flow,
      v_daily_menu_sales
      TO app_backend;

    ${createPoliciesSql}
  `);
};

exports.down = (pgm) => {
  const dropPoliciesSql = OPERATIONAL_TABLES.map(
    (table) => `DROP POLICY IF EXISTS p_app_backend_all ON ${table};`,
  ).join('\n');

  pgm.sql(`
    ${dropPoliciesSql}

    REVOKE ALL ON
      v_daily_financial_summary,
      v_daily_stock_flow,
      v_daily_menu_sales
      FROM app_backend;

    REVOKE ALL ON TABLE
      ${OPERATIONAL_TABLES.join(',\n      ')}
      FROM app_backend;

    REVOKE USAGE ON SCHEMA public FROM app_backend;

    DROP INDEX IF EXISTS idx_receipt_uploads_status_created;
    DROP INDEX IF EXISTS idx_ai_history_cleanup_finished;
    DROP INDEX IF EXISTS idx_stock_mutations_type_created;
    DROP INDEX IF EXISTS idx_stock_batches_ing_expired_active;

    ALTER TABLE users
      DROP COLUMN IF EXISTS password_changed_at;
  `);
};
