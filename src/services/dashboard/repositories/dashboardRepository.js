const { getPool } = require('../../../config/database');
const env = require('../../../config/env');
const { formatDecimal, formatMoney, toMilliUnits } = require('../../../utils/units');
const {
  addCalendarDays,
  getWitaDateString,
  witaEndExclusiveIso,
  witaStartOfDayIso,
} = require('../../../utils/expiry');

const WARNING_CONDITION_SQL = `
  (
    ((expired_at - received_at) > INTERVAL '2 days' AND (expired_at - NOW()) <= INTERVAL '2 days')
    OR (
      GREATEST(0, EXTRACT(EPOCH FROM (NOW() - received_at)))
      / GREATEST(1, EXTRACT(EPOCH FROM (expired_at - received_at)))
    ) >= 0.7
  )
`;

function requirePool() {
  const pool = getPool();
  if (!pool) {
    throw new Error('DATABASE_URL is not configured');
  }
  return pool;
}

function resolveDefaultPeriod({ startDate, endDate }) {
  const todayWita = getWitaDateString();
  const effectiveEnd = endDate || todayWita;
  const effectiveStart = startDate || addCalendarDays(effectiveEnd, -6);
  return {
    startDate: effectiveStart,
    endDate: effectiveEnd,
  };
}

function formatRupiahDisplay(value) {
  const formatted = formatMoney(value) || '0.00';
  const [intPart, decPart] = formatted.split('.');
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return decPart && decPart !== '00' ? `Rp${grouped},${decPart}` : `Rp${grouped}`;
}

function computeWasteRatePct(wastedQty, usedQty) {
  const wastedMilli = toMilliUnits(wastedQty ?? '0');
  const usedMilli = toMilliUnits(usedQty ?? '0');
  const totalMilli = wastedMilli + usedMilli;
  if (totalMilli <= 0 || wastedMilli <= 0) {
    return 0;
  }
  return Math.round((wastedMilli * 1000) / totalMilli) / 10;
}

function toBigIntCents(value) {
  const formatted = formatMoney(value ?? '0') || '0.00';
  const cents = BigInt(formatted.replace('.', ''));
  return cents > 0n ? cents : 0n;
}

function computeValueBasedWasteRate({ wastedValue, usedValue, wastedQty, usedQty }) {
  const wastedCents = toBigIntCents(wastedValue);
  const usedCents = toBigIntCents(usedValue);
  const totalCents = wastedCents + usedCents;

  if (totalCents > 0n) {
    const tenths = (wastedCents * 1000n + totalCents / 2n) / totalCents;
    return {
      wasteRatePct: Number(tenths) / 10,
      basis: 'value_rp',
    };
  }

  return {
    wasteRatePct: computeWasteRatePct(wastedQty, usedQty),
    basis: 'qty_fallback',
  };
}

function formatTopMenuRow(row) {
  return {
    menu_id: row.menu_id,
    menu_name: row.menu_name,
    category: row.category ?? null,
    total_portions: Number(row.total_portions ?? 0),
    total_revenue: formatMoney(row.total_revenue ?? '0'),
  };
}

function formatActivitySummary(row) {
  if (row.activity_type === 'stock_mutation') {
    const qty = formatDecimal(row.amount_value, 3);
    const labelMap = {
      in: 'Stok masuk',
      used: 'Pemakaian',
      wasted: 'Bahan rusak',
    };
    const prefix = labelMap[row.sub_type] || 'Mutasi stok';
    return `${prefix} ${qty} ${row.unit_label} ${row.item_label}`;
  }

  if (row.activity_type === 'cashier_transaction') {
    return `Pesanan kasir ${formatRupiahDisplay(row.amount_value)}`;
  }

  const financePrefix = row.sub_type === 'income' ? 'Pemasukan' : 'Pengeluaran';
  return `${financePrefix} ${formatRupiahDisplay(row.amount_value)} — ${row.item_label}`;
}

async function getSummary({ startDate, endDate } = {}) {
  const pool = requirePool();
  const period = resolveDefaultPeriod({ startDate, endDate });
  const rangeStart = witaStartOfDayIso(period.startDate);
  const rangeEndExcl = witaEndExclusiveIso(period.endDate);

  const [ingredientRes, batchRes, wastedRes, salesRes, topMenusRes, activityRes] =
    await Promise.all([
      pool.query(
        `SELECT
           COUNT(*)::int AS total_active_ingredients,
           COUNT(*) FILTER (
             WHERE COALESCE(sb.current_stock, 0) < i.min_stock_threshold
           )::int AS low_stock_count
         FROM ingredients i
         LEFT JOIN (
           SELECT ingredient_id, COALESCE(SUM(remaining_qty), 0) AS current_stock
           FROM stock_batches
           WHERE remaining_qty > 0
             AND expired_at > NOW()
           GROUP BY ingredient_id
         ) sb ON sb.ingredient_id = i.id
         WHERE i.is_active = true`,
      ),
      pool.query(
        `SELECT
           COUNT(*) FILTER (WHERE expired_at <= NOW())::int AS expired_batches_count,
           COUNT(*) FILTER (WHERE expired_at > NOW() AND ${WARNING_CONDITION_SQL})::int AS warning_batches_count
         FROM stock_batches
         WHERE remaining_qty > 0`,
      ),
      pool.query(
        `SELECT
           COALESCE(SUM(m.qty) FILTER (WHERE m.type = 'wasted'), 0) AS total_wasted_qty,
           COALESCE(SUM(m.qty) FILTER (WHERE m.type = 'used'), 0) AS total_used_qty,
           COALESCE(
             SUM(m.qty * COALESCE(sb.unit_cost, i.default_unit_cost, 0))
               FILTER (WHERE m.type = 'wasted'),
             0
           ) AS total_wasted_value,
           COALESCE(
             SUM(m.qty * COALESCE(sb.unit_cost, i.default_unit_cost, 0))
               FILTER (WHERE m.type = 'used'),
             0
           ) AS total_used_value
         FROM stock_mutations m
         INNER JOIN ingredients i ON i.id = m.ingredient_id
         LEFT JOIN stock_batches sb ON sb.id = m.batch_id
         WHERE m.type IN ('wasted', 'used')
           AND m.created_at >= $1::timestamptz
           AND m.created_at < $2::timestamptz`,
        [rangeStart, rangeEndExcl],
      ),
      pool.query(
        `SELECT
           COALESCE(SUM(ci.portions), 0)::int AS total_portions_sold,
           COUNT(DISTINCT ct.id)::int AS total_transactions_period
         FROM cashier_transactions ct
         LEFT JOIN cashier_transaction_items ci ON ci.transaction_id = ct.id
         WHERE ct.created_at >= $1::timestamptz
           AND ct.created_at < $2::timestamptz`,
        [rangeStart, rangeEndExcl],
      ),
      pool.query(
        `SELECT
           ci.menu_id,
           m.name AS menu_name,
           m.category,
           SUM(ci.portions)::int AS total_portions,
           COALESCE(SUM(ci.subtotal), 0) AS total_revenue
         FROM cashier_transaction_items ci
         INNER JOIN cashier_transactions ct ON ct.id = ci.transaction_id
         INNER JOIN menus m ON m.id = ci.menu_id
         WHERE ct.created_at >= $1::timestamptz
           AND ct.created_at < $2::timestamptz
         GROUP BY ci.menu_id, m.name, m.category
         ORDER BY total_portions DESC, total_revenue DESC, LOWER(m.name) ASC
         LIMIT 5`,
        [rangeStart, rangeEndExcl],
      ),
      pool.query(
        `SELECT activity_type, sub_type, item_label, amount_value, unit_label, actor_name, created_at
         FROM (
           (
             SELECT
               'stock_mutation'::text AS activity_type,
               m.type::text AS sub_type,
               i.name::text AS item_label,
               m.qty::numeric AS amount_value,
               i.base_unit::text AS unit_label,
               u.full_name::text AS actor_name,
               m.created_at
             FROM stock_mutations m
             INNER JOIN ingredients i ON i.id = m.ingredient_id
             INNER JOIN users u ON u.id = m.created_by
             ORDER BY m.created_at DESC
             LIMIT 10
           )
           UNION ALL
           (
             SELECT
               'cashier_transaction'::text AS activity_type,
               ct.service_type::text AS sub_type,
               COALESCE(ct.table_label, ct.customer_name, '')::text AS item_label,
               ct.total_amount::numeric AS amount_value,
               'IDR'::text AS unit_label,
               u.full_name::text AS actor_name,
               ct.created_at
             FROM cashier_transactions ct
             INNER JOIN users u ON u.id = ct.created_by
             ORDER BY ct.created_at DESC
             LIMIT 10
           )
           UNION ALL
           (
             SELECT
               'financial_record'::text AS activity_type,
               fr.type::text AS sub_type,
               fr.description::text AS item_label,
               fr.amount::numeric AS amount_value,
               'IDR'::text AS unit_label,
               u.full_name::text AS actor_name,
               fr.created_at
             FROM financial_records fr
             INNER JOIN users u ON u.id = fr.created_by
             ORDER BY fr.created_at DESC
             LIMIT 10
           )
         ) recent
         ORDER BY created_at DESC
         LIMIT 10`,
      ),
    ]);

  const ingredientStats = ingredientRes.rows[0] || {};
  const batchStats = batchRes.rows[0] || {};
  const wastedStats = wastedRes.rows[0] || {};
  const salesStats = salesRes.rows[0] || {};

  const wasteRate = computeValueBasedWasteRate({
    wastedValue: wastedStats.total_wasted_value ?? '0',
    usedValue: wastedStats.total_used_value ?? '0',
    wastedQty: wastedStats.total_wasted_qty ?? '0',
    usedQty: wastedStats.total_used_qty ?? '0',
  });

  return {
    total_active_ingredients: ingredientStats.total_active_ingredients ?? 0,
    low_stock_count: ingredientStats.low_stock_count ?? 0,
    warning_batches_count: batchStats.warning_batches_count ?? 0,
    expired_batches_count: batchStats.expired_batches_count ?? 0,
    total_wasted_qty_period: formatDecimal(wastedStats.total_wasted_qty ?? '0', 3),
    total_wasted_value_period: formatMoney(wastedStats.total_wasted_value ?? '0'),
    total_used_value_period: formatMoney(wastedStats.total_used_value ?? '0'),
    waste_rate_pct: wasteRate.wasteRatePct,
    waste_rate_basis: wasteRate.basis,
    total_portions_sold_period: Number(salesStats.total_portions_sold ?? 0),
    total_transactions_period: Number(salesStats.total_transactions_period ?? 0),
    top_menus: topMenusRes.rows.map(formatTopMenuRow),
    recent_activities: activityRes.rows.map((row) => ({
      activity_type: row.activity_type,
      summary: formatActivitySummary(row),
      actor_name: row.actor_name,
      created_at: row.created_at,
    })),
  };
}

async function getAnalytics({ startDate, endDate, ingredientId } = {}) {
  const pool = requirePool();
  const period = resolveDefaultPeriod({ startDate, endDate });
  const rangeStart = witaStartOfDayIso(period.startDate);
  const rangeEndExcl = witaEndExclusiveIso(period.endDate);

  const conditions = ['m.created_at >= $1::timestamptz', 'm.created_at < $2::timestamptz'];
  const params = [rangeStart, rangeEndExcl];

  if (ingredientId) {
    params.push(ingredientId);
    conditions.push(`m.ingredient_id = $${params.length}`);
  }

  const { rows } = await pool.query(
    `SELECT
       TO_CHAR((m.created_at AT TIME ZONE 'Asia/Makassar')::date, 'YYYY-MM-DD') AS date_wita,
       m.ingredient_id,
       i.name AS ingredient_name,
       COALESCE(SUM(m.qty) FILTER (WHERE m.type = 'in'), 0) AS total_in,
       COALESCE(SUM(m.qty) FILTER (WHERE m.type = 'used'), 0) AS total_used,
       COALESCE(SUM(m.qty) FILTER (WHERE m.type = 'wasted'), 0) AS total_wasted
     FROM stock_mutations m
     INNER JOIN ingredients i ON i.id = m.ingredient_id
     WHERE ${conditions.join(' AND ')}
     GROUP BY (m.created_at AT TIME ZONE 'Asia/Makassar')::date, m.ingredient_id, i.name
     ORDER BY date_wita ASC, LOWER(i.name) ASC`,
    params,
  );

  return {
    timezone: env.businessTimezone,
    daily_trends: rows.map((row) => ({
      date_wita: row.date_wita,
      ingredient_id: row.ingredient_id,
      ingredient_name: row.ingredient_name,
      total_in: formatDecimal(row.total_in, 3),
      total_used: formatDecimal(row.total_used, 3),
      total_wasted: formatDecimal(row.total_wasted, 3),
    })),
  };
}

module.exports = {
  formatRupiahDisplay,
  computeWasteRatePct,
  computeValueBasedWasteRate,
  formatTopMenuRow,
  formatActivitySummary,
  getSummary,
  getAnalytics,
};