const { getPool } = require('../../../config/database');
const { ConflictError } = require('../../../exceptions');
const { formatDecimal, formatMoney, toMilliUnits } = require('../../../utils/units');
const { getBatchExpiryInfo } = require('../../../utils/expiry');
const { invalidateAiSmartCache } = require('../../stocks/repositories/stockRepository');

const ORDER_BY_MAP = Object.freeze({
  'name:asc': 'LOWER(i.name) ASC, i.id ASC',
  'name:desc': 'LOWER(i.name) DESC, i.id ASC',
  'current_stock:asc': 'COALESCE(sb.current_stock, 0) ASC, LOWER(i.name) ASC',
  'current_stock:desc': 'COALESCE(sb.current_stock, 0) DESC, LOWER(i.name) ASC',
  'created_at:desc': 'i.created_at DESC, i.id DESC',
});

const INGREDIENT_BASE_FROM = `
  FROM ingredients i
  LEFT JOIN (
    SELECT
      ingredient_id,
      COALESCE(SUM(remaining_qty) FILTER (WHERE expired_at > NOW()), 0) AS current_stock,
      COALESCE(SUM(remaining_qty) FILTER (WHERE expired_at <= NOW()), 0) AS expired_stock
    FROM stock_batches
    WHERE remaining_qty > 0
    GROUP BY ingredient_id
  ) sb ON sb.ingredient_id = i.id
  LEFT JOIN LATERAL (
    SELECT b.unit_cost
    FROM stock_batches b
    WHERE b.ingredient_id = i.id AND b.unit_cost IS NOT NULL
    ORDER BY b.received_at DESC, b.created_at DESC
    LIMIT 1
  ) lc ON true
`;

const INGREDIENT_SELECT_FIELDS = `
  i.id,
  i.name,
  i.category,
  i.base_unit,
  (
    EXISTS (SELECT 1 FROM stock_batches b_use WHERE b_use.ingredient_id = i.id)
    OR EXISTS (SELECT 1 FROM stock_mutations m_use WHERE m_use.ingredient_id = i.id)
    OR EXISTS (SELECT 1 FROM menu_recipes r_use WHERE r_use.ingredient_id = i.id)
  ) AS base_unit_locked,
  i.shelf_life_days,
  i.min_stock_threshold,
  COALESCE(sb.current_stock, 0) AS current_stock,
  COALESCE(sb.expired_stock, 0) AS expired_stock,
  i.storage_location,
  i.default_supplier,
  i.default_unit_cost,
  lc.unit_cost AS latest_unit_cost,
  i.is_active,
  i.updated_at
`;

function requirePool() {
  const pool = getPool();
  if (!pool) {
    throw new Error('DATABASE_URL is not configured');
  }
  return pool;
}

function escapeLikePattern(value) {
  return String(value).replace(/[\\%_]/g, '\\$&');
}

function mapUniqueViolation(err) {
  if (!err || err.code !== '23505') {
    return null;
  }

  return new ConflictError('Nama bahan baku aktif sudah terdaftar', {
    code: 'DUPLICATE_INGREDIENT',
  });
}

function formatIngredientRow(row) {
  const currentStock = formatDecimal(row.current_stock ?? '0', 3);
  const expiredStock = formatDecimal(row.expired_stock ?? '0', 3);
  const minStockThreshold = formatDecimal(row.min_stock_threshold ?? '0', 3);

  return {
    id: row.id,
    name: row.name,
    category: row.category,
    base_unit: row.base_unit,
    base_unit_locked: Boolean(row.base_unit_locked),
    shelf_life_days: Number(row.shelf_life_days),
    min_stock_threshold: minStockThreshold,
    current_stock: currentStock,
    usable_stock: currentStock,
    expired_stock: expiredStock,
    is_low_stock: toMilliUnits(currentStock) < toMilliUnits(minStockThreshold),
    storage_location: row.storage_location,
    default_supplier: row.default_supplier,
    default_unit_cost: formatMoney(row.default_unit_cost),
    latest_unit_cost: formatMoney(row.latest_unit_cost),
    is_active: row.is_active,
    updated_at: row.updated_at,
  };
}

function formatBatchRow(row, ingredient) {
  const expiryInfo = getBatchExpiryInfo({
    receivedAt: row.received_at,
    expiredAt: row.expired_at,
  });

  return {
    id: row.id,
    ingredient_id: row.ingredient_id,
    ingredient_name: ingredient.name,
    base_unit: ingredient.base_unit,
    initial_qty: formatDecimal(row.initial_qty, 3),
    remaining_qty: formatDecimal(row.remaining_qty, 3),
    unit_cost: formatMoney(row.unit_cost),
    received_at: row.received_at,
    expired_at: row.expired_at,
    remaining_days: expiryInfo.remaining_days,
    expiry_status: expiryInfo.expiry_status,
  };
}

async function findAll({
  page = 1,
  limit = 20,
  search,
  category,
  lowStockOnly,
  isActive = true,
  sort = 'name:asc',
} = {}) {
  const pool = requirePool();
  const conditions = [];
  const params = [];

  if (isActive !== undefined) {
    params.push(isActive);
    conditions.push(`i.is_active = $${params.length}`);
  }

  if (search) {
    params.push(`%${escapeLikePattern(search)}%`);
    conditions.push(`i.name ILIKE $${params.length} ESCAPE '\\'`);
  }

  if (category) {
    params.push(category);
    conditions.push(`LOWER(i.category) = LOWER($${params.length})`);
  }

  if (lowStockOnly === true) {
    conditions.push('COALESCE(sb.current_stock, 0) < i.min_stock_threshold');
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const orderBy = ORDER_BY_MAP[sort] || ORDER_BY_MAP['name:asc'];

  const countResult = await pool.query(
    `SELECT COUNT(*)::int AS total ${INGREDIENT_BASE_FROM} ${whereClause}`,
    params,
  );
  const total = countResult.rows[0]?.total ?? 0;

  const offset = (page - 1) * limit;
  const listParams = [...params, limit, offset];
  const limitParam = `$${params.length + 1}`;
  const offsetParam = `$${params.length + 2}`;

  const { rows } = await pool.query(
    `SELECT ${INGREDIENT_SELECT_FIELDS}
     ${INGREDIENT_BASE_FROM}
     ${whereClause}
     ORDER BY ${orderBy}
     LIMIT ${limitParam} OFFSET ${offsetParam}`,
    listParams,
  );

  return {
    ingredients: rows.map(formatIngredientRow),
    total,
  };
}

async function findById(id, { includeActiveBatches = false } = {}) {
  const pool = requirePool();
  const { rows } = await pool.query(
    `SELECT ${INGREDIENT_SELECT_FIELDS}
     ${INGREDIENT_BASE_FROM}
     WHERE i.id = $1
     LIMIT 1`,
    [id],
  );

  const row = rows[0];
  if (!row) {
    return null;
  }

  const ingredient = formatIngredientRow(row);
  if (!includeActiveBatches) {
    return ingredient;
  }

  const { rows: batchRows } = await pool.query(
    `SELECT id, ingredient_id, initial_qty, remaining_qty, unit_cost, received_at, expired_at
     FROM stock_batches
     WHERE ingredient_id = $1 AND remaining_qty > 0
     ORDER BY received_at ASC, id ASC`,
    [id],
  );

  return {
    ...ingredient,
    active_batches: batchRows.map((batch) => formatBatchRow(batch, ingredient)),
  };
}

async function createIngredient({
  name,
  category = null,
  baseUnit,
  shelfLifeDays,
  minStockThreshold = 0,
  defaultUnitCost = null,
  storageLocation = null,
  defaultSupplier = null,
  updatedBy,
}) {
  const pool = requirePool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const { rows } = await client.query(
      `INSERT INTO ingredients (
         name, category, base_unit, shelf_life_days,
         min_stock_threshold, default_unit_cost, storage_location, default_supplier, updated_by
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING
         id, name, category, base_unit, shelf_life_days, min_stock_threshold,
         storage_location, default_supplier, default_unit_cost, is_active, updated_at`,
      [
        name,
        category,
        baseUnit,
        shelfLifeDays,
        formatDecimal(minStockThreshold, 3),
        formatMoney(defaultUnitCost),
        storageLocation,
        defaultSupplier,
        updatedBy,
      ],
    );

    await invalidateAiSmartCache(client, ['prediction', 'xai_recap']);
    await client.query('COMMIT');

    return formatIngredientRow({
      ...rows[0],
      base_unit_locked: false,
      current_stock: '0.000',
      expired_stock: '0.000',
      latest_unit_cost: null,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    const conflict = mapUniqueViolation(err);
    if (conflict) {
      throw conflict;
    }
    throw err;
  } finally {
    client.release();
  }
}

async function assertBaseUnitChangeAllowed(client, { ingredientId, currentBaseUnit, nextBaseUnit }) {
  const currentNorm = String(currentBaseUnit || '').trim().toLowerCase();
  const nextNorm = String(nextBaseUnit || '').trim().toLowerCase();
  if (currentNorm === nextNorm) {
    return;
  }

  const { rows } = await client.query(
    `SELECT
       EXISTS (SELECT 1 FROM stock_batches WHERE ingredient_id = $1)
       OR EXISTS (SELECT 1 FROM stock_mutations WHERE ingredient_id = $1)
       OR EXISTS (SELECT 1 FROM menu_recipes WHERE ingredient_id = $1) AS is_in_use`,
    [ingredientId],
  );

  if (rows[0]?.is_in_use) {
    throw new ConflictError(
      'Satuan dasar tidak dapat diubah karena bahan sudah memiliki riwayat stok atau resep menu',
      { code: 'BASE_UNIT_LOCKED' },
    );
  }
}

async function updateIngredient({
  id,
  name,
  category = null,
  baseUnit,
  shelfLifeDays,
  minStockThreshold = 0,
  defaultUnitCost = null,
  storageLocation = null,
  defaultSupplier = null,
  updatedBy,
}) {
  const pool = requirePool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const { rows: existingRows } = await client.query(
      'SELECT id, base_unit FROM ingredients WHERE id = $1 FOR UPDATE',
      [id],
    );

    if (existingRows.length === 0) {
      await client.query('ROLLBACK');
      return null;
    }

    await assertBaseUnitChangeAllowed(client, {
      ingredientId: id,
      currentBaseUnit: existingRows[0].base_unit,
      nextBaseUnit: baseUnit,
    });

    await client.query(
      `UPDATE ingredients
       SET name = $1,
           category = $2,
           base_unit = $3,
           shelf_life_days = $4,
           min_stock_threshold = $5,
           default_unit_cost = $6,
           storage_location = $7,
           default_supplier = $8,
           updated_by = $9,
           updated_at = NOW()
       WHERE id = $10`,
      [
        name,
        category,
        baseUnit,
        shelfLifeDays,
        formatDecimal(minStockThreshold, 3),
        formatMoney(defaultUnitCost),
        storageLocation,
        defaultSupplier,
        updatedBy,
        id,
      ],
    );

    await invalidateAiSmartCache(client, ['prediction', 'xai_recap']);
    await client.query('COMMIT');
    return findById(id);
  } catch (err) {
    await client.query('ROLLBACK');
    const conflict = mapUniqueViolation(err);
    if (conflict) {
      throw conflict;
    }
    throw err;
  } finally {
    client.release();
  }
}

async function assertIngredientNotUsedInActiveMenus(client, ingredientId) {
  const { rows } = await client.query(
    `SELECT m.name
     FROM menu_recipes mr
     INNER JOIN menus m ON m.id = mr.menu_id
     WHERE mr.ingredient_id = $1
       AND m.is_active = true
     ORDER BY LOWER(m.name) ASC`,
    [ingredientId],
  );

  if (rows.length > 0) {
    const previewNames = rows.slice(0, 3).map((row) => row.name);
    const suffix = rows.length > 3 ? `, dan ${rows.length - 3} menu lainnya` : '';
    throw new ConflictError(
      `Bahan baku tidak dapat dinonaktifkan karena masih dipakai pada resep menu aktif: ${previewNames.join(', ')}${suffix}`,
      { code: 'INGREDIENT_IN_ACTIVE_MENU' },
    );
  }
}

async function assertIngredientHasNoActiveStock(client, ingredientId) {
  const { rows } = await client.query(
    `SELECT
       COUNT(*)::int AS active_batches,
       COALESCE(SUM(remaining_qty), 0) AS total_remaining
     FROM stock_batches
     WHERE ingredient_id = $1
       AND remaining_qty > 0`,
    [ingredientId],
  );

  const activeBatches = Number(rows[0]?.active_batches || 0);
  if (activeBatches > 0) {
    const totalRemaining = formatDecimal(rows[0]?.total_remaining ?? '0', 3);
    throw new ConflictError(
      `Bahan baku tidak dapat dinonaktifkan karena masih memiliki ${activeBatches} batch stok aktif (sisa ${totalRemaining}); catat pemakaian atau bahan rusak terlebih dahulu`,
      { code: 'INGREDIENT_HAS_ACTIVE_STOCK' },
    );
  }
}

async function softDeleteIngredient({ id, updatedBy }) {
  const pool = requirePool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const { rows: existingRows } = await client.query(
      'SELECT id, is_active FROM ingredients WHERE id = $1 FOR UPDATE',
      [id],
    );

    if (existingRows.length === 0) {
      await client.query('ROLLBACK');
      return null;
    }

    await assertIngredientNotUsedInActiveMenus(client, id);
    await assertIngredientHasNoActiveStock(client, id);

    const { rows } = await client.query(
      `UPDATE ingredients
       SET is_active = false,
           updated_by = $2,
           updated_at = NOW()
       WHERE id = $1
       RETURNING id, is_active`,
      [id, updatedBy],
    );

    await invalidateAiSmartCache(client, ['prediction', 'xai_recap']);
    await client.query('COMMIT');
    return rows[0] || null;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  assertBaseUnitChangeAllowed,
  assertIngredientNotUsedInActiveMenus,
  assertIngredientHasNoActiveStock,
  findAll,
  findById,
  createIngredient,
  updateIngredient,
  softDeleteIngredient,
};