const { getPool } = require('../../../config/database');
const env = require('../../../config/env');
const { formatMoney } = require('../../../utils/units');
const { witaEndExclusiveIso, witaStartOfDayIso } = require('../../../utils/expiry');

const FINANCE_ORDER_BY_MAP = Object.freeze({
  'recorded_at:desc': 'fr.recorded_at DESC, fr.id DESC',
  'recorded_at:asc': 'fr.recorded_at ASC, fr.id ASC',
  'amount:desc': 'fr.amount DESC, fr.recorded_at DESC, fr.id DESC',
  'amount:asc': 'fr.amount ASC, fr.recorded_at DESC, fr.id DESC',
});

function requirePool() {
  const pool = getPool();
  if (!pool) {
    throw new Error('DATABASE_URL is not configured');
  }
  return pool;
}

function formatFinanceRow(row, fallbackActorName = null) {
  return {
    id: row.id,
    type: row.type,
    category: row.category,
    amount: formatMoney(row.amount),
    description: row.description,
    payment_method: row.payment_method,
    counterparty: row.counterparty,
    source: row.source,
    reference_type: row.reference_type,
    reference_id: row.reference_id,
    recorded_at: row.recorded_at,
    created_by: row.created_by,
    created_by_name: row.created_by_name ?? fallbackActorName ?? null,
    created_at: row.created_at,
  };
}

async function findAll({
  page = 1,
  limit = 20,
  startDate,
  endDate,
  type,
  category,
  source,
  sort = 'recorded_at:desc',
} = {}) {
  const pool = requirePool();
  const conditions = [];
  const params = [];

  if (startDate) {
    params.push(witaStartOfDayIso(startDate));
    conditions.push(`fr.recorded_at >= $${params.length}::timestamptz`);
  }

  if (endDate) {
    params.push(witaEndExclusiveIso(endDate));
    conditions.push(`fr.recorded_at < $${params.length}::timestamptz`);
  }

  if (type) {
    params.push(type);
    conditions.push(`fr.type = $${params.length}`);
  }

  if (category) {
    params.push(category);
    conditions.push(`LOWER(fr.category) = LOWER($${params.length})`);
  }

  if (source) {
    params.push(source);
    conditions.push(`fr.source = $${params.length}`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const orderBy = FINANCE_ORDER_BY_MAP[sort] || FINANCE_ORDER_BY_MAP['recorded_at:desc'];

  const countResult = await pool.query(
    `SELECT COUNT(*)::int AS total
     FROM financial_records fr
     ${whereClause}`,
    params,
  );
  const total = countResult.rows[0]?.total ?? 0;

  const offset = (page - 1) * limit;
  const listParams = [...params, limit, offset];
  const limitParam = `$${params.length + 1}`;
  const offsetParam = `$${params.length + 2}`;

  const { rows } = await pool.query(
    `SELECT
       fr.id, fr.type, fr.category, fr.amount, fr.description, fr.payment_method, fr.counterparty,
       fr.source, fr.reference_type, fr.reference_id, fr.recorded_at, fr.created_by,
       u.full_name AS created_by_name,
       fr.created_at
     FROM financial_records fr
     LEFT JOIN users u ON u.id = fr.created_by
     ${whereClause}
     ORDER BY ${orderBy}
     LIMIT ${limitParam} OFFSET ${offsetParam}`,
    listParams,
  );

  return {
    records: rows.map((row) => formatFinanceRow(row)),
    total,
  };
}

async function findById(id) {
  const pool = requirePool();
  const { rows } = await pool.query(
    `SELECT
       fr.id, fr.type, fr.category, fr.amount, fr.description, fr.payment_method, fr.counterparty,
       fr.source, fr.reference_type, fr.reference_id, fr.recorded_at, fr.created_by,
       u.full_name AS created_by_name,
       fr.created_at
     FROM financial_records fr
     LEFT JOIN users u ON u.id = fr.created_by
     WHERE fr.id = $1
     LIMIT 1`,
    [id],
  );

  return rows[0] ? formatFinanceRow(rows[0]) : null;
}

async function createRecord({
  type,
  category,
  amount,
  description,
  paymentMethod = null,
  counterparty = null,
  recordedAt,
  userId,
  actorName = null,
}) {
  const pool = requirePool();
  const client = await pool.connect();
  const effectiveRecordedAt = recordedAt ? new Date(recordedAt) : new Date();

  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `INSERT INTO financial_records (
         type, category, amount, description, payment_method, counterparty,
         source, recorded_at, created_by
       )
       VALUES ($1, $2, $3, $4, $5, $6, 'manual', $7, $8)
       RETURNING
         id, type, category, amount, description, payment_method, counterparty,
         source, reference_type, reference_id, recorded_at, created_by, created_at`,
      [
        type,
        category,
        formatMoney(amount),
        description,
        paymentMethod,
        counterparty,
        effectiveRecordedAt.toISOString(),
        userId,
      ],
    );

    await client.query(
      `UPDATE ai_recommendations_history
       SET is_valid = false,
           invalidated_at = NOW()
       WHERE is_valid = true
         AND request_type IN ('xai_finance', 'xai_timeseries')`,
    );

    await client.query('COMMIT');
    return formatFinanceRow(rows[0], actorName);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function getSummary({ startDate, endDate } = {}) {
  const pool = requirePool();
  const conditions = [];
  const params = [];

  if (startDate) {
    params.push(witaStartOfDayIso(startDate));
    conditions.push(`recorded_at >= $${params.length}::timestamptz`);
  }

  if (endDate) {
    params.push(witaEndExclusiveIso(endDate));
    conditions.push(`recorded_at < $${params.length}::timestamptz`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const { rows } = await pool.query(
    `SELECT
       COALESCE(SUM(amount) FILTER (WHERE type = 'income'), 0) AS total_income,
       COALESCE(SUM(amount) FILTER (WHERE type = 'expense'), 0) AS total_expense,
       COALESCE(SUM(amount) FILTER (WHERE type = 'income'), 0)
         - COALESCE(SUM(amount) FILTER (WHERE type = 'expense'), 0) AS net_balance
     FROM financial_records
     ${whereClause}`,
    params,
  );

  const row = rows[0] || {};
  return {
    timezone: env.businessTimezone,
    total_income: formatMoney(row.total_income ?? '0'),
    total_expense: formatMoney(row.total_expense ?? '0'),
    net_balance: formatMoney(row.net_balance ?? '0'),
  };
}

module.exports = {
  findAll,
  findById,
  createRecord,
  getSummary,
  formatFinanceRow,
};