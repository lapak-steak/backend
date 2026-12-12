const { getPool } = require('../../../config/database');
const env = require('../../../config/env');
const { formatDecimal, formatMoney } = require('../../../utils/units');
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

  const [ingredientRes, batchRes, wastedRes, activityRes] = await Promise.all([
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
      `SELECT COALESCE(SUM(qty), 0) AS total_wasted_qty
       FROM stock_mutations
       WHERE type = 'wasted'
         AND created_at >= $1::timestamptz
         AND created_at < $2::timestamptz`,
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

  return {
    total_active_ingredients: ingredientStats.total_active_ingredients ?? 0,
    low_stock_count: ingredientStats.low_stock_count ?? 0,
    warning_batches_count: batchStats.warning_batches_count ?? 0,
    expired_batches_count: batchStats.expired_batches_count ?? 0,
    total_wasted_qty_period: formatDecimal(wastedStats.total_wasted_qty ?? '0', 3),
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
  formatActivitySummary,
  getSummary,
  getAnalytics,
};