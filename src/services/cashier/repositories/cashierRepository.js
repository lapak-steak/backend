const { getPool } = require('../../../config/database');
const { ConflictError, InvariantError, NotFoundError } = require('../../../exceptions');
const {
  formatMoney,
  fromMilliUnits,
  toMilliUnits,
} = require('../../../utils/units');
const { witaEndExclusiveIso, witaStartOfDayIso } = require('../../../utils/expiry');
const { invalidateAiSmartCache } = require('../../stocks/repositories/stockRepository');

function requirePool() {
  const pool = getPool();
  if (!pool) {
    throw new Error('DATABASE_URL is not configured');
  }
  return pool;
}

const MAX_MONEY_CENTS = 999999999999n;

function toCents(value) {
  const normalized = formatMoney(value);
  if (normalized === null) {
    throw new InvariantError('Nilai nominal uang tidak valid', {
      code: 'VALIDATION_ERROR',
    });
  }
  const negative = normalized.startsWith('-');
  const unsigned = negative ? normalized.slice(1) : normalized;
  const [intPart, fracPart = '00'] = unsigned.split('.');
  const cents = BigInt(intPart) * 100n + BigInt(fracPart.padEnd(2, '0').slice(0, 2));
  return negative ? -cents : cents;
}

function formatCents(cents) {
  const negative = cents < 0n;
  const abs = negative ? -cents : cents;
  const intPart = abs / 100n;
  const fracPart = String(abs % 100n).padStart(2, '0');
  return `${negative ? '-' : ''}${intPart}.${fracPart}`;
}

function assertValidCashierTotalCents(totalCents) {
  if (totalCents <= 0n) {
    throw new InvariantError('Total transaksi kasir harus lebih besar dari 0', {
      code: 'INVALID_TRANSACTION_TOTAL',
    });
  }
  if (totalCents > MAX_MONEY_CENTS) {
    throw new InvariantError('Total transaksi kasir melebihi batas maksimum NUMERIC(12,2)', {
      code: 'VALIDATION_ERROR',
    });
  }
}

function formatTransactionItem(row) {
  return {
    menu_id: row.menu_id,
    menu_name: row.menu_name,
    portions: Number(row.portions),
    unit_price: formatMoney(row.unit_price),
    subtotal: formatMoney(row.subtotal),
    selected_options: row.selected_options ?? null,
  };
}

function formatTransactionRow(row, items = []) {
  return {
    id: row.id,
    service_type: row.service_type,
    customer_name: row.customer_name,
    table_label: row.table_label,
    table_released_at: row.table_released_at,
    received_at: row.received_at,
    received_by: row.received_by,
    total_amount: formatMoney(row.total_amount),
    notes: row.notes,
    created_by: row.created_by,
    created_by_name: row.created_by_name,
    created_at: row.created_at,
    items,
  };
}

async function fetchItemsByTransactionIds(executor, transactionIds) {
  const map = new Map();
  if (!Array.isArray(transactionIds) || transactionIds.length === 0) {
    return map;
  }

  const { rows } = await executor.query(
    `SELECT
       ci.transaction_id,
       ci.menu_id,
       m.name AS menu_name,
       ci.portions,
       ci.unit_price,
       ci.subtotal,
       ci.selected_options
     FROM cashier_transaction_items ci
     INNER JOIN menus m ON m.id = ci.menu_id
     WHERE ci.transaction_id = ANY($1::uuid[])
     ORDER BY ci.id ASC`,
    [transactionIds],
  );

  for (const row of rows) {
    const list = map.get(row.transaction_id) || [];
    list.push(formatTransactionItem(row));
    map.set(row.transaction_id, list);
  }

  return map;
}

async function findAll({
  page = 1,
  limit = 20,
  startDate,
  endDate,
  serviceType,
} = {}) {
  const pool = requirePool();
  const conditions = [];
  const params = [];

  if (startDate) {
    params.push(witaStartOfDayIso(startDate));
    conditions.push(`ct.created_at >= $${params.length}::timestamptz`);
  }

  if (endDate) {
    params.push(witaEndExclusiveIso(endDate));
    conditions.push(`ct.created_at < $${params.length}::timestamptz`);
  }

  if (serviceType) {
    params.push(serviceType);
    conditions.push(`ct.service_type = $${params.length}`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const countResult = await pool.query(
    `SELECT COUNT(*)::int AS total
     FROM cashier_transactions ct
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
       ct.id,
       ct.service_type,
       ct.customer_name,
       ct.table_label,
       ct.table_released_at,
       ct.received_at,
       ct.received_by,
       ct.total_amount,
       ct.notes,
       ct.created_by,
       u.full_name AS created_by_name,
       ct.created_at
     FROM cashier_transactions ct
     INNER JOIN users u ON u.id = ct.created_by
     ${whereClause}
     ORDER BY ct.created_at DESC, ct.id DESC
     LIMIT ${limitParam} OFFSET ${offsetParam}`,
    listParams,
  );

  const transactionIds = rows.map((row) => row.id);
  const itemsByTx = await fetchItemsByTransactionIds(pool, transactionIds);

  return {
    transactions: rows.map((row) => formatTransactionRow(row, itemsByTx.get(row.id) || [])),
    total,
  };
}

const NO_ICE_TEMPERATURES = new Set(['normal', 'hot', 'panas', 'hangat', 'tanpa es']);

function shouldSkipRecipeIngredient(recipe, selectedOptions) {
  const ingredientName = String(recipe?.ingredient_name || '').trim().toLowerCase();
  if (ingredientName === 'es batu') {
    const rawTemp = selectedOptions?.temperature;
    if (typeof rawTemp !== 'string') {
      return false;
    }
    return NO_ICE_TEMPERATURES.has(rawTemp.trim().toLowerCase());
  }

  if (ingredientName === 'kentang') {
    const rawCarb = selectedOptions?.carb;
    if (typeof rawCarb !== 'string') {
      return false;
    }
    const normalizedCarb = rawCarb.trim().toLowerCase();
    return normalizedCarb.includes('nasi') && !normalizedCarb.includes('kentang');
  }

  return false;
}

function getCashierCacheInvalidationScope(mutatedIngredientCount) {
  return mutatedIngredientCount > 0 ? null : ['xai_finance', 'xai_timeseries'];
}

function buildFinanceDescription(preparedItems, serviceType, tableLabel) {
  const summaryParts = preparedItems.map((item) => `${item.portions}x ${item.menuName}`);
  const locationTag =
    serviceType === 'dine_in'
      ? tableLabel
        ? ` [${tableLabel}]`
        : ' [Dine-in]'
      : ' [Takeaway]';
  const raw = `Penjualan kasir${locationTag}: ${summaryParts.join(', ')}`;
  return raw.length > 480 ? `${raw.slice(0, 477)}...` : raw;
}

async function createTransaction({
  serviceType = 'dine_in',
  customerName = null,
  tableLabel = null,
  notes = null,
  items,
  userId,
  actorName,
}) {
  const pool = requirePool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const uniqueMenuIds = [...new Set(items.map((item) => item.menu_id))];
    const { rows: menuRows } = await client.query(
      `SELECT id, name, price, is_active
       FROM menus
       WHERE id = ANY($1::uuid[])`,
      [uniqueMenuIds],
    );

    const menuById = new Map(menuRows.map((row) => [row.id, row]));
    const preparedItems = [];
    let totalAmountCents = 0n;

    for (const item of items) {
      const menu = menuById.get(item.menu_id);
      if (!menu) {
        throw new NotFoundError('Salah satu menu pesanan tidak ditemukan', {
          code: 'MENU_NOT_FOUND',
        });
      }
      if (!menu.is_active) {
        throw new ConflictError(`Menu ${menu.name} sedang tidak tersedia (habis/nonaktif)`, {
          code: 'MENU_INACTIVE',
        });
      }

      const unitPriceCents = toCents(menu.price);
      const subtotalCents = unitPriceCents * BigInt(item.portions);
      if (subtotalCents > MAX_MONEY_CENTS) {
        throw new InvariantError('Subtotal item kasir melebihi batas maksimum NUMERIC(12,2)', {
          code: 'VALIDATION_ERROR',
        });
      }
      totalAmountCents += subtotalCents;

      preparedItems.push({
        menuId: menu.id,
        menuName: menu.name,
        portions: item.portions,
        unitPrice: formatCents(unitPriceCents),
        subtotal: formatCents(subtotalCents),
        selectedOptions: item.selected_options ?? null,
      });
    }

    assertValidCashierTotalCents(totalAmountCents);

    const { rows: recipeRows } = await client.query(
      `SELECT
         mr.menu_id,
         mr.ingredient_id,
         mr.qty_per_portion,
         i.name AS ingredient_name,
         i.base_unit,
         i.is_active AS ingredient_is_active
       FROM menu_recipes mr
       INNER JOIN ingredients i ON i.id = mr.ingredient_id
       WHERE mr.menu_id = ANY($1::uuid[])`,
      [uniqueMenuIds],
    );

    const recipesByMenu = new Map();
    for (const row of recipeRows) {
      const list = recipesByMenu.get(row.menu_id) || [];
      list.push(row);
      recipesByMenu.set(row.menu_id, list);
    }

    const requiredByIngredient = new Map();
    for (const item of preparedItems) {
      const menuRecipes = recipesByMenu.get(item.menuId) || [];
      for (const recipe of menuRecipes) {
        if (shouldSkipRecipeIngredient(recipe, item.selectedOptions)) {
          continue;
        }

        if (!recipe.ingredient_is_active) {
          throw new ConflictError(
            `Bahan baku ${recipe.ingredient_name} pada resep ${item.menuName} sedang nonaktif`,
            { code: 'INGREDIENT_INACTIVE' },
          );
        }

        const addMilli = toMilliUnits(recipe.qty_per_portion) * item.portions;
        const current = requiredByIngredient.get(recipe.ingredient_id) || {
          ingredientId: recipe.ingredient_id,
          name: recipe.ingredient_name,
          baseUnit: recipe.base_unit,
          requiredMilli: 0,
        };
        current.requiredMilli += addMilli;
        requiredByIngredient.set(recipe.ingredient_id, current);
      }
    }

    // Kunci batch FIFO dalam urutan ingredient_id ASC agar deterministik & bebas deadlock
    const sortedIngredientIds = [...requiredByIngredient.keys()].sort();
    const lockedBatchesByIngredient = new Map();

    if (sortedIngredientIds.length > 0) {
      const { rows: batchRows } = await client.query(
        `SELECT id, ingredient_id, remaining_qty
         FROM stock_batches
         WHERE ingredient_id = ANY($1::uuid[])
           AND remaining_qty > 0
           AND expired_at > NOW()
         ORDER BY ingredient_id ASC, received_at ASC, id ASC
         FOR UPDATE`,
        [sortedIngredientIds],
      );

      for (const batch of batchRows) {
        const list = lockedBatchesByIngredient.get(batch.ingredient_id) || [];
        list.push(batch);
        lockedBatchesByIngredient.set(batch.ingredient_id, list);
      }

      for (const ingredientId of sortedIngredientIds) {
        const reqInfo = requiredByIngredient.get(ingredientId);
        const batches = lockedBatchesByIngredient.get(ingredientId) || [];
        const availableMilli = batches.reduce(
          (sum, batch) => sum + toMilliUnits(batch.remaining_qty),
          0,
        );

        if (availableMilli < reqInfo.requiredMilli) {
          throw new ConflictError(
            `Stok layak pakai (non-expired) untuk ${reqInfo.name} tidak mencukupi (dibutuhkan ${fromMilliUnits(reqInfo.requiredMilli)} ${reqInfo.baseUnit}, tersedia ${fromMilliUnits(availableMilli)} ${reqInfo.baseUnit})`,
            { code: 'INSUFFICIENT_STOCK' },
          );
        }
      }
    }

    const totalAmount = formatCents(totalAmountCents);
    const effectiveTableLabel = serviceType === 'dine_in' ? tableLabel : null;

    const { rows: txRows } = await client.query(
      `INSERT INTO cashier_transactions (
         service_type, customer_name, table_label, total_amount, notes, created_by
       )
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING
         id, service_type, customer_name, table_label, table_released_at,
         received_at, received_by, total_amount, notes, created_by, created_at`,
      [serviceType, customerName, effectiveTableLabel, totalAmount, notes, userId],
    );
    const tx = txRows[0];

    const createdItems = [];
    for (const item of preparedItems) {
      await client.query(
        `INSERT INTO cashier_transaction_items (
           transaction_id, menu_id, portions, unit_price, subtotal, selected_options
         )
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
        [
          tx.id,
          item.menuId,
          item.portions,
          item.unitPrice,
          item.subtotal,
          item.selectedOptions ? JSON.stringify(item.selectedOptions) : null,
        ],
      );

      createdItems.push({
        menu_id: item.menuId,
        menu_name: item.menuName,
        portions: item.portions,
        unit_price: item.unitPrice,
        subtotal: item.subtotal,
        selected_options: item.selectedOptions,
      });
    }

    const mutIngredientIds = [];
    const mutBatchIds = [];
    const mutQtys = [];

    for (const ingredientId of sortedIngredientIds) {
      let remainingToDeduct = requiredByIngredient.get(ingredientId).requiredMilli;
      const batches = lockedBatchesByIngredient.get(ingredientId) || [];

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

        mutIngredientIds.push(ingredientId);
        mutBatchIds.push(batch.id);
        mutQtys.push(deductQty);
        remainingToDeduct -= deductMilli;
      }
    }

    if (mutIngredientIds.length > 0) {
      await client.query(
        `INSERT INTO stock_mutations (
           ingredient_id, batch_id, type, qty, source, reference_type, reference_id, notes, created_by
         )
         SELECT
           u.ingredient_id,
           u.batch_id,
           'used',
           u.qty,
           'cashier',
           'cashier_transaction',
           $1::uuid,
           $2,
           $3::uuid
         FROM UNNEST($4::uuid[], $5::uuid[], $6::numeric[]) AS u(ingredient_id, batch_id, qty)`,
        [
          tx.id,
          notes || 'Pemotongan otomatis dari transaksi kasir',
          userId,
          mutIngredientIds,
          mutBatchIds,
          mutQtys,
        ],
      );

    }

    const financeDescription = buildFinanceDescription(
      preparedItems,
      serviceType,
      effectiveTableLabel,
    );

    await client.query(
      `INSERT INTO financial_records (
         type, category, amount, description, source, reference_type, reference_id, created_by
       )
       VALUES ('income', 'Penjualan Kasir', $1, $2, 'cashier', 'cashier_transaction', $3, $4)`,
      [totalAmount, financeDescription, tx.id, userId],
    );

    await invalidateAiSmartCache(
      client,
      getCashierCacheInvalidationScope(mutIngredientIds.length),
    );

    await client.query('COMMIT');

    return formatTransactionRow(
      {
        ...tx,
        created_by_name: actorName,
      },
      createdItems,
    );
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  toCents,
  formatCents,
  assertValidCashierTotalCents,
  shouldSkipRecipeIngredient,
  getCashierCacheInvalidationScope,
  findAll,
  createTransaction,
};
