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
  toMilliUnits,
} = require('../src/utils/units');
const { witaEndExclusiveIso, witaStartOfDayIso } = require('../src/utils/expiry');
const {
  assertValidCashierTotalCents,
  formatCents: formatCashierCents,
  toCents: toCashierCents,
} = require('../src/services/cashier/repositories/cashierRepository');

const OWNER_ID = '11111111-1111-4111-8111-111111111111';
const STAFF_ID = '22222222-2222-4222-8222-222222222222';
const KENTANG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const MENU_STEAK_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';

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

function createPhaseITestContext() {
  const users = [
    {
      id: OWNER_ID,
      username: 'yulia',
      full_name: 'Yulia Agustin',
      role: 'owner',
      is_active: true,
    },
    {
      id: STAFF_ID,
      username: 'budi',
      full_name: 'Budi Santoso',
      role: 'staff',
      is_active: true,
    },
  ];

  const state = {
    kentangStockMilli: 2000,
    menus: [
      {
        id: MENU_STEAK_ID,
        name: 'Chicken Steak Uji',
        category: 'Makanan',
        price: '25000.00',
        image_url: null,
        options: null,
        is_active: true,
        recipes: [
          {
            ingredient_id: KENTANG_ID,
            ingredient_name: 'Kentang',
            base_unit: 'kg',
            qty_per_portion: '0.100',
          },
        ],
      },
    ],
    transactions: [],
    finances: [],
  };

  const menuRepository = {
    async findAll({ category, isActive = true } = {}) {
      return state.menus.filter((m) => {
        if (isActive !== undefined && m.is_active !== isActive) return false;
        if (category && String(m.category || '').toLowerCase() !== category.toLowerCase()) {
          return false;
        }
        return true;
      });
    },
    async createMenu({ name, category = null, price, imageUrl = null, options = null }) {
      const duplicate = state.menus.some(
        (m) => m.is_active && m.name.toLowerCase() === name.toLowerCase(),
      );
      if (duplicate) {
        throw new ConflictError('Nama menu aktif sudah terdaftar', { code: 'DUPLICATE_MENU' });
      }
      const created = {
        id: crypto.randomUUID(),
        name,
        category,
        price: formatMoney(price),
        image_url: imageUrl,
        options,
        is_active: true,
        recipes: [],
      };
      state.menus.push(created);
      return created;
    },
    async updateMenu({ id, name, category = null, price, imageUrl = null, options = null }) {
      const target = state.menus.find((m) => m.id === id);
      if (!target) return null;
      target.name = name;
      target.category = category;
      target.price = formatMoney(price);
      target.image_url = imageUrl;
      target.options = options;
      return target;
    },
    async updateAvailability({ id, isActive }) {
      const target = state.menus.find((m) => m.id === id);
      if (!target) return null;
      target.is_active = isActive;
      return target;
    },
    async softDeleteMenu({ id }) {
      const target = state.menus.find((m) => m.id === id);
      if (!target) return null;
      target.is_active = false;
      return { id: target.id, is_active: false };
    },
    async replaceRecipes({ menuId, recipes }) {
      const target = state.menus.find((m) => m.id === menuId);
      if (!target) return null;
      target.recipes = recipes.map((r) => ({
        ingredient_id: r.ingredient_id,
        ingredient_name: 'Kentang',
        base_unit: 'kg',
        qty_per_portion: formatDecimal(r.qty_per_portion, 3),
      }));
      return target;
    },
  };

  const cashierRepository = {
    async findAll({ page = 1, limit = 20, serviceType } = {}) {
      const filtered = state.transactions.filter(
        (tx) => !serviceType || tx.service_type === serviceType,
      );
      const offset = (page - 1) * limit;
      return {
        transactions: filtered.slice(offset, offset + limit),
        total: filtered.length,
      };
    },
    async createTransaction({
      serviceType = 'dine_in',
      customerName = null,
      tableLabel = null,
      notes = null,
      items,
      userId,
      actorName,
    }) {
      let totalCents = 0;
      let requiredKentangMilli = 0;
      const builtItems = [];

      for (const item of items) {
        const menu = state.menus.find((m) => m.id === item.menu_id);
        if (!menu) {
          throw new NotFoundError('Salah satu menu pesanan tidak ditemukan', {
            code: 'MENU_NOT_FOUND',
          });
        }
        if (!menu.is_active) {
          throw new ConflictError(`Menu ${menu.name} sedang tidak tersedia`, {
            code: 'MENU_INACTIVE',
          });
        }

        const unitCents = Math.round(Number(menu.price) * 100);
        const subtotalCents = unitCents * item.portions;
        totalCents += subtotalCents;

        for (const recipe of menu.recipes) {
          requiredKentangMilli += toMilliUnits(recipe.qty_per_portion) * item.portions;
        }

        builtItems.push({
          menu_id: menu.id,
          menu_name: menu.name,
          portions: item.portions,
          unit_price: formatMoney(unitCents / 100),
          subtotal: formatMoney(subtotalCents / 100),
          selected_options: item.selected_options ?? null,
        });
      }

      if (state.kentangStockMilli < requiredKentangMilli) {
        throw new ConflictError(
          `Stok layak pakai (non-expired) untuk Kentang tidak mencukupi (tersedia ${fromMilliUnits(state.kentangStockMilli)} kg)`,
          { code: 'INSUFFICIENT_STOCK' },
        );
      }

      state.kentangStockMilli -= requiredKentangMilli;
      const totalAmount = formatMoney(totalCents / 100);
      const nowIso = '2026-12-08T02:10:00.000Z';

      const tx = {
        id: crypto.randomUUID(),
        service_type: serviceType,
        customer_name: customerName,
        table_label: serviceType === 'dine_in' ? tableLabel : null,
        table_released_at: null,
        received_at: null,
        received_by: null,
        total_amount: totalAmount,
        notes,
        created_by: userId,
        created_by_name: actorName,
        created_at: nowIso,
        items: builtItems,
      };
      state.transactions.unshift(tx);

      state.finances.unshift({
        id: crypto.randomUUID(),
        type: 'income',
        category: 'Penjualan Kasir',
        amount: totalAmount,
        description: `Penjualan kasir: ${builtItems.map((i) => `${i.portions}x ${i.menu_name}`).join(', ')}`,
        payment_method: null,
        counterparty: null,
        source: 'cashier',
        reference_type: 'cashier_transaction',
        reference_id: tx.id,
        recorded_at: nowIso,
        created_by: userId,
        created_at: nowIso,
      });

      return tx;
    },
  };

  const financeRepository = {
    async findAll({ page = 1, limit = 20, type, source } = {}) {
      const filtered = state.finances.filter((row) => {
        if (type && row.type !== type) return false;
        if (source && row.source !== source) return false;
        return true;
      });
      const offset = (page - 1) * limit;
      return {
        records: filtered.slice(offset, offset + limit),
        total: filtered.length,
      };
    },
    async createRecord({
      type,
      category,
      amount,
      description,
      paymentMethod = null,
      counterparty = null,
      recordedAt,
      userId,
    }) {
      const effectiveIso = recordedAt
        ? new Date(recordedAt).toISOString()
        : '2026-12-08T03:00:00.000Z';
      const created = {
        id: crypto.randomUUID(),
        type,
        category,
        amount: formatMoney(amount),
        description,
        payment_method: paymentMethod,
        counterparty,
        source: 'manual',
        reference_type: null,
        reference_id: null,
        recorded_at: effectiveIso,
        created_by: userId,
        created_at: effectiveIso,
      };
      state.finances.unshift(created);
      return created;
    },
    async findById(id) {
      return state.finances.find((r) => r.id === id) || null;
    },
    async getSummary({ startDate, endDate } = {}) {
      const startMs = startDate ? new Date(witaStartOfDayIso(startDate)).getTime() : null;
      const endMs = endDate ? new Date(witaEndExclusiveIso(endDate)).getTime() : null;

      let incomeCents = 0;
      let expenseCents = 0;

      for (const row of state.finances) {
        const ts = new Date(row.recorded_at).getTime();
        if (startMs !== null && ts < startMs) continue;
        if (endMs !== null && ts >= endMs) continue;
        const cents = Math.round(Number(row.amount) * 100);
        if (row.type === 'income') incomeCents += cents;
        else expenseCents += cents;
      }

      return {
        timezone: 'Asia/Makassar',
        total_income: formatMoney(incomeCents / 100),
        total_expense: formatMoney(expenseCents / 100),
        net_balance: formatMoney((incomeCents - expenseCents) / 100),
      };
    },
  };

  const authenticateMiddleware = createAuthenticate({
    findUserById: async (id) => users.find((u) => u.id === id) || null,
  });
  const idempotencyMiddleware = createIdempotencyMiddleware({
    store: createInMemoryIdempotencyStore(),
  });

  const app = createApp({
    menuRepository,
    cashierRepository,
    financeRepository,
    authenticateMiddleware,
    idempotencyMiddleware,
  });

  const ownerToken = signAccessToken(users[0]).token;
  const staffToken = signAccessToken(users[1]).token;

  return { app, state, ownerToken, staffToken };
}

describe('Phase I Endpoints: Menus, Cashier, & Finances', () => {
  it('RBAC (Variasi 1B - Menus): blocks unauthenticated (401) and allows staff full menu & recipe operations', async () => {
    const { app, staffToken } = createPhaseITestContext();

    const noAuth = await request(app).get('/api/v1/menus');
    assert.equal(noAuth.status, 401);

    const listRes = await request(app)
      .get('/api/v1/menus')
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(listRes.status, 200);
    assert.equal(listRes.body.data.length, 1);

    const availRes = await request(app)
      .patch(`/api/v1/menus/${MENU_STEAK_ID}/availability`)
      .set('Authorization', `Bearer ${staffToken}`)
      .send({ is_active: false });
    assert.equal(availRes.status, 200);
    assert.equal(availRes.body.data.is_active, false);

    const postAllowed = await request(app)
      .post('/api/v1/menus')
      .set('Authorization', `Bearer ${staffToken}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({ name: 'Menu Staf', price: 15000 });
    assert.equal(postAllowed.status, 201);

    const recipeAllowed = await request(app)
      .put(`/api/v1/menus/${MENU_STEAK_ID}/recipes`)
      .set('Authorization', `Bearer ${staffToken}`)
      .send({ recipes: [{ ingredient_id: KENTANG_ID, qty_per_portion: 0.2 }] });
    assert.equal(recipeAllowed.status, 200);
  });

  it('Menus CRUD & BOM: supports owner create/replay/duplicate/update/recipes/delete', async () => {
    const { app, ownerToken } = createPhaseITestContext();
    const idemKey = crypto.randomUUID();
    const payload = { name: 'Burger Baru', category: 'Makanan', price: 22000 };

    const create1 = await request(app)
      .post('/api/v1/menus')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', idemKey)
      .send(payload);
    assert.equal(create1.status, 201);
    assert.equal(create1.body.data.price, '22000.00');

    const replay = await request(app)
      .post('/api/v1/menus')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', idemKey)
      .send(payload);
    assert.equal(replay.status, 201);
    assert.equal(replay.body.data.id, create1.body.data.id);

    const dupName = await request(app)
      .post('/api/v1/menus')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send(payload);
    assert.equal(dupName.status, 409);
    assert.equal(dupName.body.code, 'DUPLICATE_MENU');

    const dupRecipe = await request(app)
      .put(`/api/v1/menus/${create1.body.data.id}/recipes`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        recipes: [
          { ingredient_id: KENTANG_ID, qty_per_portion: 0.1 },
          { ingredient_id: KENTANG_ID, qty_per_portion: 0.2 },
        ],
      });
    assert.equal(dupRecipe.status, 400);
    assert.equal(dupRecipe.body.code, 'VALIDATION_ERROR');

    const recipeOk = await request(app)
      .put(`/api/v1/menus/${create1.body.data.id}/recipes`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ recipes: [{ ingredient_id: KENTANG_ID, qty_per_portion: 0.15 }] });
    assert.equal(recipeOk.status, 200);
    assert.equal(recipeOk.body.data.recipes[0].qty_per_portion, '0.150');

    const delRes = await request(app)
      .delete(`/api/v1/menus/${create1.body.data.id}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(delRes.status, 200);
    assert.equal(delRes.body.data.is_active, false);
  });

  it('Cashier validation: allows optional table_label on dine_in and enforces positive portions & Idempotency-Key', async () => {
    const { app, staffToken } = createPhaseITestContext();

    const noTable = await request(app)
      .post('/api/v1/cashier/transactions')
      .set('Authorization', `Bearer ${staffToken}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({ service_type: 'dine_in', items: [{ menu_id: MENU_STEAK_ID, portions: 1 }] });
    assert.equal(noTable.status, 201);
    assert.equal(noTable.body.data.table_label, null);

    const badPortions = await request(app)
      .post('/api/v1/cashier/transactions')
      .set('Authorization', `Bearer ${staffToken}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({ service_type: 'dine_in', items: [{ menu_id: MENU_STEAK_ID, portions: 0 }] });
    assert.equal(badPortions.status, 400);

    const noKey = await request(app)
      .post('/api/v1/cashier/transactions')
      .set('Authorization', `Bearer ${staffToken}`)
      .send({ service_type: 'takeaway', items: [{ menu_id: MENU_STEAK_ID, portions: 1 }] });
    assert.equal(noKey.status, 400);
    assert.equal(noKey.body.code, 'INVALID_IDEMPOTENCY_KEY');
  });

  it('KASIR-01 & KASIR-02: deducts 2.000 -> 1.700 kg, logs Rp75.000 once, and replays idempotently', async () => {
    const { app, state, staffToken } = createPhaseITestContext();
    const idemKey = crypto.randomUUID();
    const body = {
      service_type: 'dine_in',
      customer_name: 'Andi',
      table_label: 'Meja 01',
      items: [{ menu_id: MENU_STEAK_ID, portions: 3 }],
    };

    const res1 = await request(app)
      .post('/api/v1/cashier/transactions')
      .set('Authorization', `Bearer ${staffToken}`)
      .set('Idempotency-Key', idemKey)
      .send(body);
    assert.equal(res1.status, 201);
    assert.equal(res1.body.data.total_amount, '75000.00');
    assert.equal(fromMilliUnits(state.kentangStockMilli), '1.700');
    assert.equal(state.finances.length, 1);

    const res2 = await request(app)
      .post('/api/v1/cashier/transactions')
      .set('Authorization', `Bearer ${staffToken}`)
      .set('Idempotency-Key', idemKey)
      .send(body);
    assert.equal(res2.status, 201);
    assert.equal(res2.body.data.id, res1.body.data.id);
    assert.equal(fromMilliUnits(state.kentangStockMilli), '1.700');
    assert.equal(state.transactions.length, 1);
    assert.equal(state.finances.length, 1);
  });

  it('Cashier conflicts & history: returns 409 on insufficient stock or inactive menu and paginates list', async () => {
    const { app, state, staffToken } = createPhaseITestContext();

    const tooMuch = await request(app)
      .post('/api/v1/cashier/transactions')
      .set('Authorization', `Bearer ${staffToken}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        service_type: 'takeaway',
        items: [{ menu_id: MENU_STEAK_ID, portions: 25 }],
      });
    assert.equal(tooMuch.status, 409);
    assert.equal(tooMuch.body.code, 'INSUFFICIENT_STOCK');

    state.menus[0].is_active = false;
    const inactive = await request(app)
      .post('/api/v1/cashier/transactions')
      .set('Authorization', `Bearer ${staffToken}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        service_type: 'takeaway',
        items: [{ menu_id: MENU_STEAK_ID, portions: 1 }],
      });
    assert.equal(inactive.status, 409);
    assert.equal(inactive.body.code, 'MENU_INACTIVE');

    const historyRes = await request(app)
      .get('/api/v1/cashier/transactions?page=1&limit=10')
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(historyRes.status, 200);
    assert.equal(historyRes.body.meta.total, 0);
  });

  it('RBAC (Variasi 1B) & SEC-01 (Finances): blocks unauth (401), allows staff append-only access, and rejects SQLi/invalid amount', async () => {
    const { app, ownerToken, staffToken } = createPhaseITestContext();

    const noAuthGet = await request(app).get('/api/v1/finances');
    assert.equal(noAuthGet.status, 401);

    const staffGet = await request(app)
      .get('/api/v1/finances')
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(staffGet.status, 200);

    const staffPost = await request(app)
      .post('/api/v1/finances')
      .set('Authorization', `Bearer ${staffToken}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({ type: 'expense', category: 'Operasional', amount: 10000, description: 'Tes staf' });
    assert.equal(staffPost.status, 201);

    const staffSum = await request(app)
      .get('/api/v1/finances/summary')
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(staffSum.status, 200);

    const sqliSort = await request(app)
      .get('/api/v1/finances?sort=amount;DROP%20TABLE%20users;--')
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(sqliSort.status, 400);
    assert.equal(sqliSort.body.code, 'VALIDATION_ERROR');

    const badAmount = await request(app)
      .post('/api/v1/finances')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({ type: 'expense', category: 'Operasional', amount: 0, description: 'Nol' });
    assert.equal(badAmount.status, 400);
  });

  it('KEU-01 (Finances): computes 75000 - 40000 = 35000 and excludes records outside WITA period', async () => {
    const { app, ownerToken, staffToken } = createPhaseITestContext();

    await request(app)
      .post('/api/v1/cashier/transactions')
      .set('Authorization', `Bearer ${staffToken}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        service_type: 'takeaway',
        items: [{ menu_id: MENU_STEAK_ID, portions: 3 }],
      });

    const expKey = crypto.randomUUID();
    const exp1 = await request(app)
      .post('/api/v1/finances')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', expKey)
      .send({
        type: 'expense',
        category: 'Bahan Baku',
        amount: 40000,
        description: 'Beli kentang KEU-01',
        recorded_at: '2026-12-08T10:00:00+08:00',
      });
    assert.equal(exp1.status, 201);

    const expReplay = await request(app)
      .post('/api/v1/finances')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', expKey)
      .send({
        type: 'expense',
        category: 'Bahan Baku',
        amount: 40000,
        description: 'Beli kentang KEU-01',
        recorded_at: '2026-12-08T10:00:00+08:00',
      });
    assert.equal(expReplay.status, 201);
    assert.equal(expReplay.body.data.id, exp1.body.data.id);

    await request(app)
      .post('/api/v1/finances')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        type: 'expense',
        category: 'Luar Periode',
        amount: 99000,
        description: 'Transaksi bulan lalu',
        recorded_at: '2026-11-01T10:00:00+08:00',
      });

    const summaryRes = await request(app)
      .get('/api/v1/finances/summary?start_date=2026-12-08&end_date=2026-12-08')
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(summaryRes.status, 200);
    assert.deepEqual(summaryRes.body.data, {
      timezone: 'Asia/Makassar',
      total_income: '75000.00',
      total_expense: '40000.00',
      net_balance: '35000.00',
    });

    const listRes = await request(app)
      .get('/api/v1/finances?type=expense&page=1&limit=10')
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(listRes.status, 200);
    assert.equal(listRes.body.meta.total, 2);
  });

  it('Validation precision guards: rejects sub-precision recipe qty (< 0.001) and sub-cent finance amount (< 0.01)', async () => {
    const { app, ownerToken } = createPhaseITestContext();

    const tinyRecipe = await request(app)
      .put(`/api/v1/menus/${MENU_STEAK_ID}/recipes`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ recipes: [{ ingredient_id: KENTANG_ID, qty_per_portion: 0.0004 }] });
    assert.equal(tinyRecipe.status, 400);
    assert.equal(tinyRecipe.body.code, 'VALIDATION_ERROR');

    const tinyFinance = await request(app)
      .post('/api/v1/finances')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        type: 'expense',
        category: 'Operasional',
        amount: 0.004,
        description: 'Nominal sub-sen',
      });
    assert.equal(tinyFinance.status, 400);
    assert.equal(tinyFinance.body.code, 'VALIDATION_ERROR');
  });

  it('Cashier BigInt money helpers compute exact cents and block zero or NUMERIC(12,2) overflow', () => {
    const unit = toCashierCents('28000.00');
    const total = unit * 3n;
    assert.equal(formatCashierCents(total), '84000.00');
    assert.doesNotThrow(() => assertValidCashierTotalCents(total));

    assert.throws(
      () => assertValidCashierTotalCents(0n),
      (err) => err.statusCode === 400 && err.code === 'INVALID_TRANSACTION_TOTAL',
    );

    const overflow = toCashierCents('9999999999.00') * 2n;
    assert.throws(
      () => assertValidCashierTotalCents(overflow),
      (err) => err.statusCode === 400 && err.code === 'VALIDATION_ERROR',
    );
  });

  it('AUD-17: GET /api/v1/finances/:id returns detail (200), keeps /finances/summary (200), rejects bad UUID (400), and returns 404', async () => {
    const { app, ownerToken, staffToken } = createPhaseITestContext();

    const created = await request(app)
      .post('/api/v1/finances')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        type: 'expense',
        category: 'Operasional',
        amount: 35000,
        description: 'Beli gas detail test',
      });
    assert.equal(created.status, 201);
    const recordId = created.body.data.id;

    const detail = await request(app)
      .get(`/api/v1/finances/${recordId}`)
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.data.id, recordId);
    assert.equal(detail.body.data.amount, '35000.00');

    const summaryStillWorks = await request(app)
      .get('/api/v1/finances/summary')
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(summaryStillWorks.status, 200);

    const badUuid = await request(app)
      .get('/api/v1/finances/bukan-uuid')
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(badUuid.status, 400);
    assert.equal(badUuid.body.code, 'VALIDATION_ERROR');

    const missing = await request(app)
      .get(`/api/v1/finances/${crypto.randomUUID()}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, 'FINANCE_RECORD_NOT_FOUND');
  });
});
