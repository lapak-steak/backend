process.env.LOG_LEVEL = 'silent';
process.env.JWT_ACCESS_SECRET = 'test-access-secret-minimum-32-characters-long-123456';
process.env.JWT_REFRESH_SECRET = 'test-refresh-secret-minimum-32-characters-long-123456';

const crypto = require('node:crypto');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { createApp } = require('../src/app');
const { ConflictError } = require('../src/exceptions');
const { createAuthenticate } = require('../src/middlewares/auth');
const { createIdempotencyMiddleware } = require('../src/middlewares/idempotency');
const { signAccessToken } = require('../src/utils/jwt');
const { formatDecimal, formatMoney } = require('../src/utils/units');
const {
  assertBaseUnitChangeAllowed,
  assertIngredientNotUsedInActiveMenus,
  assertIngredientHasNoActiveStock,
} = require('../src/services/ingredients/repositories/ingredientRepository');

const OWNER_ID = '11111111-1111-4111-8111-111111111111';
const STAFF_ID = '22222222-2222-4222-8222-222222222222';
const KENTANG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const BUNCIS_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';

function createInMemoryIdempotencyStore() {
  const records = new Map();

  return {
    records,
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
      const compositeKey = `${userId}:${key}`;
      const existing = records.get(compositeKey);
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

function createFakeIngredientRepository() {
  const items = [
    {
      id: KENTANG_ID,
      name: 'Kentang',
      category: 'Karbohidrat',
      base_unit: 'kg',
      shelf_life_days: 7,
      min_stock_threshold: '5.000',
      current_stock: '3.000',
      is_low_stock: true,
      storage_location: 'Gudang Kering',
      default_supplier: 'Pasar Mandalika',
      default_unit_cost: '16000.00',
      latest_unit_cost: '16500.00',
      is_active: true,
      updated_at: '2026-12-01T08:00:00.000Z',
    },
    {
      id: BUNCIS_ID,
      name: 'Buncis Segar',
      category: 'Sayuran',
      base_unit: 'kg',
      shelf_life_days: 4,
      min_stock_threshold: '2.000',
      current_stock: '4.500',
      is_low_stock: false,
      storage_location: 'Chiller',
      default_supplier: 'Pasar Mandalika',
      default_unit_cost: '18000.00',
      latest_unit_cost: '18000.00',
      is_active: true,
      updated_at: '2026-12-01T08:05:00.000Z',
    },
  ];

  const batchesByIngredient = {
    [KENTANG_ID]: [
      {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
        ingredient_id: KENTANG_ID,
        ingredient_name: 'Kentang',
        base_unit: 'kg',
        initial_qty: '5.000',
        remaining_qty: '3.000',
        unit_cost: '16500.00',
        received_at: '2026-12-02T00:00:00.000Z',
        expired_at: '2026-12-09T00:00:00.000Z',
        remaining_days: 3,
        expiry_status: 'SAFE',
      },
    ],
  };

  let createCalls = 0;

  return {
    items,
    getCreateCalls: () => createCalls,
    async findAll({
      page = 1,
      limit = 20,
      search,
      category,
      lowStockOnly,
      isActive = true,
      sort = 'name:asc',
    } = {}) {
      let filtered = items.filter((item) => item.is_active === isActive);
      if (search) {
        const keyword = search.toLowerCase();
        filtered = filtered.filter((item) => item.name.toLowerCase().includes(keyword));
      }
      if (category) {
        filtered = filtered.filter(
          (item) => (item.category || '').toLowerCase() === category.toLowerCase(),
        );
      }
      if (lowStockOnly === true) {
        filtered = filtered.filter((item) => item.is_low_stock === true);
      }
      if (sort === 'current_stock:asc') {
        filtered.sort((a, b) => Number(a.current_stock) - Number(b.current_stock));
      } else if (sort === 'current_stock:desc') {
        filtered.sort((a, b) => Number(b.current_stock) - Number(a.current_stock));
      } else if (sort === 'name:desc') {
        filtered.sort((a, b) => b.name.localeCompare(a.name));
      } else {
        filtered.sort((a, b) => a.name.localeCompare(b.name));
      }

      const total = filtered.length;
      const offset = (page - 1) * limit;
      return {
        ingredients: filtered.slice(offset, offset + limit),
        total,
      };
    },
    async findById(id, { includeActiveBatches = false } = {}) {
      const found = items.find((item) => item.id === id);
      if (!found) {
        return null;
      }
      if (!includeActiveBatches) {
        return { ...found };
      }
      return {
        ...found,
        active_batches: batchesByIngredient[id] || [],
      };
    },
    async createIngredient({
      name,
      category = null,
      baseUnit,
      shelfLifeDays,
      minStockThreshold = 0,
      defaultUnitCost = null,
      storageLocation = null,
      defaultSupplier = null,
    }) {
      createCalls += 1;
      const duplicate = items.some((item) => item.name.toLowerCase() === name.toLowerCase());
      if (duplicate) {
        throw new ConflictError('Nama bahan baku sudah terdaftar', {
          code: 'DUPLICATE_INGREDIENT',
        });
      }

      const thresholdStr = formatDecimal(minStockThreshold, 3);
      const created = {
        id: crypto.randomUUID(),
        name,
        category,
        base_unit: baseUnit,
        shelf_life_days: shelfLifeDays,
        min_stock_threshold: thresholdStr,
        current_stock: '0.000',
        is_low_stock: Number(thresholdStr) > 0,
        storage_location: storageLocation,
        default_supplier: defaultSupplier,
        default_unit_cost: formatMoney(defaultUnitCost),
        latest_unit_cost: null,
        is_active: true,
        updated_at: new Date().toISOString(),
      };
      items.push(created);
      return created;
    },
    async updateIngredient({
      id,
      name,
      category = null,
      baseUnit,
      shelfLifeDays,
      minStockThreshold = 0,
      defaultUnitCost = null,
      storageLocation = null,
      defaultSupplier = null,
    }) {
      const target = items.find((item) => item.id === id);
      if (!target) {
        return null;
      }

      const duplicate = items.some(
        (item) => item.id !== id && item.name.toLowerCase() === name.toLowerCase(),
      );
      if (duplicate) {
        throw new ConflictError('Nama bahan baku sudah terdaftar', {
          code: 'DUPLICATE_INGREDIENT',
        });
      }

      target.name = name;
      target.category = category;
      target.base_unit = baseUnit;
      target.shelf_life_days = shelfLifeDays;
      target.min_stock_threshold = formatDecimal(minStockThreshold, 3);
      target.is_low_stock = Number(target.current_stock) < Number(target.min_stock_threshold);
      target.default_unit_cost = formatMoney(defaultUnitCost);
      target.storage_location = storageLocation;
      target.default_supplier = defaultSupplier;
      target.updated_at = new Date().toISOString();
      return { ...target };
    },
    async softDeleteIngredient({ id }) {
      const target = items.find((item) => item.id === id);
      if (!target) {
        return null;
      }
      target.is_active = false;
      target.updated_at = new Date().toISOString();
      return { id: target.id, is_active: false };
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

  const ingredientRepo = createFakeIngredientRepository();
  const idempotencyStore = createInMemoryIdempotencyStore();
  const authenticateMiddleware = createAuthenticate({
    findUserById: async (id) => users.find((u) => u.id === id) || null,
  });
  const idempotencyMiddleware = createIdempotencyMiddleware({
    store: idempotencyStore,
  });

  const app = createApp({
    ingredientRepository: ingredientRepo,
    authenticateMiddleware,
    idempotencyMiddleware,
  });

  const ownerToken = signAccessToken(users[0]).token;
  const staffToken = signAccessToken(users[1]).token;

  return { app, ingredientRepo, idempotencyStore, ownerToken, staffToken };
}

describe('Ingredients Endpoints & Idempotency (Phase G)', () => {
  it('RBAC (Variasi 1B): blocks unauthenticated (401) and allows staff operational access on ingredient routes', async () => {
    const { app, staffToken } = createTestContext();

    const unauth = await request(app).get('/api/v1/ingredients');
    assert.equal(unauth.statusCode, 401);
    assert.equal(unauth.body.code, 'UNAUTHORIZED');

    const staffList = await request(app)
      .get('/api/v1/ingredients')
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(staffList.statusCode, 200);

    const staffCreate = await request(app)
      .post('/api/v1/ingredients')
      .set('Authorization', `Bearer ${staffToken}`)
      .set('Idempotency-Key', '11111111-1111-4111-8111-111111111101')
      .send({ name: 'Wortel', base_unit: 'kg', shelf_life_days: 5 });
    assert.equal(staffCreate.statusCode, 201);

    const staffDetail = await request(app)
      .get(`/api/v1/ingredients/${KENTANG_ID}`)
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(staffDetail.statusCode, 200);

    const staffUpdate = await request(app)
      .put(`/api/v1/ingredients/${KENTANG_ID}`)
      .set('Authorization', `Bearer ${staffToken}`)
      .send({ name: 'Kentang Diubah', base_unit: 'kg', shelf_life_days: 7 });
    assert.equal(staffUpdate.statusCode, 200);

    const staffDelete = await request(app)
      .delete(`/api/v1/ingredients/${KENTANG_ID}`)
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(staffDelete.statusCode, 200);
  });

  it('SEC-01: GET /api/v1/ingredients blocks SQLi sort payload and supports low_stock_only filter', async () => {
    const { app, ownerToken } = createTestContext();

    const sqliRes = await request(app)
      .get('/api/v1/ingredients?sort=name;DROP%20TABLE%20users;--')
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(sqliRes.statusCode, 400);
    assert.equal(sqliRes.body.code, 'VALIDATION_ERROR');

    const lowStockRes = await request(app)
      .get('/api/v1/ingredients?low_stock_only=true&sort=current_stock:asc')
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(lowStockRes.statusCode, 200);
    assert.equal(lowStockRes.body.status, 'success');
    assert.equal(lowStockRes.body.data.length, 1);
    assert.equal(lowStockRes.body.data[0].name, 'Kentang');
    assert.equal(lowStockRes.body.data[0].is_low_stock, true);
    assert.deepEqual(lowStockRes.body.meta, { page: 1, limit: 20, total: 1, total_pages: 1 });
  });

  it('POST /api/v1/ingredients enforces Idempotency-Key replay, canonical payload mismatch (409), and release on 4xx', async () => {
    const { app, ingredientRepo, ownerToken } = createTestContext();
    const key = '11111111-1111-4111-8111-111111111101';

    const missingKey = await request(app)
      .post('/api/v1/ingredients')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: 'Wortel', base_unit: 'kg', shelf_life_days: 5 });
    assert.equal(missingKey.statusCode, 400);
    assert.equal(missingKey.body.code, 'INVALID_IDEMPOTENCY_KEY');

    const badKey = await request(app)
      .post('/api/v1/ingredients')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', 'bukan-uuid')
      .send({ name: 'Wortel', base_unit: 'kg', shelf_life_days: 5 });
    assert.equal(badKey.statusCode, 400);
    assert.equal(badKey.body.code, 'INVALID_IDEMPOTENCY_KEY');

    const badBody = await request(app)
      .post('/api/v1/ingredients')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', key)
      .send({ name: 'Wortel', base_unit: 'kg', shelf_life_days: 0 });
    assert.equal(badBody.statusCode, 400);
    assert.equal(badBody.body.code, 'VALIDATION_ERROR');

    const first = await request(app)
      .post('/api/v1/ingredients')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', key)
      .send({
        name: 'Wortel Segar',
        category: 'Sayuran',
        base_unit: 'KG',
        shelf_life_days: 5,
        min_stock_threshold: 2,
        default_unit_cost: 14000,
      });
    assert.equal(first.statusCode, 201);
    assert.equal(first.body.data.base_unit, 'kg');
    assert.equal(first.body.data.min_stock_threshold, '2.000');
    assert.equal(first.body.data.default_unit_cost, '14000.00');
    assert.equal(ingredientRepo.getCreateCalls(), 1);

    const replay = await request(app)
      .post('/api/v1/ingredients')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', key)
      .send({
        default_unit_cost: 14000,
        min_stock_threshold: 2,
        shelf_life_days: 5,
        base_unit: 'kg',
        category: 'Sayuran',
        name: 'Wortel Segar',
      });
    assert.equal(replay.statusCode, 201);
    assert.equal(replay.headers['idempotency-replayed'], 'true');
    assert.equal(replay.body.data.id, first.body.data.id);
    assert.equal(ingredientRepo.getCreateCalls(), 1);

    const mismatch = await request(app)
      .post('/api/v1/ingredients')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', key)
      .send({
        name: 'Wortel Segar',
        category: 'Sayuran',
        base_unit: 'kg',
        shelf_life_days: 6,
        min_stock_threshold: 2,
        default_unit_cost: 14000,
      });
    assert.equal(mismatch.statusCode, 409);
    assert.equal(mismatch.body.code, 'IDEMPOTENCY_PAYLOAD_MISMATCH');

    const dupKey = '11111111-1111-4111-8111-111111111102';
    const duplicate = await request(app)
      .post('/api/v1/ingredients')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', dupKey)
      .send({ name: 'kentang', base_unit: 'kg', shelf_life_days: 5 });
    assert.equal(duplicate.statusCode, 409);
    assert.equal(duplicate.body.code, 'DUPLICATE_INGREDIENT');

    const retryAfterFailure = await request(app)
      .post('/api/v1/ingredients')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', dupKey)
      .send({ name: 'Saus BBQ', base_unit: 'liter', shelf_life_days: 30 });
    assert.equal(retryAfterFailure.statusCode, 201);
    assert.equal(retryAfterFailure.body.data.name, 'Saus BBQ');
  });

  it('GET / PUT / DELETE /api/v1/ingredients/:id handles detail batches, update, soft delete, and 400/404', async () => {
    const { app, ownerToken } = createTestContext();

    const invalidUuid = await request(app)
      .get('/api/v1/ingredients/bukan-uuid')
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(invalidUuid.statusCode, 400);
    assert.equal(invalidUuid.body.code, 'VALIDATION_ERROR');

    const notFound = await request(app)
      .get('/api/v1/ingredients/99999999-9999-4999-8999-999999999999')
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(notFound.statusCode, 404);
    assert.equal(notFound.body.code, 'INGREDIENT_NOT_FOUND');

    const detail = await request(app)
      .get(`/api/v1/ingredients/${KENTANG_ID}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(detail.statusCode, 200);
    assert.equal(detail.body.data.name, 'Kentang');
    assert.equal(detail.body.data.active_batches.length, 1);

    const updated = await request(app)
      .put(`/api/v1/ingredients/${KENTANG_ID}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        name: 'Kentang Dieng',
        category: 'Karbohidrat',
        base_unit: 'kg',
        shelf_life_days: 10,
        min_stock_threshold: 2,
        default_unit_cost: 17000,
      });
    assert.equal(updated.statusCode, 200);
    assert.equal(updated.body.data.name, 'Kentang Dieng');
    assert.equal(updated.body.data.is_low_stock, false);

    const deleted = await request(app)
      .delete(`/api/v1/ingredients/${KENTANG_ID}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(deleted.statusCode, 200);
    assert.equal(deleted.body.data.is_active, false);

    const deleteMissing = await request(app)
      .delete('/api/v1/ingredients/99999999-9999-4999-8999-999999999999')
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(deleteMissing.statusCode, 404);
    assert.equal(deleteMissing.body.code, 'INGREDIENT_NOT_FOUND');
  });

  it('assertBaseUnitChangeAllowed blocks unit change (409 BASE_UNIT_LOCKED) when ingredient is in use and allows unused or unchanged unit', async () => {
    let queryCount = 0;
    const unusedClient = {
      async query() {
        queryCount += 1;
        return { rows: [{ is_in_use: false }] };
      },
    };

    await assertBaseUnitChangeAllowed(unusedClient, {
      ingredientId: KENTANG_ID,
      currentBaseUnit: 'kg',
      nextBaseUnit: 'KG',
    });
    assert.equal(queryCount, 0);

    await assertBaseUnitChangeAllowed(unusedClient, {
      ingredientId: KENTANG_ID,
      currentBaseUnit: 'kg',
      nextBaseUnit: 'gram',
    });
    assert.equal(queryCount, 1);

    const usedClient = {
      async query() {
        return { rows: [{ is_in_use: true }] };
      },
    };

    await assert.rejects(
      () =>
        assertBaseUnitChangeAllowed(usedClient, {
          ingredientId: KENTANG_ID,
          currentBaseUnit: 'kg',
          nextBaseUnit: 'gram',
        }),
      (err) => err.statusCode === 409 && err.code === 'BASE_UNIT_LOCKED',
    );
  });

  it('assertIngredientNotUsedInActiveMenus blocks deactivation (409 INGREDIENT_IN_ACTIVE_MENU) when used by active menus', async () => {
    const unusedClient = {
      async query() {
        return { rows: [] };
      },
    };
    await assertIngredientNotUsedInActiveMenus(unusedClient, KENTANG_ID);

    const activeMenusClient = {
      async query() {
        return {
          rows: [
            { name: 'Chicken Steak Double BBQ' },
            { name: 'Chicken Steak Double BPR' },
            { name: 'Chicken Steak Single BBQ' },
            { name: 'Chicken Steak Single BPR' },
          ],
        };
      },
    };

    await assert.rejects(
      () => assertIngredientNotUsedInActiveMenus(activeMenusClient, KENTANG_ID),
      (err) =>
        err.statusCode === 409 &&
        err.code === 'INGREDIENT_IN_ACTIVE_MENU' &&
        err.message.includes('Chicken Steak Double BBQ') &&
        err.message.includes('dan 1 menu lainnya'),
    );
  });

  it('AUD-06 (Decision 2): assertIngredientHasNoActiveStock blocks deactivation (409 INGREDIENT_HAS_ACTIVE_STOCK) while remaining_qty > 0', async () => {
    const emptyClient = {
      async query() {
        return { rows: [{ active_batches: 0, total_remaining: '0' }] };
      },
    };
    await assertIngredientHasNoActiveStock(emptyClient, KENTANG_ID);

    const stockedClient = {
      async query() {
        return { rows: [{ active_batches: 2, total_remaining: '3.500' }] };
      },
    };
    await assert.rejects(
      () => assertIngredientHasNoActiveStock(stockedClient, KENTANG_ID),
      (err) =>
        err.statusCode === 409 &&
        err.code === 'INGREDIENT_HAS_ACTIVE_STOCK' &&
        err.message.includes('2 batch stok aktif'),
    );
  });
});