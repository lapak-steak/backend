const crypto = require('node:crypto');
const { getPool } = require('../../../config/database');
const env = require('../../../config/env');
const {
  AuthorizationError,
  ConflictError,
  InvariantError,
  NotFoundError,
  UnprocessableEntityError,
} = require('../../../exceptions');
const {
  addCalendarDays,
  computeExpiredAt,
  getBatchExpiryInfo,
  witaEndExclusiveIso,
  witaStartOfDayIso,
} = require('../../../utils/expiry');
const { formatMoney, fromMilliUnits, toMilliUnits } = require('../../../utils/units');
const { invalidateAiSmartCache } = require('../../stocks/repositories/stockRepository');

const MAX_OCR_FINANCE_AMOUNT_CENTS = 999999999999n; // NUMERIC(12,2) max: 9,999,999,999.99
const OCR_FINANCE_CATEGORY = 'Bahan baku';

const AI_HISTORY_ORDER_BY_MAP = Object.freeze({
  'created_at:desc': 'created_at DESC, id DESC',
  'created_at:asc': 'created_at ASC, id ASC',
});

function requirePool() {
  const pool = getPool();
  if (!pool) {
    throw new Error('DATABASE_URL is not configured');
  }
  return pool;
}

function toCents(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) {
    throw new InvariantError('Nilai nominal biaya tidak valid', {
      code: 'VALIDATION_ERROR',
    });
  }
  const formatted = formatMoney(num);
  if (!formatted) {
    throw new InvariantError('Nilai nominal biaya tidak valid', {
      code: 'VALIDATION_ERROR',
    });
  }
  return BigInt(formatted.replace('.', ''));
}

function computeLineExpenseCents(qtyMilli, unitCostCents) {
  const product = BigInt(qtyMilli) * BigInt(unitCostCents);
  return (product + 500n) / 1000n;
}

function assertValidOcrTotalCents(totalCents) {
  if (totalCents > MAX_OCR_FINANCE_AMOUNT_CENTS) {
    throw new InvariantError(
      'Total biaya belanja struk OCR melebihi batas maksimum nominal keuangan',
      {
        code: 'VALIDATION_ERROR',
        errors: [
          {
            field: 'items',
            message: 'Total biaya (qty x unit_cost) melebihi batas maksimum',
          },
        ],
      },
    );
  }
}

function formatCents(cents) {
  const value = typeof cents === 'bigint' ? cents : BigInt(cents);
  const isNegative = value < 0n;
  const absStr = (isNegative ? -value : value).toString().padStart(3, '0');
  const intPart = absStr.slice(0, absStr.length - 2);
  const fracPart = absStr.slice(absStr.length - 2);
  return isNegative ? `-${intPart}.${fracPart}` : `${intPart}.${fracPart}`;
}

function truncateNullable(value, maxLen) {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  return String(value).slice(0, maxLen);
}

function buildOcrFinanceDescription(preparedItems, notes) {
  const uniqueNames = [...new Set(preparedItems.map((item) => item.ingredientName))];
  const base = `Pembelian bahan baku via OCR struk (${preparedItems.length} item): ${uniqueNames.join(', ')}`;
  const full = notes ? `${base} - ${notes}` : base;
  return full.length > 480 ? `${full.slice(0, 477)}...` : full;
}

function formatHistoryRow(row) {
  return {
    id: row.id,
    user_id: row.user_id,
    request_type: row.request_type,
    source: row.source,
    model_name: row.model_name,
    provider: row.provider,
    prompt_version: row.prompt_version,
    model_version: row.model_version,
    status: row.status,
    guardrail_triggered: Boolean(row.guardrail_triggered),
    is_valid: Boolean(row.is_valid),
    latency_ms: row.latency_ms === null ? null : Number(row.latency_ms),
    input_payload: row.input_payload,
    response_data: row.response_data,
    error_code: row.error_code,
    completed_at: row.completed_at,
    invalidated_at: row.invalidated_at,
    created_at: row.created_at,
  };
}

async function getPredictionIngredientsContext({ targetDate, ingredientIds = null }) {
  const pool = requirePool();
  const hasFilter = Array.isArray(ingredientIds) && ingredientIds.length > 0;
  const historyStartDate = addCalendarDays(targetDate, -56);
  const historyStartIso = witaStartOfDayIso(historyStartDate);
  const historyEndExclusiveIso = witaStartOfDayIso(targetDate);
  const expiringCutoffIso = witaEndExclusiveIso(addCalendarDays(targetDate, 1));

  const ingParams = hasFilter ? [expiringCutoffIso, ingredientIds] : [expiringCutoffIso];
  const ingFilterSql = hasFilter ? 'AND i.id = ANY($2::uuid[])' : '';

  const histParams = hasFilter
    ? [env.businessTimezone, historyStartIso, historyEndExclusiveIso, ingredientIds]
    : [env.businessTimezone, historyStartIso, historyEndExclusiveIso];
  const histFilterSql = hasFilter ? 'AND m.ingredient_id = ANY($4::uuid[])' : '';

  const [ingredientsResult, historyResult] = await Promise.all([
    pool.query(
      `SELECT
         i.id AS ingredient_id,
         i.name,
         i.base_unit,
         i.shelf_life_days,
         i.min_stock_threshold,
         i.default_unit_cost,
         COALESCE(
           SUM(CASE WHEN b.expired_at > NOW() THEN b.remaining_qty ELSE 0 END),
           0
         ) AS current_stock,
         COALESCE(
           SUM(
             CASE
               WHEN b.expired_at > NOW() AND b.expired_at <= $1::timestamptz
               THEN b.remaining_qty
               ELSE 0
             END
           ),
           0
         ) AS expiring_soon_qty
       FROM ingredients i
       LEFT JOIN stock_batches b
         ON b.ingredient_id = i.id AND b.remaining_qty > 0
       WHERE i.is_active = true
         ${ingFilterSql}
       GROUP BY i.id
       ORDER BY i.name ASC`,
      ingParams,
    ),
    pool.query(
      `SELECT
         m.ingredient_id,
         TO_CHAR((m.created_at AT TIME ZONE $1)::date, 'YYYY-MM-DD') AS date,
         COALESCE(SUM(CASE WHEN m.type = 'used' THEN m.qty ELSE 0 END), 0) AS used_qty,
         COALESCE(SUM(CASE WHEN m.type = 'wasted' THEN m.qty ELSE 0 END), 0) AS wasted_qty,
         COALESCE(SUM(CASE WHEN m.type = 'in' THEN m.qty ELSE 0 END), 0) AS in_qty
       FROM stock_mutations m
       WHERE m.created_at >= $2::timestamptz
         AND m.created_at < $3::timestamptz
         ${histFilterSql}
       GROUP BY m.ingredient_id, (m.created_at AT TIME ZONE $1)::date
       ORDER BY date ASC`,
      histParams,
    ),
  ]);

  const historyByIngredient = new Map();
  for (const row of historyResult.rows) {
    if (!historyByIngredient.has(row.ingredient_id)) {
      historyByIngredient.set(row.ingredient_id, []);
    }
    historyByIngredient.get(row.ingredient_id).push({
      date: row.date,
      used_qty: Number(row.used_qty) || 0,
      wasted_qty: Number(row.wasted_qty) || 0,
      in_qty: Number(row.in_qty) || 0,
    });
  }

  return ingredientsResult.rows.map((row) => ({
    ingredient_id: row.ingredient_id,
    name: row.name,
    base_unit: row.base_unit,
    shelf_life_days: Number(row.shelf_life_days),
    min_stock_threshold: Number(row.min_stock_threshold) || 0,
    default_unit_cost:
      row.default_unit_cost === null || row.default_unit_cost === undefined
        ? null
        : Number(row.default_unit_cost),
    current_stock: Number(row.current_stock) || 0,
    expiring_soon_qty: Number(row.expiring_soon_qty) || 0,
    daily_history: historyByIngredient.get(row.ingredient_id) || [],
  }));
}

async function getXaiOperationalContext({ currentDateWita, ingredientId = null }) {
  const pool = requirePool();
  const wasteStartIso = witaStartOfDayIso(addCalendarDays(currentDateWita, -6));
  const wasteEndExclusiveIso = witaEndExclusiveIso(currentDateWita);

  const ingParams = ingredientId ? [ingredientId] : [];
  const ingWhere = ingredientId ? 'AND i.id = $1' : '';
  const batchParams = ingredientId ? [ingredientId] : [];
  const batchWhere = ingredientId ? 'AND b.ingredient_id = $1' : '';
  const wasteParams = ingredientId
    ? [wasteStartIso, wasteEndExclusiveIso, ingredientId]
    : [wasteStartIso, wasteEndExclusiveIso];
  const wasteWhere = ingredientId ? 'AND m.ingredient_id = $3' : '';

  const [ingredientsResult, batchesResult, wasteResult] = await Promise.all([
    pool.query(
      `SELECT
         i.id AS ingredient_id,
         i.name,
         i.base_unit,
         i.min_stock_threshold,
         i.default_unit_cost,
         COALESCE(
           SUM(CASE WHEN b.expired_at > NOW() THEN b.remaining_qty ELSE 0 END),
           0
         ) AS current_stock
       FROM ingredients i
       LEFT JOIN stock_batches b
         ON b.ingredient_id = i.id AND b.remaining_qty > 0
       WHERE i.is_active = true
         ${ingWhere}
       GROUP BY i.id
       ORDER BY i.name ASC`,
      ingParams,
    ),
    pool.query(
      `SELECT
         b.id,
         b.ingredient_id,
         i.name AS ingredient_name,
         i.base_unit,
         b.remaining_qty,
         b.received_at,
         b.expired_at,
         NOW() AS server_now
       FROM stock_batches b
       INNER JOIN ingredients i ON i.id = b.ingredient_id
       WHERE i.is_active = true
         AND b.remaining_qty > 0
         ${batchWhere}
       ORDER BY b.expired_at ASC, b.id ASC`,
      batchParams,
    ),
    pool.query(
      `SELECT
         m.ingredient_id,
         i.name AS ingredient_name,
         i.base_unit,
         COALESCE(SUM(m.qty), 0) AS wasted_qty
       FROM stock_mutations m
       INNER JOIN ingredients i ON i.id = m.ingredient_id
       WHERE m.type = 'wasted'
         AND i.is_active = true
         AND m.created_at >= $1::timestamptz
         AND m.created_at < $2::timestamptz
         ${wasteWhere}
       GROUP BY m.ingredient_id, i.name, i.base_unit
       HAVING SUM(m.qty) > 0
       ORDER BY wasted_qty DESC`,
      wasteParams,
    ),
  ]);

  if (ingredientId && ingredientsResult.rows.length === 0) {
    return {
      ingredientExists: false,
      allowedIngredientNames: [],
      low_stock_ingredients: [],
      expiring_batches: [],
      recent_waste_7d: [],
    };
  }

  const allowedIngredientNames = ingredientsResult.rows.map((row) => row.name);
  const lowStockIngredients = ingredientsResult.rows
    .filter((row) => Number(row.current_stock) < Number(row.min_stock_threshold))
    .map((row) => {
      const unitCost =
        row.default_unit_cost === null || row.default_unit_cost === undefined
          ? null
          : Number(row.default_unit_cost);
      return {
        ingredient_id: row.ingredient_id,
        name: row.name,
        current_stock: Number(row.current_stock) || 0,
        min_stock_threshold: Number(row.min_stock_threshold) || 0,
        base_unit: row.base_unit,
        unit_cost: unitCost,
        unit_cost_source: unitCost !== null ? 'ingredients.default_unit_cost' : null,
      };
    });

  const expiringBatches = batchesResult.rows
    .map((row) => {
      const expiryInfo = getBatchExpiryInfo({
        receivedAt: row.received_at,
        expiredAt: row.expired_at,
        now: row.server_now,
      });
      return {
        ingredient_id: row.ingredient_id,
        ingredient_name: row.ingredient_name,
        remaining_qty: Number(row.remaining_qty) || 0,
        base_unit: row.base_unit,
        remaining_days: expiryInfo.remaining_days,
        expiry_status: expiryInfo.expiry_status,
      };
    })
    .filter((item) => item.expiry_status === 'WARNING' || item.expiry_status === 'EXPIRED');

  const recentWaste7d = wasteResult.rows.map((row) => ({
    ingredient_id: row.ingredient_id,
    ingredient_name: row.ingredient_name,
    wasted_qty: Number(row.wasted_qty) || 0,
    base_unit: row.base_unit,
  }));

  return {
    ingredientExists: true,
    allowedIngredientNames,
    low_stock_ingredients: lowStockIngredients,
    expiring_batches: expiringBatches,
    recent_waste_7d: recentWaste7d,
  };
}

async function findValidCache({ requestType, cacheKey }) {
  const pool = requirePool();
  const { rows } = await pool.query(
    `SELECT *
     FROM ai_recommendations_history
     WHERE request_type = $1
       AND is_valid = true
       AND status = 'succeeded'
       AND input_payload->>'cache_key' = $2
     ORDER BY created_at DESC
     LIMIT 1`,
    [requestType, cacheKey],
  );

  return rows[0] ? formatHistoryRow(rows[0]) : null;
}

async function findLatestSucceeded({ requestType, scope = 'all' }) {
  const pool = requirePool();
  const { rows } = await pool.query(
    `SELECT *
     FROM ai_recommendations_history
     WHERE request_type = $1
       AND status = 'succeeded'
       AND input_payload->>'scope' = $2
     ORDER BY created_at DESC
     LIMIT 1`,
    [requestType, scope],
  );

  return rows[0] ? formatHistoryRow(rows[0]) : null;
}

async function saveHistoryRecord({
  userId,
  requestType,
  inputPayload,
  responseData = null,
  source = null,
  modelName = null,
  provider = null,
  promptVersion = null,
  modelVersion = null,
  latencyMs = null,
  guardrailTriggered = false,
  status = 'succeeded',
  errorCode = null,
  isValid = true,
}) {
  const pool = requirePool();
  const isTerminal = status === 'succeeded' || status === 'failed';

  const { rows } = await pool.query(
    `INSERT INTO ai_recommendations_history (
       user_id,
       request_type,
       input_payload,
       response_data,
       source,
       model_name,
       provider,
       prompt_version,
       model_version,
       latency_ms,
       guardrail_triggered,
       status,
       error_code,
       completed_at,
       is_valid
     )
     VALUES (
       $1, $2, $3::jsonb, $4::jsonb, $5, $6, $7, $8, $9, $10, $11, $12, $13,
       CASE WHEN $14::boolean THEN NOW() ELSE NULL END,
       $15
     )
     RETURNING *`,
    [
      userId,
      requestType,
      JSON.stringify(inputPayload || {}),
      responseData === null ? null : JSON.stringify(responseData),
      source,
      modelName,
      provider,
      promptVersion,
      modelVersion,
      latencyMs,
      Boolean(guardrailTriggered),
      status,
      errorCode,
      isTerminal,
      Boolean(isValid),
    ],
  );

  return formatHistoryRow(rows[0]);
}

async function listHistory({
  page = 1,
  limit = 20,
  startDate,
  endDate,
  requestType,
  status,
  sort = 'created_at:desc',
} = {}) {
  const pool = requirePool();
  const conditions = [];
  const params = [];

  if (startDate) {
    params.push(witaStartOfDayIso(startDate));
    conditions.push(`created_at >= $${params.length}::timestamptz`);
  }

  if (endDate) {
    params.push(witaEndExclusiveIso(endDate));
    conditions.push(`created_at < $${params.length}::timestamptz`);
  }

  if (requestType) {
    params.push(requestType);
    conditions.push(`request_type = $${params.length}`);
  }

  if (status) {
    params.push(status);
    conditions.push(`status = $${params.length}`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const orderBy = AI_HISTORY_ORDER_BY_MAP[sort] || AI_HISTORY_ORDER_BY_MAP['created_at:desc'];

  const countResult = await pool.query(
    `SELECT COUNT(*)::int AS total
     FROM ai_recommendations_history
     ${whereClause}`,
    params,
  );
  const total = countResult.rows[0]?.total ?? 0;

  const offset = (page - 1) * limit;
  const listParams = [...params, limit, offset];
  const limitParam = `$${params.length + 1}`;
  const offsetParam = `$${params.length + 2}`;

  const { rows } = await pool.query(
    `SELECT *
     FROM ai_recommendations_history
     ${whereClause}
     ORDER BY ${orderBy}
     LIMIT ${limitParam} OFFSET ${offsetParam}`,
    listParams,
  );

  return {
    items: rows.map(formatHistoryRow),
    total,
  };
}

async function findJobById(jobId) {
  const pool = requirePool();
  const { rows } = await pool.query(
    `SELECT
       id,
       user_id,
       request_type,
       status,
       response_data,
       error_code,
       completed_at,
       created_at
     FROM ai_recommendations_history
     WHERE id = $1
     LIMIT 1`,
    [jobId],
  );

  const row = rows[0];
  if (!row) {
    return null;
  }

  const progress =
    row.status === 'succeeded' || row.status === 'failed'
      ? 100
      : row.status === 'processing'
        ? 50
        : 0;

  return {
    job_id: row.id,
    user_id: row.user_id,
    request_type: row.request_type,
    state: row.status,
    progress,
    result: row.status === 'succeeded' ? row.response_data : null,
    error_code: row.error_code,
    completed_at: row.completed_at,
  };
}

async function createOcrJob({ userId, receiptHash, storagePath, mimeType, fileSizeBytes }) {
  const pool = requirePool();
  const client = await pool.connect();

  let historyRow;
  let receiptRow;

  try {
    await client.query('BEGIN');

    const inputPayload = {
      receipt_hash: receiptHash,
      storage_path: storagePath,
      mime_type: mimeType,
      file_size_bytes: fileSizeBytes,
    };

    const historyResult = await client.query(
      `INSERT INTO ai_recommendations_history (
         user_id,
         request_type,
         input_payload,
         status,
         is_valid
       )
       VALUES ($1, 'ocr', $2::jsonb, 'processing', true)
       RETURNING id, status, created_at`,
      [userId, JSON.stringify(inputPayload)],
    );
    historyRow = historyResult.rows[0];

    const receiptResult = await client.query(
      `INSERT INTO receipt_uploads (
         job_id,
         receipt_hash,
         storage_path,
         mime_type,
         file_size_bytes,
         status,
         uploaded_by
       )
       VALUES ($1, $2, $3, $4, $5, 'processing', $6)
       RETURNING id, job_id, receipt_hash, storage_path, mime_type, file_size_bytes, status, created_at`,
      [historyRow.id, receiptHash, storagePath, mimeType, fileSizeBytes, userId],
    );
    receiptRow = receiptResult.rows[0];

    await client.query(
      `UPDATE ai_recommendations_history
       SET input_payload = input_payload || jsonb_build_object('receipt_id', $2::text)
       WHERE id = $1`,
      [historyRow.id, receiptRow.id],
    );

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    if (err?.code === '23505') {
      throw new ConflictError('Foto struk yang sama sudah pernah diunggah sebelumnya', {
        code: 'DUPLICATE_RECEIPT',
      });
    }
    throw err;
  } finally {
    client.release();
  }

  const { rows: knownRows } = await pool.query(
    `SELECT id, name, base_unit
     FROM ingredients
     WHERE is_active = true
     ORDER BY LOWER(name) ASC, id ASC`,
  );

  return {
    job_id: historyRow.id,
    receipt_id: receiptRow.id,
    state: receiptRow.status,
    known_ingredients: knownRows.map((row) => ({
      id: row.id,
      name: row.name,
      base_unit: row.base_unit,
    })),
  };
}

async function completeOcrJob({
  jobId,
  receiptId,
  status,
  responseData = null,
  errorCode = null,
  source = 'ai_model',
  modelName = null,
  provider = null,
  promptVersion = null,
  modelVersion = null,
  latencyMs = null,
}) {
  const pool = requirePool();
  const client = await pool.connect();

  const normalizedLatency =
    latencyMs === null || latencyMs === undefined ? null : Math.max(0, Math.round(Number(latencyMs)));
  const effectiveSource = status === 'succeeded' ? source : null;

  try {
    await client.query('BEGIN');

    const historyRes = await client.query(
      `UPDATE ai_recommendations_history
       SET status = $2,
           response_data = $3::jsonb,
           error_code = $4,
           source = $5,
           model_name = $6,
           provider = $7,
           prompt_version = $8,
           model_version = $9,
           latency_ms = $10,
           completed_at = NOW()
       WHERE id = $1
         AND status IN ('queued', 'processing')`,
      [
        jobId,
        status,
        responseData === null ? null : JSON.stringify(responseData),
        truncateNullable(errorCode, 64),
        effectiveSource,
        truncateNullable(modelName, 100),
        truncateNullable(provider, 50),
        truncateNullable(promptVersion, 30),
        truncateNullable(modelVersion, 50),
        normalizedLatency,
      ],
    );

    const receiptRes = await client.query(
      `UPDATE receipt_uploads
       SET status = $2
       WHERE id = $1
         AND status IN ('queued', 'processing')`,
      [receiptId, status],
    );

    await client.query('COMMIT');
    return {
      updated: (historyRes.rowCount || 0) > 0 || (receiptRes.rowCount || 0) > 0,
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

function assertReceiptConfirmable(receipt, { userId = null, userRole = 'owner' } = {}) {
  if (!receipt) {
    throw new NotFoundError('Data struk tidak ditemukan', {
      code: 'RECEIPT_NOT_FOUND',
    });
  }

  if (userRole !== 'owner' && userId && receipt.uploaded_by && receipt.uploaded_by !== userId) {
    throw new AuthorizationError(
      'Anda tidak memiliki akses untuk mengonfirmasi struk milik pengguna lain',
      { code: 'FORBIDDEN' },
    );
  }

  if (receipt.status === 'failed') {
    throw new UnprocessableEntityError(
      'Struk gagal dibaca dan tidak dapat dikonfirmasi; silakan unggah ulang foto yang jelas',
      { code: 'RECEIPT_NOT_CONFIRMABLE' },
    );
  }

  if (receipt.status !== 'succeeded') {
    throw new UnprocessableEntityError(
      'Struk masih sedang diproses OCR dan belum siap dikonfirmasi; tunggu hingga pembacaan selesai',
      { code: 'RECEIPT_NOT_CONFIRMABLE' },
    );
  }
}

async function confirmOcrReceipt({
  receiptId,
  recordedAt = null,
  notes = null,
  items,
  userId,
  userRole = 'owner',
}) {
  const pool = requirePool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const { rows: receiptRows } = await client.query(
      `SELECT id, job_id, status, uploaded_by
       FROM receipt_uploads
       WHERE id = $1
       FOR UPDATE`,
      [receiptId],
    );

    const receipt = receiptRows[0];
    assertReceiptConfirmable(receipt, { userId, userRole });

    const { rows: existingConfirmRows } = await client.query(
      `SELECT 1
       FROM stock_mutations
       WHERE reference_type = 'receipt_upload'
         AND reference_id = $1
       LIMIT 1`,
      [receipt.id],
    );

    if (existingConfirmRows.length > 0) {
      throw new ConflictError('Hasil OCR struk ini sudah pernah dikonfirmasi sebelumnya', {
        code: 'RECEIPT_ALREADY_CONFIRMED',
      });
    }

    const uniqueIngredientIds = [...new Set(items.map((item) => item.ingredient_id))];
    const { rows: ingredientRows } = await client.query(
      `SELECT id, name, base_unit, shelf_life_days, is_active
       FROM ingredients
       WHERE id = ANY($1::uuid[])`,
      [uniqueIngredientIds],
    );

    const ingredientById = new Map(ingredientRows.map((row) => [row.id, row]));
    const effectiveRecordedAt = recordedAt ? new Date(recordedAt) : new Date();
    const preparedItems = [];
    let totalExpenseCents = 0n;

    for (const item of items) {
      const ingredient = ingredientById.get(item.ingredient_id);
      if (!ingredient) {
        throw new NotFoundError('Salah satu bahan baku pada konfirmasi OCR tidak ditemukan', {
          code: 'INGREDIENT_NOT_FOUND',
        });
      }

      if (!ingredient.is_active) {
        throw new ConflictError(
          `Bahan baku ${ingredient.name} sudah dinonaktifkan dan tidak dapat ditambahkan`,
          { code: 'INGREDIENT_INACTIVE' },
        );
      }

      const qtyMilli = toMilliUnits(item.qty);
      if (qtyMilli <= 0) {
        throw new InvariantError('Kuantitas bahan baku harus lebih besar dari 0', {
          code: 'VALIDATION_ERROR',
        });
      }

      const unitCostCents = toCents(item.unit_cost);
      const lineExpenseCents = computeLineExpenseCents(qtyMilli, unitCostCents);
      totalExpenseCents += lineExpenseCents;
      assertValidOcrTotalCents(totalExpenseCents);

      preparedItems.push({
        batchId: crypto.randomUUID(),
        ingredientId: ingredient.id,
        ingredientName: ingredient.name,
        qty: fromMilliUnits(qtyMilli),
        unitCost: formatCents(unitCostCents),
        receivedAt: effectiveRecordedAt.toISOString(),
        expiredAt: computeExpiredAt(effectiveRecordedAt, ingredient.shelf_life_days).toISOString(),
      });
    }

    await client.query(
      `INSERT INTO stock_batches (
         id,
         ingredient_id,
         initial_qty,
         remaining_qty,
         unit_cost,
         received_at,
         expired_at,
         created_by
       )
       SELECT
         u.batch_id,
         u.ingredient_id,
         u.qty,
         u.qty,
         u.unit_cost,
         u.received_at,
         u.expired_at,
         $7::uuid
       FROM UNNEST(
         $1::uuid[],
         $2::uuid[],
         $3::numeric[],
         $4::numeric[],
         $5::timestamptz[],
         $6::timestamptz[]
       ) AS u(batch_id, ingredient_id, qty, unit_cost, received_at, expired_at)`,
      [
        preparedItems.map((item) => item.batchId),
        preparedItems.map((item) => item.ingredientId),
        preparedItems.map((item) => item.qty),
        preparedItems.map((item) => item.unitCost),
        preparedItems.map((item) => item.receivedAt),
        preparedItems.map((item) => item.expiredAt),
        userId,
      ],
    );

    await client.query(
      `INSERT INTO stock_mutations (
         ingredient_id,
         batch_id,
         type,
         qty,
         source,
         reference_type,
         reference_id,
         notes,
         created_by
       )
       SELECT
         u.ingredient_id,
         u.batch_id,
         'in',
         u.qty,
         'ocr',
         'receipt_upload',
         $4::uuid,
         $5::text,
         $6::uuid
       FROM UNNEST($1::uuid[], $2::uuid[], $3::numeric[]) AS u(ingredient_id, batch_id, qty)`,
      [
        preparedItems.map((item) => item.ingredientId),
        preparedItems.map((item) => item.batchId),
        preparedItems.map((item) => item.qty),
        receipt.id,
        notes,
        userId,
      ],
    );

    const totalExpenseFormatted = formatCents(totalExpenseCents);
    if (totalExpenseCents > 0n) {
      await client.query(
        `INSERT INTO financial_records (
           type,
           category,
           amount,
           description,
           source,
           reference_type,
           reference_id,
           recorded_at,
           created_by
         )
         VALUES ('expense', $1, $2, $3, 'ocr', 'receipt_upload', $4, $5, $6)`,
        [
          OCR_FINANCE_CATEGORY,
          totalExpenseFormatted,
          buildOcrFinanceDescription(preparedItems, notes),
          receipt.id,
          effectiveRecordedAt.toISOString(),
          userId,
        ],
      );
    }

    await client.query(
      `UPDATE receipt_uploads
       SET status = 'succeeded'
       WHERE id = $1`,
      [receipt.id],
    );

    await invalidateAiSmartCache(client);

    await client.query('COMMIT');

    return {
      receipt_id: receipt.id,
      batches_created: preparedItems.length,
      total_expense: totalExpenseFormatted,
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

function roundTo(value, decimals = 2) {
  const factor = 10 ** decimals;
  return Math.round((Number(value) || 0) * factor) / factor;
}

function safeDeltaPct(currentValue, baselineAvg) {
  if (!Number.isFinite(baselineAvg) || baselineAvg === 0) {
    return null;
  }
  return roundTo(((currentValue - baselineAvg) / Math.abs(baselineAvg)) * 100, 2);
}

async function getFinanceXaiContext({ targetDate }) {
  const pool = requirePool();
  const dayStartIso = witaStartOfDayIso(targetDate);
  const dayEndExclusiveIso = witaEndExclusiveIso(targetDate);
  const windowStart = addCalendarDays(targetDate, -7);
  const windowEnd = addCalendarDays(targetDate, -1);
  const baselineStartIso = witaStartOfDayIso(windowStart);
  const baselineEndExclusiveIso = witaEndExclusiveIso(windowEnd);

  const [categoryResult, paymentResult, baselineResult] = await Promise.all([
    pool.query(
      `SELECT
         type,
         category,
         COUNT(*)::int AS tx_count,
         COALESCE(SUM(amount), 0) AS total_amount
       FROM financial_records
       WHERE recorded_at >= $1::timestamptz
         AND recorded_at < $2::timestamptz
       GROUP BY type, category
       ORDER BY total_amount DESC, category ASC`,
      [dayStartIso, dayEndExclusiveIso],
    ),
    pool.query(
      `SELECT
         type,
         COALESCE(NULLIF(TRIM(payment_method), ''), 'Lainnya') AS payment_method,
         COUNT(*)::int AS tx_count,
         COALESCE(SUM(amount), 0) AS total_amount
       FROM financial_records
       WHERE recorded_at >= $1::timestamptz
         AND recorded_at < $2::timestamptz
       GROUP BY type, COALESCE(NULLIF(TRIM(payment_method), ''), 'Lainnya')
       ORDER BY total_amount DESC, payment_method ASC`,
      [dayStartIso, dayEndExclusiveIso],
    ),
    pool.query(
      `SELECT
         TO_CHAR((recorded_at AT TIME ZONE $1)::date, 'YYYY-MM-DD') AS wita_date,
         COALESCE(SUM(amount) FILTER (WHERE type = 'income'), 0) AS daily_income,
         COALESCE(SUM(amount) FILTER (WHERE type = 'expense'), 0) AS daily_expense
       FROM financial_records
       WHERE recorded_at >= $2::timestamptz
         AND recorded_at < $3::timestamptz
       GROUP BY (recorded_at AT TIME ZONE $1)::date
       ORDER BY wita_date ASC`,
      [env.businessTimezone, baselineStartIso, baselineEndExclusiveIso],
    ),
  ]);

  let totalIncome = 0;
  let totalExpense = 0;
  let incomeTxCount = 0;
  let expenseTxCount = 0;

  for (const row of categoryResult.rows) {
    const amount = Number(row.total_amount) || 0;
    const count = Number(row.tx_count) || 0;
    if (row.type === 'income') {
      totalIncome += amount;
      incomeTxCount += count;
    } else {
      totalExpense += amount;
      expenseTxCount += count;
    }
  }

  const mapCategories = (typeFilter, totalForType) =>
    categoryResult.rows
      .filter((row) => row.type === typeFilter)
      .map((row) => {
        const amount = roundTo(row.total_amount, 2);
        return {
          category: row.category,
          amount,
          tx_count: Number(row.tx_count) || 0,
          share_pct: totalForType > 0 ? roundTo((amount / totalForType) * 100, 1) : 0,
        };
      });

  const byPaymentMethod = paymentResult.rows.map((row) => {
    const amount = roundTo(row.total_amount, 2);
    const totalForType = row.type === 'income' ? totalIncome : totalExpense;
    return {
      payment_method: row.payment_method,
      type: row.type,
      amount,
      tx_count: Number(row.tx_count) || 0,
      share_pct: totalForType > 0 ? roundTo((amount / totalForType) * 100, 1) : 0,
    };
  });

  const activeDaysCount = baselineResult.rows.length;
  const baselineIncomeSum = baselineResult.rows.reduce(
    (sum, row) => sum + (Number(row.daily_income) || 0),
    0,
  );
  const baselineExpenseSum = baselineResult.rows.reduce(
    (sum, row) => sum + (Number(row.daily_expense) || 0),
    0,
  );

  const avgDailyIncome = activeDaysCount > 0 ? roundTo(baselineIncomeSum / activeDaysCount, 2) : 0;
  const avgDailyExpense = activeDaysCount > 0 ? roundTo(baselineExpenseSum / activeDaysCount, 2) : 0;
  const avgDailyNet = roundTo(avgDailyIncome - avgDailyExpense, 2);
  const roundedIncome = roundTo(totalIncome, 2);
  const roundedExpense = roundTo(totalExpense, 2);
  const netCashflow = roundTo(roundedIncome - roundedExpense, 2);

  return {
    target_date: targetDate,
    timezone: env.businessTimezone,
    daily_summary: {
      total_income: roundedIncome,
      total_expense: roundedExpense,
      net_cashflow: netCashflow,
      income_tx_count: incomeTxCount,
      expense_tx_count: expenseTxCount,
      avg_income_per_tx: incomeTxCount > 0 ? roundTo(roundedIncome / incomeTxCount, 2) : 0,
      avg_expense_per_tx: expenseTxCount > 0 ? roundTo(roundedExpense / expenseTxCount, 2) : 0,
      income_by_category: mapCategories('income', roundedIncome),
      expense_by_category: mapCategories('expense', roundedExpense),
      by_payment_method: byPaymentMethod,
    },
    baseline_7d: {
      window_start: windowStart,
      window_end: windowEnd,
      active_days_count: activeDaysCount,
      avg_daily_income: avgDailyIncome,
      avg_daily_expense: avgDailyExpense,
      avg_daily_net_cashflow: avgDailyNet,
      income_delta_pct: activeDaysCount > 0 ? safeDeltaPct(roundedIncome, avgDailyIncome) : null,
      expense_delta_pct: activeDaysCount > 0 ? safeDeltaPct(roundedExpense, avgDailyExpense) : null,
      net_delta_pct: activeDaysCount > 0 ? safeDeltaPct(netCashflow, avgDailyNet) : null,
    },
  };
}

module.exports = {
  getPredictionIngredientsContext,
  getXaiOperationalContext,
  getFinanceXaiContext,
  findValidCache,
  findLatestSucceeded,
  saveHistoryRecord,
  listHistory,
  findJobById,
  createOcrJob,
  completeOcrJob,
  assertReceiptConfirmable,
  confirmOcrReceipt,
  OCR_FINANCE_CATEGORY,
  MAX_OCR_FINANCE_AMOUNT_CENTS,
  toCents,
  computeLineExpenseCents,
  assertValidOcrTotalCents,
  formatCents,
};
