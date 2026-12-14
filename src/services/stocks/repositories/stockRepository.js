const { getPool } = require('../../../config/database');
const { ConflictError, InvariantError, NotFoundError } = require('../../../exceptions');
const {
  formatDecimal,
  formatMoney,
  fromMilliUnits,
  normalizeQuantity,
  toMilliUnits,
} = require('../../../utils/units');
const {
  computeExpiredAt,
  getBatchExpiryInfo,
  witaEndExclusiveIso,
  witaStartOfDayIso,
} = require('../../../utils/expiry');

const MAX_FINANCE_AMOUNT_CENTS = 999999999999n; // NUMERIC(12,2) max: 9,999,999,999.99

const BATCH_ORDER_BY_MAP = Object.freeze({
  'received_at:asc': 'b.received_at ASC, b.id ASC',
  'received_at:desc': 'b.received_at DESC, b.id DESC',
  'expired_at:asc': 'b.expired_at ASC, b.id ASC',
  'expired_at:desc': 'b.expired_at DESC, b.id DESC',
});

const MUTATION_ORDER_BY_MAP = Object.freeze({
  'created_at:desc': 'm.created_at DESC, m.id DESC',
  'created_at:asc': 'm.created_at ASC, m.id ASC',
  'qty:desc': 'm.qty DESC, m.created_at DESC',
  'qty:asc': 'm.qty ASC, m.created_at DESC',
});

const WARNING_CONDITION_SQL = `
  (
    ((b.expired_at - b.received_at) > INTERVAL '2 days' AND (b.expired_at - NOW()) <= INTERVAL '2 days')
    OR (
      GREATEST(0, EXTRACT(EPOCH FROM (NOW() - b.received_at)))
      / GREATEST(1, EXTRACT(EPOCH FROM (b.expired_at - b.received_at)))
    ) >= 0.7
  )
`;

const EXPIRY_FILTER_SQL = Object.freeze({
  EXPIRED: 'b.expired_at <= NOW()',
  WARNING: `(b.expired_at > NOW() AND ${WARNING_CONDITION_SQL})`,
  SAFE: `(b.expired_at > NOW() AND NOT ${WARNING_CONDITION_SQL})`,
});

function requirePool() {
  const pool = getPool();
  if (!pool) {
    throw new Error('DATABASE_URL is not configured');
  }
  return pool;
}

function formatCentsBigInt(cents) {
  const str = cents.toString().padStart(3, '0');
  const intPart = str.slice(0, -2);
  const fracPart = str.slice(-2);
  return `${intPart}.${fracPart}`;
}

function calculateStockInExpenseAmount(milliUnits, unitCost) {
  if (unitCost === null || unitCost === undefined || unitCost === '') {
    return null;
  }

  const formattedUnitCost = formatMoney(unitCost);
  if (!formattedUnitCost) {
    return null;
  }

  const unitCostCents = BigInt(formattedUnitCost.replace('.', ''));
  if (unitCostCents <= 0n || milliUnits <= 0) {
    return null;
  }

  // milliUnits (skala 10^3) * unitCostCents (skala 10^2) / 1000 dengan pembulatan half-up
  const totalCents = (BigInt(milliUnits) * unitCostCents + 500n) / 1000n;
  if (totalCents <= 0n) {
    return null;
  }

  if (totalCents > MAX_FINANCE_AMOUNT_CENTS) {
    throw new InvariantError(
      'Total biaya belanja stok masuk melebihi batas maksimum nominal keuangan',
      {
        code: 'VALIDATION_ERROR',
        errors: [
          {
            field: 'unit_cost',
            message: 'Total biaya (qty x unit_cost) melebihi batas maksimum',
          },
        ],
      },
    );
  }

  return formatCentsBigInt(totalCents);
}

function buildStockInExpenseDescription({ ingredientName, normalizedQty, baseUnit, notes }) {
  const base = `Belanja stok masuk: ${normalizedQty} ${baseUnit} ${ingredientName}`;
  const trimmedNotes = typeof notes === 'string' ? notes.trim() : '';
  return trimmedNotes ? `${base} (${trimmedNotes})` : base;
}

function formatBatchRow(row) {
  const expiryInfo = getBatchExpiryInfo({
    receivedAt: row.received_at,
    expiredAt: row.expired_at,
    now: row.server_now || new Date(),
  });

  return {
    id: row.id,
    ingredient_id: row.ingredient_id,
    ingredient_name: row.ingredient_name,
    base_unit: row.base_unit,
    initial_qty: formatDecimal(row.initial_qty, 3),
    remaining_qty: formatDecimal(row.remaining_qty, 3),
    unit_cost: formatMoney(row.unit_cost),
    received_at: row.received_at,
    expired_at: row.expired_at,
    remaining_days: expiryInfo.remaining_days,
    expiry_status: expiryInfo.expiry_status,
  };
}

function formatMutationRow(row, fallbackIngredientName, fallbackActorName) {
  return {
    id: row.id,
    ingredient_id: row.ingredient_id,
    ingredient_name: row.ingredient_name || fallbackIngredientName,
    batch_id: row.batch_id,
    type: row.type,
    qty: formatDecimal(row.qty, 3),
    source: row.source,
    reference_type: row.reference_type,
    reference_id: row.reference_id,
    notes: row.notes,
    created_by: row.created_by,
    created_by_name: row.created_by_name || fallbackActorName,
    created_at: row.created_at,
  };
}

async function invalidateAiSmartCache(client, requestTypes = null) {
  if (Array.isArray(requestTypes) && requestTypes.length > 0) {
    await client.query(
      `UPDATE ai_recommendations_history
       SET is_valid = false,
           invalidated_at = NOW()
       WHERE is_valid = true
         AND request_type = ANY($1::text[])`,
      [requestTypes],
    );
    return;
  }

  await client.query(
    `UPDATE ai_recommendations_history
     SET is_valid = false,
         invalidated_at = NOW()
     WHERE is_valid = true`,
  );
}

async function listBatches({
  page = 1,
  limit = 20,
  ingredientId,
  expiryStatus,
  includeEmpty = false,
  sort = 'received_at:asc',
} = {}) {
  const pool = requirePool();
  const conditions = [];
  const params = [];

  if (!includeEmpty) {
    conditions.push('b.remaining_qty > 0');
  }

  if (ingredientId) {
    params.push(ingredientId);
    conditions.push(`b.ingredient_id = $${params.length}`);
  }

  if (expiryStatus && EXPIRY_FILTER_SQL[expiryStatus]) {
    conditions.push(EXPIRY_FILTER_SQL[expiryStatus]);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const orderBy = BATCH_ORDER_BY_MAP[sort] || BATCH_ORDER_BY_MAP['received_at:asc'];

  const countResult = await pool.query(
    `SELECT COUNT(*)::int AS total
     FROM stock_batches b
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
       b.id,
       b.ingredient_id,
       i.name AS ingredient_name,
       i.base_unit,
       b.initial_qty,
       b.remaining_qty,
       b.unit_cost,
       b.received_at,
       b.expired_at,
       NOW() AS server_now
     FROM stock_batches b
     INNER JOIN ingredients i ON i.id = b.ingredient_id
     ${whereClause}
     ORDER BY ${orderBy}
     LIMIT ${limitParam} OFFSET ${offsetParam}`,
    listParams,
  );

  return {
    batches: rows.map(formatBatchRow),
    total,
  };
}

async function listMutations({
  page = 1,
  limit = 20,
  startDate,
  endDate,
  ingredientId,
  type,
  source,
  sort = 'created_at:desc',
} = {}) {
  const pool = requirePool();
  const conditions = [];
  const params = [];

  if (startDate) {
    params.push(witaStartOfDayIso(startDate));
    conditions.push(`m.created_at >= $${params.length}::timestamptz`);
  }

  if (endDate) {
    params.push(witaEndExclusiveIso(endDate));
    conditions.push(`m.created_at < $${params.length}::timestamptz`);
  }

  if (ingredientId) {
    params.push(ingredientId);
    conditions.push(`m.ingredient_id = $${params.length}`);
  }

  if (type) {
    params.push(type);
    conditions.push(`m.type = $${params.length}`);
  }

  if (source) {
    params.push(source);
    conditions.push(`m.source = $${params.length}`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const orderBy = MUTATION_ORDER_BY_MAP[sort] || MUTATION_ORDER_BY_MAP['created_at:desc'];

  const countResult = await pool.query(
    `SELECT COUNT(*)::int AS total
     FROM stock_mutations m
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
       m.id,
       m.ingredient_id,
       i.name AS ingredient_name,
       m.batch_id,
       m.type,
       m.qty,
       m.source,
       m.reference_type,
       m.reference_id,
       m.notes,
       m.created_by,
       u.full_name AS created_by_name,
       m.created_at
     FROM stock_mutations m
     INNER JOIN ingredients i ON i.id = m.ingredient_id
     INNER JOIN users u ON u.id = m.created_by
     ${whereClause}
     ORDER BY ${orderBy}
     LIMIT ${limitParam} OFFSET ${offsetParam}`,
    listParams,
  );

  return {
    mutations: rows.map((row) => formatMutationRow(row)),
    total,
  };
}

async function findMutationById(id) {
  const pool = requirePool();
  const { rows } = await pool.query(
    `SELECT
       m.id,
       m.ingredient_id,
       i.name AS ingredient_name,
       m.batch_id,
       m.type,
       m.qty,
       m.source,
       m.reference_type,
       m.reference_id,
       m.notes,
       m.created_by,
       u.full_name AS created_by_name,
       m.created_at
     FROM stock_mutations m
     INNER JOIN ingredients i ON i.id = m.ingredient_id
     INNER JOIN users u ON u.id = m.created_by
     WHERE m.id = $1
     LIMIT 1`,
    [id],
  );

  return rows[0] ? formatMutationRow(rows[0]) : null;
}

async function deductBatchesFifo({
  client,
  ingredient,
  batches,
  requiredMilli,
  mutationType,
  notes,
  userId,
  actorName,
}) {
  let remainingToDeduct = requiredMilli;
  const createdMutations = [];

  for (const batch of batches) {
    if (remainingToDeduct <= 0) {
      break;
    }

    const batchRemainingMilli = toMilliUnits(batch.remaining_qty);
    const deductMilli = Math.min(batchRemainingMilli, remainingToDeduct);
    const nextRemaining = fromMilliUnits(batchRemainingMilli - deductMilli);
    const deductQty = fromMilliUnits(deductMilli);

    await client.query(
      `UPDATE stock_batches
       SET remaining_qty = $1,
           updated_at = NOW()
       WHERE id = $2`,
      [nextRemaining, batch.id],
    );

    const { rows: mutationRows } = await client.query(
      `INSERT INTO stock_mutations (
         ingredient_id, batch_id, type, qty, source, notes, created_by
       )
       VALUES ($1, $2, $3, $4, 'manual', $5, $6)
       RETURNING
         id, ingredient_id, batch_id, type, qty, source,
         reference_type, reference_id, notes, created_by, created_at`,
      [ingredient.id, batch.id, mutationType, deductQty, notes, userId],
    );

    createdMutations.push(formatMutationRow(mutationRows[0], ingredient.name, actorName));
    remainingToDeduct -= deductMilli;
  }

  return createdMutations;
}

async function recordManualMutation({
  ingredientId,
  type,
  qty,
  inputUnit,
  unitCost = null,
  receivedAt,
  expiredAt,
  batchId = null,
  notes = null,
  userId,
  actorName,
}) {
  const pool = requirePool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const { rows: ingredientRows } = await client.query(
      `SELECT id, name, base_unit, shelf_life_days, is_active
       FROM ingredients
       WHERE id = $1
       LIMIT 1`,
      [ingredientId],
    );

    const ingredient = ingredientRows[0];
    if (!ingredient) {
      throw new NotFoundError('Bahan baku tidak ditemukan', {
        code: 'INGREDIENT_NOT_FOUND',
      });
    }

    if (!ingredient.is_active) {
      throw new ConflictError('Bahan baku sudah dinonaktifkan dan tidak dapat dimutasi', {
        code: 'INGREDIENT_INACTIVE',
      });
    }

    const { milliUnits, normalizedQty } = normalizeQuantity(qty, ingredient.base_unit, inputUnit);
    let createdMutations = [];
    let recordedExpenseAmount = null;

    if (type === 'in') {
      const effectiveReceivedAt = receivedAt ? new Date(receivedAt) : new Date();
      const effectiveExpiredAt = expiredAt
        ? new Date(expiredAt)
        : computeExpiredAt(effectiveReceivedAt, ingredient.shelf_life_days);

      if (effectiveExpiredAt.getTime() <= effectiveReceivedAt.getTime()) {
        throw new InvariantError('expired_at harus lebih besar dari received_at', {
          code: 'VALIDATION_ERROR',
          errors: [{ field: 'expired_at', message: 'expired_at harus lebih besar dari received_at' }],
        });
      }

      const expenseAmount = calculateStockInExpenseAmount(milliUnits, unitCost);

      const { rows: batchRows } = await client.query(
        `INSERT INTO stock_batches (
           ingredient_id, initial_qty, remaining_qty, unit_cost, received_at, expired_at, created_by
         )
         VALUES ($1, $2, $2, $3, $4, $5, $6)
         RETURNING id`,
        [
          ingredient.id,
          normalizedQty,
          formatMoney(unitCost),
          effectiveReceivedAt.toISOString(),
          effectiveExpiredAt.toISOString(),
          userId,
        ],
      );

      const { rows: mutationRows } = await client.query(
        `INSERT INTO stock_mutations (
           ingredient_id, batch_id, type, qty, source, notes, created_by
         )
         VALUES ($1, $2, 'in', $3, 'manual', $4, $5)
         RETURNING
           id, ingredient_id, batch_id, type, qty, source,
           reference_type, reference_id, notes, created_by, created_at`,
        [ingredient.id, batchRows[0].id, normalizedQty, notes, userId],
      );

      if (expenseAmount) {
        const expenseDescription = buildStockInExpenseDescription({
          ingredientName: ingredient.name,
          normalizedQty,
          baseUnit: ingredient.base_unit,
          notes,
        });

        await client.query(
          `INSERT INTO financial_records (
             type, category, amount, description,
             source, reference_type, reference_id, recorded_at, created_by
           )
           VALUES ('expense', 'Bahan baku', $1, $2, 'manual', 'stock_batch', $3, $4, $5)`,
          [
            expenseAmount,
            expenseDescription,
            batchRows[0].id,
            effectiveReceivedAt.toISOString(),
            userId,
          ],
        );
        recordedExpenseAmount = expenseAmount;
      }

      createdMutations = [formatMutationRow(mutationRows[0], ingredient.name, actorName)];
    } else if (type === 'used') {
      const { rows: batches } = await client.query(
        `SELECT id, remaining_qty
         FROM stock_batches
         WHERE ingredient_id = $1
           AND remaining_qty > 0
           AND expired_at > NOW()
         ORDER BY received_at ASC, id ASC
         FOR UPDATE`,
        [ingredient.id],
      );

      const availableMilli = batches.reduce(
        (sum, batch) => sum + toMilliUnits(batch.remaining_qty),
        0,
      );

      if (availableMilli < milliUnits) {
        throw new ConflictError(
          `Stok layak pakai (non-expired) untuk ${ingredient.name} tidak mencukupi (tersedia ${fromMilliUnits(availableMilli)} ${ingredient.base_unit})`,
          { code: 'INSUFFICIENT_STOCK' },
        );
      }

      createdMutations = await deductBatchesFifo({
        client,
        ingredient,
        batches,
        requiredMilli: milliUnits,
        mutationType: 'used',
        notes,
        userId,
        actorName,
      });
    } else {
      let batches;

      if (batchId) {
        const { rows: targetRows } = await client.query(
          `SELECT id, remaining_qty
           FROM stock_batches
           WHERE id = $1 AND ingredient_id = $2
           FOR UPDATE`,
          [batchId, ingredient.id],
        );

        if (targetRows.length === 0) {
          throw new NotFoundError('Batch stok tidak ditemukan untuk bahan baku ini', {
            code: 'BATCH_NOT_FOUND',
          });
        }

        const targetAvailableMilli = toMilliUnits(targetRows[0].remaining_qty);
        if (targetAvailableMilli < milliUnits) {
          throw new ConflictError(
            `Sisa stok pada batch tersebut tidak mencukupi (tersedia ${fromMilliUnits(targetAvailableMilli)} ${ingredient.base_unit})`,
            { code: 'INSUFFICIENT_STOCK' },
          );
        }

        batches = targetRows;
      } else {
        const { rows: allBatches } = await client.query(
          `SELECT id, remaining_qty
           FROM stock_batches
           WHERE ingredient_id = $1
             AND remaining_qty > 0
           ORDER BY received_at ASC, id ASC
           FOR UPDATE`,
          [ingredient.id],
        );

        const availableMilli = allBatches.reduce(
          (sum, batch) => sum + toMilliUnits(batch.remaining_qty),
          0,
        );

        if (availableMilli < milliUnits) {
          throw new ConflictError(
            `Sisa stok untuk ${ingredient.name} tidak mencukupi (tersedia ${fromMilliUnits(availableMilli)} ${ingredient.base_unit})`,
            { code: 'INSUFFICIENT_STOCK' },
          );
        }

        batches = allBatches;
      }

      createdMutations = await deductBatchesFifo({
        client,
        ingredient,
        batches,
        requiredMilli: milliUnits,
        mutationType: 'wasted',
        notes,
        userId,
        actorName,
      });
    }

    await invalidateAiSmartCache(client);

    const { rows: totalRows } = await client.query(
      `SELECT COALESCE(SUM(remaining_qty), 0) AS total_stock
       FROM stock_batches
       WHERE ingredient_id = $1 AND remaining_qty > 0 AND expired_at > NOW()`,
      [ingredient.id],
    );

    await client.query('COMMIT');

    const response = {
      ingredient_id: ingredient.id,
      new_total_stock: formatDecimal(totalRows[0]?.total_stock ?? '0', 3),
      mutations: createdMutations,
    };

    if (recordedExpenseAmount) {
      response.expense_recorded = recordedExpenseAmount;
    }

    return response;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  buildStockInExpenseDescription,
  calculateStockInExpenseAmount,
  invalidateAiSmartCache,
  listBatches,
  listMutations,
  findMutationById,
  recordManualMutation,
};
