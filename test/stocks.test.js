process.env.LOG_LEVEL = 'silent';
process.env.JWT_ACCESS_SECRET = 'test-access-secret-minimum-32-characters-long-123456';
process.env.JWT_REFRESH_SECRET = 'test-refresh-secret-minimum-32-characters-long-123456';

const crypto = require('node:crypto');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { createApp } = require('../src/app');
const { ConflictError, NotFoundError } = require('../src/exceptions');
const { createAuthenticate } = require('../src/middlewares/auth');
const { createIdempotencyMiddleware } = require('../src/middlewares/idempotency');
const { signAccessToken } = require('../src/utils/jwt');
const {
  formatDecimal,
  formatMoney,
  fromMilliUnits,
  normalizeQuantity,
  toMilliUnits,
} = require('../src/utils/units');
const {
  computeExpiredAt,
  getBatchExpiryInfo,
  getWitaDateString,
  witaEndExclusiveIso,
  witaStartOfDayIso,
} = require('../src/utils/expiry');

const OWNER_ID = '11111111-1111-4111-8111-111111111111';
const STAFF_ID = '22222222-2222-4222-8222-222222222222';
const KENTANG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const FIXED_NOW = new Date('2026-12-06T02:00:00+08:00');

function createInMemoryIdempotencyStore() {
  const records = new Map();

  return {
    async claim({ userId, key, endpoint, requestHash }) {
      const compositeKey = `${userId}:${key}`;
      const existing = records.get(compositeKey);
      if (existing) {
        return { claimed: false, existing: { ...existing } };
      }

      records.set(compositeKey, {
        endpoint,
        request_hash: requestHash,
        status: 'processing',
        response_status: null,
        response_body: null,
      });
      return { claimed: true, existing: null };
    },
    async complete({ userId, key, responseStatus, responseBody }) {
      const existing = records.get(`${userId}:${key}`);
      if (existing) {
        existing.status = 'completed';
        existing.response_status = responseStatus;
        existing.response_body = responseBody;
      }
    },
    async release({ userId, key }) {
      const compositeKey = `${userId}:${key}`;
      const existing = records.get(compositeKey);
      if (existing && existing.status === 'processing') {
        records.delete(compositeKey);
      }
    },
  };
}

function createFakeStockRepository({ now = FIXED_NOW } = {}) {
  const ingredients = [
    {
      id: KENTANG_ID,
      name: 'Kentang',
      base_unit: 'kg',
      shelf_life_days: 7,
      is_active: true,
    },
  ];
  const batches = [];
  const mutations = [];
  let aiCacheInvalidations = 0;

  return {
    batches,
    mutations,
    getAiCacheInvalidations: () => aiCacheInvalidations,
    async listBatches({
      page = 1,
      limit = 20,
      ingredientId,
      expiryStatus,
      includeEmpty = false,
      sort = 'received_at:asc',
    } = {}) {
      let result = batches
        .filter((b) => (includeEmpty ? true : toMilliUnits(b.remaining_qty) > 0))
        .filter((b) => (!ingredientId ? true : b.ingredient_id === ingredientId))
        .map((b) => {
          const info = getBatchExpiryInfo({
            receivedAt: b.received_at,
            expiredAt: b.expired_at,
            now,
          });
          return {
            ...b,
            remaining_days: info.remaining_days,
            expiry_status: info.expiry_status,
          };
        });

      if (expiryStatus) {
        result = result.filter((b) => b.expiry_status === expiryStatus);
      }

      if (sort === 'received_at:desc') {
        result.sort((a, b) => new Date(b.received_at) - new Date(a.received_at));
      } else if (sort === 'expired_at:asc') {
        result.sort((a, b) => new Date(a.expired_at) - new Date(b.expired_at));
      } else if (sort === 'expired_at:desc') {
        result.sort((a, b) => new Date(b.expired_at) - new Date(a.expired_at));
      } else {
        result.sort((a, b) => new Date(a.received_at) - new Date(b.received_at));
      }

      const total = result.length;
      const offset = (page - 1) * limit;
      return { batches: result.slice(offset, offset + limit), total };
    },
    async listMutations({ page = 1, limit = 20, ingredientId, type, source } = {}) {
      let result = [...mutations];
      if (ingredientId) {
        result = result.filter((m) => m.ingredient_id === ingredientId);
      }
      if (type) {
        result = result.filter((m) => m.type === type);
      }
      if (source) {
        result = result.filter((m) => m.source === source);
      }
      result.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));

      const total = result.length;
      const offset = (page - 1) * limit;
      return { mutations: result.slice(offset, offset + limit), total };
    },
    async findMutationById(id) {
      return mutations.find((m) => m.id === id) || null;
    },
    async recordManualMutation({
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
      const ingredient = ingredients.find((item) => item.id === ingredientId);
      if (!ingredient) {
        throw new NotFoundError('Bahan baku tidak ditemukan', {
          code: 'INGREDIENT_NOT_FOUND',
        });
      }

      const { milliUnits, normalizedQty } = normalizeQuantity(qty, ingredient.base_unit, inputUnit);
      const createdMutations = [];

      if (type === 'in') {
        const effectiveReceived = receivedAt ? new Date(receivedAt) : now;
        const effectiveExpired = expiredAt
          ? new Date(expiredAt)
          : computeExpiredAt(effectiveReceived, ingredient.shelf_life_days);

        const batch = {
          id: crypto.randomUUID(),
          ingredient_id: ingredient.id,
          ingredient_name: ingredient.name,
          base_unit: ingredient.base_unit,
          initial_qty: normalizedQty,
          remaining_qty: normalizedQty,
          unit_cost: formatMoney(unitCost),
          received_at: effectiveReceived.toISOString(),
          expired_at: effectiveExpired.toISOString(),
        };
        batches.push(batch);

        const mutation = {
          id: crypto.randomUUID(),
          ingredient_id: ingredient.id,
          ingredient_name: ingredient.name,
          batch_id: batch.id,
          type: 'in',
          qty: normalizedQty,
          source: 'manual',
          reference_type: null,
          reference_id: null,
          notes,
          created_by: userId,
          created_by_name: actorName,
          created_at: new Date().toISOString(),
        };
        mutations.push(mutation);
        createdMutations.push(mutation);
      } else {
        const candidates = batches
          .filter((b) => b.ingredient_id === ingredient.id && toMilliUnits(b.remaining_qty) > 0)
          .filter((b) => (type === 'used' ? new Date(b.expired_at) > now : true))
          .filter((b) => (batchId ? b.id === batchId : true))
          .sort((a, b) => new Date(a.received_at) - new Date(b.received_at));

        const availableMilli = candidates.reduce(
          (sum, batch) => sum + toMilliUnits(batch.remaining_qty),
          0,
        );

        if (availableMilli < milliUnits) {
          throw new ConflictError(
            `Stok untuk ${ingredient.name} tidak mencukupi (tersedia ${fromMilliUnits(availableMilli)} ${ingredient.base_unit})`,
            { code: 'INSUFFICIENT_STOCK' },
          );
        }

        let remainingToDeduct = milliUnits;
        for (const batch of candidates) {
          if (remainingToDeduct <= 0) break;
          const batchMilli = toMilliUnits(batch.remaining_qty);
          const deductMilli = Math.min(batchMilli, remainingToDeduct);
          batch.remaining_qty = fromMilliUnits(batchMilli - deductMilli);
          remainingToDeduct -= deductMilli;

          const mutation = {
            id: crypto.randomUUID(),
            ingredient_id: ingredient.id,
            ingredient_name: ingredient.name,
            batch_id: batch.id,
            type,
            qty: fromMilliUnits(deductMilli),
            source: 'manual',
            reference_type: null,
            reference_id: null,
            notes,
            created_by: userId,
            created_by_name: actorName,
            created_at: new Date().toISOString(),
          };
          mutations.push(mutation);
          createdMutations.push(mutation);
        }
      }

      aiCacheInvalidations += 1;
      const totalMilli = batches
        .filter((b) => b.ingredient_id === ingredient.id)
        .reduce((sum, b) => sum + toMilliUnits(b.remaining_qty), 0);

      return {
        ingredient_id: ingredient.id,
        new_total_stock: formatDecimal(fromMilliUnits(totalMilli), 3),
        mutations: createdMutations,
      };
    },
  };
}

function createTestContext() {
  const users = [
    {
      id: OWNER_ID,
      username: 'yulia',
      email: 'yulia@lapaksteak.example.com',
      full_name: 'Yulia Agustin',
      role: 'owner',
      is_active: true,
    },
    {
      id: STAFF_ID,
      username: 'budi',
      email: null,
      full_name: 'Budi Santoso',
      role: 'staff',
      is_active: true,
    },
  ];

  const stockRepo = createFakeStockRepository();
  const authenticateMiddleware = createAuthenticate({
    findUserById: async (id) => users.find((u) => u.id === id) || null,
  });
  const idempotencyMiddleware = createIdempotencyMiddleware({
    store: createInMemoryIdempotencyStore(),
  });

  const app = createApp({
    stockRepository: stockRepo,
    authenticateMiddleware,
    idempotencyMiddleware,
  });

  return {
    app,
    stockRepo,
    ownerToken: signAccessToken(users[0]).token,
    staffToken: signAccessToken(users[1]).token,
  };
}

describe('Units & Expiry Utilities (Phase G)', () => {
  it('units.js computes exact milli-units without floating-point drift and normalizes g->kg & ml->liter', () => {
    assert.equal(fromMilliUnits(toMilliUnits('2.0') - toMilliUnits('0.3')), '1.700');
    assert.equal(formatMoney(18500), '18500.00');

    const gramsToKg = normalizeQuantity(3000, 'kg', 'g');
    assert.deepEqual(gramsToKg, {
      milliUnits: 3000,
      normalizedQty: '3.000',
      baseUnit: 'kg',
    });

    const mlToLiter = normalizeQuantity(250, 'liter', 'ml');
    assert.equal(mlToLiter.normalizedQty, '0.250');

    assert.throws(
      () => normalizeQuantity(500, 'kg', 'ml'),
      (err) => err.code === 'INVALID_UNIT_CONVERSION' && err.statusCode === 400,
    );

    assert.throws(
      () => normalizeQuantity(0.0001, 'kg'),
      (err) => err.code === 'VALIDATION_ERROR' && err.statusCode === 400,
    );
  });

  it('expiry.js calculates WITA calendar boundaries and accurate SAFE / WARNING / EXPIRED statuses', () => {
    assert.equal(getWitaDateString(new Date('2026-12-05T18:00:00.000Z')), '2026-12-06');
    assert.equal(witaStartOfDayIso('2026-12-06'), '2026-12-06T00:00:00+08:00');
    assert.equal(witaEndExclusiveIso('2026-12-06'), '2026-12-07T00:00:00+08:00');

    const expired = getBatchExpiryInfo({
      receivedAt: '2026-11-28T08:00:00+08:00',
      expiredAt: '2026-12-03T08:00:00+08:00',
      now: FIXED_NOW,
    });
    assert.equal(expired.expiry_status, 'EXPIRED');
    assert.ok(expired.remaining_days <= 0);

    const warning = getBatchExpiryInfo({
      receivedAt: '2026-12-02T08:00:00+08:00',
      expiredAt: '2026-12-07T08:00:00+08:00',
      now: FIXED_NOW,
    });
    assert.equal(warning.expiry_status, 'WARNING');

    const freshShortLife = getBatchExpiryInfo({
      receivedAt: '2026-12-06T01:00:00+08:00',
      expiredAt: '2026-12-08T01:00:00+08:00',
      now: FIXED_NOW,
    });
    assert.equal(freshShortLife.expiry_status, 'SAFE');

    const lateShortLife = getBatchExpiryInfo({
      receivedAt: '2026-12-04T08:00:00+08:00',
      expiredAt: '2026-12-06T08:00:00+08:00',
      now: FIXED_NOW,
    });
    assert.equal(lateShortLife.expiry_status, 'WARNING');
  });
});

describe('Stocks & FIFO Endpoints (Phase G)', () => {
  it('RBAC (Variasi 1B): blocks unauthenticated (401) and allows staff operational access on stock endpoints', async () => {
    const { app, staffToken } = createTestContext();

    const unauthRes = await request(app).get('/api/v1/stocks/batches');
    assert.equal(unauthRes.statusCode, 401);
    assert.equal(unauthRes.body.code, 'UNAUTHORIZED');

    const batchesRes = await request(app)
      .get('/api/v1/stocks/batches')
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(batchesRes.statusCode, 200);

    const mutationsRes = await request(app)
      .get('/api/v1/stocks/mutations')
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(mutationsRes.statusCode, 200);

    const createRes = await request(app)
      .post('/api/v1/stocks/mutations')
      .set('Authorization', `Bearer ${staffToken}`)
      .set('Idempotency-Key', '22222222-2222-4222-8222-222222222201')
      .send({ ingredient_id: KENTANG_ID, type: 'in', qty: 5 });
    assert.equal(createRes.statusCode, 201);
  });

  it('SEC-01 & Validation: rejects SQLi sort, impossible calendar dates, inverted ranges, and invalid mutation fields', async () => {
    const { app, ownerToken } = createTestContext();

    const sqliBatchSort = await request(app)
      .get('/api/v1/stocks/batches?sort=received_at;DROP%20TABLE%20users;--')
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(sqliBatchSort.statusCode, 400);
    assert.equal(sqliBatchSort.body.code, 'VALIDATION_ERROR');

    const fakeDate = await request(app)
      .get('/api/v1/stocks/mutations?start_date=2026-02-30')
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(fakeDate.statusCode, 400);
    assert.equal(fakeDate.body.code, 'VALIDATION_ERROR');

    const invertedRange = await request(app)
      .get('/api/v1/stocks/mutations?start_date=2026-12-10&end_date=2026-12-05')
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(invertedRange.statusCode, 400);
    assert.equal(invertedRange.body.code, 'VALIDATION_ERROR');

    const batchIdOnUsed = await request(app)
      .post('/api/v1/stocks/mutations')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', '22222222-2222-4222-8222-222222222299')
      .send({
        ingredient_id: KENTANG_ID,
        type: 'used',
        qty: 1,
        batch_id: '33333333-3333-4333-8333-333333333333',
      });
    assert.equal(batchIdOnUsed.statusCode, 400);
    assert.equal(batchIdOnUsed.body.code, 'VALIDATION_ERROR');

    const badExpiry = await request(app)
      .post('/api/v1/stocks/mutations')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', '22222222-2222-4222-8222-222222222298')
      .send({
        ingredient_id: KENTANG_ID,
        type: 'in',
        qty: 2,
        received_at: '2026-12-06T08:00:00+08:00',
        expired_at: '2026-12-05T08:00:00+08:00',
      });
    assert.equal(badExpiry.statusCode, 400);
    assert.equal(badExpiry.body.code, 'VALIDATION_ERROR');
  });

  it('STOK-01..04 & DASH-01: enforces FIFO deduction, EXPIRED block on used, wasted on EXPIRED, unit conversion, and idempotency replay', async () => {
    const { app, stockRepo, ownerToken } = createTestContext();

    const batch1 = await request(app)
      .post('/api/v1/stocks/mutations')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', '22222222-2222-4222-8222-222222222201')
      .send({
        ingredient_id: KENTANG_ID,
        type: 'in',
        qty: 10,
        unit_cost: 18000,
        received_at: '2026-12-02T08:00:00+08:00',
        expired_at: '2026-12-07T08:00:00+08:00',
      });
    assert.equal(batch1.statusCode, 201);
    assert.equal(batch1.body.data.new_total_stock, '10.000');
    const warningBatchId = batch1.body.data.mutations[0].batch_id;

    const batch2 = await request(app)
      .post('/api/v1/stocks/mutations')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', '22222222-2222-4222-8222-222222222202')
      .send({
        ingredient_id: KENTANG_ID,
        type: 'in',
        qty: 5,
        unit_cost: 19000,
        received_at: '2026-12-06T00:30:00+08:00',
        expired_at: '2026-12-13T00:30:00+08:00',
      });
    assert.equal(batch2.statusCode, 201);
    assert.equal(batch2.body.data.new_total_stock, '15.000');

    const batch3 = await request(app)
      .post('/api/v1/stocks/mutations')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', '22222222-2222-4222-8222-222222222203')
      .send({
        ingredient_id: KENTANG_ID,
        type: 'in',
        qty: 2,
        unit_cost: 17000,
        received_at: '2026-11-28T08:00:00+08:00',
        expired_at: '2026-12-03T08:00:00+08:00',
      });
    assert.equal(batch3.statusCode, 201);
    assert.equal(batch3.body.data.new_total_stock, '17.000');
    const expiredBatchId = batch3.body.data.mutations[0].batch_id;

    const listBatches = await request(app)
      .get(`/api/v1/stocks/batches?ingredient_id=${KENTANG_ID}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(listBatches.statusCode, 200);
    assert.deepEqual(
      listBatches.body.data.map((b) => b.expiry_status),
      ['EXPIRED', 'WARNING', 'SAFE'],
    );

    const usedKey = '22222222-2222-4222-8222-222222222204';
    const usedRes = await request(app)
      .post('/api/v1/stocks/mutations')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', usedKey)
      .send({
        ingredient_id: KENTANG_ID,
        type: 'used',
        qty: 3000,
        input_unit: 'g',
      });
    assert.equal(usedRes.statusCode, 201);
    assert.equal(usedRes.body.data.new_total_stock, '14.000');
    assert.equal(usedRes.body.data.mutations[0].qty, '3.000');
    assert.equal(usedRes.body.data.mutations[0].batch_id, warningBatchId);

    const usedReplay = await request(app)
      .post('/api/v1/stocks/mutations')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', usedKey)
      .send({
        ingredient_id: KENTANG_ID,
        type: 'used',
        qty: 3000,
        input_unit: 'g',
      });
    assert.equal(usedReplay.statusCode, 201);
    assert.equal(usedReplay.headers['idempotency-replayed'], 'true');
    assert.equal(usedReplay.body.data.new_total_stock, '14.000');

    const overUsed = await request(app)
      .post('/api/v1/stocks/mutations')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', '22222222-2222-4222-8222-222222222205')
      .send({
        ingredient_id: KENTANG_ID,
        type: 'used',
        qty: 13,
      });
    assert.equal(overUsed.statusCode, 409);
    assert.equal(overUsed.body.code, 'INSUFFICIENT_STOCK');

    const wastedRes = await request(app)
      .post('/api/v1/stocks/mutations')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', '22222222-2222-4222-8222-222222222206')
      .send({
        ingredient_id: KENTANG_ID,
        type: 'wasted',
        qty: 0.5,
      });
    assert.equal(wastedRes.statusCode, 201);
    assert.equal(wastedRes.body.data.new_total_stock, '13.500');
    assert.equal(wastedRes.body.data.mutations[0].batch_id, expiredBatchId);

    const historyRes = await request(app)
      .get(`/api/v1/stocks/mutations?ingredient_id=${KENTANG_ID}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(historyRes.statusCode, 200);
    assert.equal(historyRes.body.meta.total, 5);
    assert.equal(stockRepo.getAiCacheInvalidations(), 5);
  });

  it('computes exact BigInt auto-expense on stock-in with unit_cost and skips null/zero/sub-cent', () => {
    const {
      buildStockInExpenseDescription,
      calculateStockInExpenseAmount,
    } = require('../src/services/stocks/repositories/stockRepository');

    assert.equal(calculateStockInExpenseAmount(5000, 48000), '240000.00');
    assert.equal(calculateStockInExpenseAmount(500, 120000), '60000.00');
    assert.equal(calculateStockInExpenseAmount(333, 10000), '3330.00');
    assert.equal(calculateStockInExpenseAmount(5000, null), null);
    assert.equal(calculateStockInExpenseAmount(5000, ''), null);
    assert.equal(calculateStockInExpenseAmount(5000, 0), null);
    assert.equal(calculateStockInExpenseAmount(1, 1), null);

    assert.throws(
      () => calculateStockInExpenseAmount(9999999000, 9999999999),
      (err) => err && err.statusCode === 400 && err.code === 'VALIDATION_ERROR',
    );

    assert.equal(
      buildStockInExpenseDescription({
        ingredientName: 'Ayam Fillet',
        normalizedQty: '5.000',
        baseUnit: 'kg',
        notes: 'Pasar pagi',
      }),
      'Belanja stok masuk: 5.000 kg Ayam Fillet (Pasar pagi)',
    );
    assert.equal(
      buildStockInExpenseDescription({
        ingredientName: 'Kentang',
        normalizedQty: '2.000',
        baseUnit: 'kg',
        notes: null,
      }),
      'Belanja stok masuk: 2.000 kg Kentang',
    );
  });

  it('AUD-17: GET /api/v1/stocks/mutations/:id returns detail (200), rejects invalid UUID (400), and returns 404 MUTATION_NOT_FOUND', async () => {
    const { app, ownerToken, staffToken } = createTestContext();

    const created = await request(app)
      .post('/api/v1/stocks/mutations')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({ ingredient_id: KENTANG_ID, type: 'in', qty: 3, unit_cost: 16000 });
    assert.equal(created.statusCode, 201);
    const mutationId = created.body.data.mutations[0].id;

    const detail = await request(app)
      .get(`/api/v1/stocks/mutations/${mutationId}`)
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(detail.statusCode, 200);
    assert.equal(detail.body.data.id, mutationId);
    assert.equal(detail.body.data.qty, '3.000');

    const badUuid = await request(app)
      .get('/api/v1/stocks/mutations/bukan-uuid')
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(badUuid.statusCode, 400);
    assert.equal(badUuid.body.code, 'VALIDATION_ERROR');

    const missing = await request(app)
      .get(`/api/v1/stocks/mutations/${crypto.randomUUID()}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.body.code, 'MUTATION_NOT_FOUND');
  });
});