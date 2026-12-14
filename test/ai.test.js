process.env.LOG_LEVEL = 'silent';
process.env.JWT_ACCESS_SECRET = 'test-access-secret-minimum-32-characters-long-123456';
process.env.JWT_REFRESH_SECRET = 'test-refresh-secret-minimum-32-characters-long-123456';

const crypto = require('node:crypto');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { createApp } = require('../src/app');
const { createAuthenticate } = require('../src/middlewares/auth');
const { createAiRateLimiter } = require('../src/middlewares/rateLimiter');
const { signAccessToken } = require('../src/utils/jwt');
const { createFastApiClient } = require('../src/services/ai/client/fastApiClient');
const {
  formatQtyId,
  buildStatisticalPredictions,
  buildStatisticalXaiRecap,
  evaluateXaiGuardrail,
  buildStatisticalXaiFinance,
} = require('../src/utils/statisticalFallback');

const OWNER_ID = '11111111-1111-4111-8111-111111111111';
const STAFF_ID = '22222222-2222-4222-8222-222222222222';
const KENTANG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const BUNCIS_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';

function createFakeAiRepository({ nowFn, financeContextOverride = null }) {
  const history = [];
  const ingredients = [
    {
      ingredient_id: KENTANG_ID,
      name: 'Kentang Kupas',
      base_unit: 'kg',
      shelf_life_days: 7,
      min_stock_threshold: 3,
      current_stock: 2,
      expiring_soon_qty: 0.5,
      daily_history: [
        { date: '2026-11-30', used_qty: 4, wasted_qty: 0, in_qty: 10 },
        { date: '2026-11-23', used_qty: 5, wasted_qty: 0, in_qty: 0 },
      ],
    },
    {
      ingredient_id: BUNCIS_ID,
      name: 'Buncis Segar',
      base_unit: 'kg',
      shelf_life_days: 4,
      min_stock_threshold: 2,
      current_stock: 1,
      expiring_soon_qty: 0.5,
      daily_history: [
        { date: '2026-11-30', used_qty: 2, wasted_qty: 0.2, in_qty: 5 },
      ],
    },
  ];

  return {
    history,
    async getPredictionIngredientsContext({ ingredientIds = null } = {}) {
      if (Array.isArray(ingredientIds) && ingredientIds.length > 0) {
        return ingredients.filter((item) => ingredientIds.includes(item.ingredient_id));
      }
      return ingredients;
    },
    async getXaiOperationalContext({ ingredientId = null } = {}) {
      const targetList = ingredientId
        ? ingredients.filter((item) => item.ingredient_id === ingredientId)
        : ingredients;

      if (ingredientId && targetList.length === 0) {
        return {
          ingredientExists: false,
          allowedIngredientNames: [],
          low_stock_ingredients: [],
          expiring_batches: [],
          recent_waste_7d: [],
        };
      }

      return {
        ingredientExists: true,
        allowedIngredientNames: targetList.map((item) => item.name),
        low_stock_ingredients: targetList
          .filter((item) => item.current_stock < item.min_stock_threshold)
          .map((item) => ({
            ingredient_id: item.ingredient_id,
            name: item.name,
            current_stock: item.current_stock,
            min_stock_threshold: item.min_stock_threshold,
            base_unit: item.base_unit,
          })),
        expiring_batches: [
          {
            ingredient_id: BUNCIS_ID,
            ingredient_name: 'Buncis Segar',
            remaining_qty: 0.5,
            base_unit: 'kg',
            remaining_days: 1,
            expiry_status: 'WARNING',
          },
        ],
        recent_waste_7d: [
          {
            ingredient_id: BUNCIS_ID,
            ingredient_name: 'Buncis Segar',
            wasted_qty: 0.2,
            base_unit: 'kg',
          },
        ],
      };
    },
    async getFinanceXaiContext({ targetDate } = {}) {
      if (typeof financeContextOverride === 'function') {
        return financeContextOverride(targetDate);
      }
      if (financeContextOverride) {
        return financeContextOverride;
      }
      return {
        target_date: targetDate,
        timezone: 'Asia/Makassar',
        daily_summary: {
          total_income: 2450000,
          total_expense: 850000,
          net_cashflow: 1600000,
          income_tx_count: 18,
          expense_tx_count: 3,
          avg_income_per_tx: 136111.11,
          avg_expense_per_tx: 283333.33,
          income_by_category: [{ category: 'Penjualan', amount: 2450000, tx_count: 18, share_pct: 100 }],
          expense_by_category: [{ category: 'Bahan baku', amount: 850000, tx_count: 3, share_pct: 100 }],
          by_payment_method: [
            { payment_method: 'QRIS', type: 'income', amount: 1500000, tx_count: 11, share_pct: 61.2 },
          ],
        },
        baseline_7d: {
          window_start: '2026-11-29',
          window_end: '2026-12-05',
          active_days_count: 7,
          avg_daily_income: 2100000,
          avg_daily_expense: 900000,
          avg_daily_net_cashflow: 1200000,
          income_delta_pct: 16.67,
          expense_delta_pct: -5.56,
          net_delta_pct: 33.33,
        },
      };
    },
    async findValidCache({ requestType, cacheKey }) {
      const matches = history.filter(
        (row) =>
          row.request_type === requestType &&
          row.is_valid === true &&
          row.status === 'succeeded' &&
          row.input_payload?.cache_key === cacheKey,
      );
      return matches.length > 0 ? matches[matches.length - 1] : null;
    },
    async findLatestSucceeded({ requestType, scope = 'all' }) {
      const matches = history.filter(
        (row) =>
          row.request_type === requestType &&
          row.status === 'succeeded' &&
          row.input_payload?.scope === scope,
      );
      return matches.length > 0 ? matches[matches.length - 1] : null;
    },
    async saveHistoryRecord({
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
      const timestamp = nowFn().toISOString();
      const record = {
        id: crypto.randomUUID(),
        user_id: userId,
        request_type: requestType,
        source,
        model_name: modelName,
        provider,
        prompt_version: promptVersion,
        model_version: modelVersion,
        status,
        guardrail_triggered: Boolean(guardrailTriggered),
        is_valid: Boolean(isValid),
        latency_ms: latencyMs,
        input_payload: inputPayload,
        response_data: responseData,
        error_code: errorCode,
        completed_at: timestamp,
        invalidated_at: null,
        created_at: timestamp,
      };
      history.push(record);
      return record;
    },
    async listHistory({ page = 1, limit = 20, requestType, status, sort = 'created_at:desc' } = {}) {
      let filtered = [...history];
      if (requestType) {
        filtered = filtered.filter((row) => row.request_type === requestType);
      }
      if (status) {
        filtered = filtered.filter((row) => row.status === status);
      }
      filtered.sort((a, b) =>
        sort === 'created_at:asc'
          ? new Date(a.created_at) - new Date(b.created_at)
          : new Date(b.created_at) - new Date(a.created_at),
      );
      const total = filtered.length;
      const offset = (page - 1) * limit;
      return { items: filtered.slice(offset, offset + limit), total };
    },
    async findJobById(jobId) {
      const row = history.find((item) => item.id === jobId);
      if (!row) {
        return null;
      }
      return {
        job_id: row.id,
        user_id: row.user_id,
        request_type: row.request_type,
        state: row.status,
        progress: row.status === 'succeeded' || row.status === 'failed' ? 100 : 50,
        result: row.status === 'succeeded' ? row.response_data : null,
        error_code: row.error_code,
        completed_at: row.completed_at,
      };
    },
  };
}

function createTestContext({
  aiClient,
  aiRateLimiter,
  scheduleDays = 1,
  financeContextOverride = null,
} = {}) {
  let currentTimeMs = new Date('2026-12-06T09:00:00+08:00').getTime();
  const nowFn = () => new Date(currentTimeMs);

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

  const aiRepo = createFakeAiRepository({ nowFn, financeContextOverride });
  const authenticateMiddleware = createAuthenticate({
    findUserById: async (id) => users.find((u) => u.id === id) || null,
  });

  const defaultOfflineClient = createFastApiClient({
    baseUrl: '',
  });

  const app = createApp({
    aiRepository: aiRepo,
    aiClient: aiClient || defaultOfflineClient,
    authenticateMiddleware,
    aiRateLimiter: aiRateLimiter || createAiRateLimiter({ windowMs: 60_000, limit: 50 }),
    aiScheduleDays: scheduleDays,
    aiNowFn: nowFn,
  });

  return {
    app,
    aiRepo,
    advanceHours: (hours) => {
      currentTimeMs += hours * 60 * 60 * 1000;
    },
    ownerToken: signAccessToken(users[0]).token,
    staffToken: signAccessToken(users[1]).token,
  };
}

describe('AI Statistical Fallback & Circuit Breaker Units (Phase H)', () => {
  it('statisticalFallback computes DS formula (4w weekday avg + 1.28*std) and guards empty/hallucinated XAI', () => {
    const pred = buildStatisticalPredictions({
      targetDate: '2026-12-07',
      ingredients: [
        {
          ingredient_id: KENTANG_ID,
          name: 'Kentang Kupas',
          base_unit: 'kg',
          shelf_life_days: 7,
          min_stock_threshold: 3,
          current_stock: 2,
          expiring_soon_qty: 0.5,
          daily_history: [
            { date: '2026-11-30', used_qty: 4, wasted_qty: 0, in_qty: 0 },
            { date: '2026-11-23', used_qty: 5, wasted_qty: 0, in_qty: 0 },
          ],
        },
      ],
    });
    assert.equal(pred.recommendations[0].predicted_usage, '4.500');
    assert.equal(pred.recommendations[0].recommended_buy_qty, '4.000');

    const emptyXai = buildStatisticalXaiRecap({
      targetDate: '2026-12-07',
      context: {
        low_stock_ingredients: [],
        expiring_batches: [],
        recent_waste_7d: [],
        predictions: [],
      },
    });
    assert.equal(emptyXai.guardrail_triggered, true);
    assert.equal(emptyXai.guardrail_reason, 'insufficient_context');

    const guarded = evaluateXaiGuardrail({
      aiResponse: {
        executive_summary: 'Test',
        explanations: [
          { ingredient_name: 'Kentang Kupas' },
          { ingredient_name: 'Wagyu Fiktif' },
        ],
        referenced_ingredients: ['Kentang Kupas', 'Wagyu Fiktif'],
        guardrail_triggered: false,
      },
      allowedIngredientNames: ['Kentang Kupas'],
      hasContextData: true,
    });
    assert.equal(guarded.guardrail_triggered, true);
    assert.equal(guarded.guardrail_reason, 'ungrounded_claim');
    assert.deepEqual(guarded.referenced_ingredients, ['Kentang Kupas']);
    assert.equal(guarded.explanations.length, 1);
  });

  it('fastApiClient opens circuit after 3 failures, fails fast while open, and recovers after cooldown', async () => {
    let fetchCalls = 0;
    let shouldFail = true;
    let fakeNow = 1_000_000;
    const seenHeaders = [];

    const client = createFastApiClient({
      baseUrl: 'http://127.0.0.1:8000',
      apiKey: 'internal-secret-key-minimum-32-chars-ok',
      failureThreshold: 3,
      openDurationMs: 60_000,
      nowFn: () => fakeNow,
      fetchImpl: async (_url, options) => {
        fetchCalls += 1;
        seenHeaders.push(options.headers);
        if (shouldFail) {
          throw new Error('ECONNREFUSED');
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ target_date: '2026-12-07', recommendations: [] }),
        };
      },
    });

    await client.predict({ payload: {}, requestId: 'req-12345678' });
    await client.predict({ payload: {} });
    await client.predict({ payload: {} });
    assert.equal(client.getCircuitState(), 'OPEN');
    assert.equal(fetchCalls, 3);
    assert.equal(seenHeaders[0]['X-Internal-Api-Key'], 'internal-secret-key-minimum-32-chars-ok');
    assert.equal(seenHeaders[0]['X-Request-Id'], 'req-12345678');

    const fastFail = await client.predict({ payload: {} });
    assert.equal(fastFail.ok, false);
    assert.equal(fastFail.reason, 'CIRCUIT_OPEN');
    assert.equal(fetchCalls, 3);

    fakeNow += 61_000;
    shouldFail = false;
    const recovered = await client.predict({ payload: {} });
    assert.equal(recovered.ok, true);
    assert.equal(client.getCircuitState(), 'CLOSED');
    assert.equal(fetchCalls, 4);
  });

  it('AUD-03: fastApiClient isolates circuit breakers per capability and ignores 404/405 without tripping circuit', async () => {
    let mode = 'not_found';
    const client = createFastApiClient({
      baseUrl: 'http://127.0.0.1:8000',
      apiKey: 'internal-secret-key-minimum-32-chars-ok',
      failureThreshold: 3,
      openDurationMs: 60_000,
      fetchImpl: async (url) => {
        if (url.endsWith('/internal/v1/predict')) {
          if (mode === 'not_found') {
            return {
              ok: false,
              status: 404,
              text: async () => JSON.stringify({ detail: 'Not Found' }),
            };
          }
          return {
            ok: false,
            status: 503,
            text: async () => JSON.stringify({ code: 'UPSTREAM_DOWN' }),
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ executive_summary: 'XAI sehat', headline: 'Kas sehat' }),
        };
      },
    });

    for (let i = 0; i < 4; i += 1) {
      const res = await client.predict({ payload: {} });
      assert.equal(res.ok, false);
      assert.equal(res.reason, 'AI_ENDPOINT_NOT_FOUND');
    }
    assert.equal(client.getCircuitState('predict'), 'CLOSED');
    assert.equal(client.getCircuitState('xaiRecap'), 'CLOSED');

    mode = 'down';
    for (let i = 0; i < 3; i += 1) {
      await client.predict({ payload: {} });
    }
    assert.equal(client.getCircuitState('predict'), 'OPEN');
    assert.deepEqual(client.getCircuitStates(), {
      predict: 'OPEN',
      xaiRecap: 'CLOSED',
      xaiFinance: 'CLOSED',
      ocr: 'CLOSED',
    });

    const xaiRes = await client.xaiRecap({ payload: {} });
    const financeRes = await client.xaiFinance({ payload: {} });
    assert.equal(xaiRes.ok, true);
    assert.equal(financeRes.ok, true);
  });

  it('AUD-65: formatQtyId and fallback prose render Indonesian quantities (1 kg, 0,23 kg) without breaking JSON numeric strings', () => {
    assert.equal(formatQtyId(1), '1');
    assert.equal(formatQtyId('1.000'), '1');
    assert.equal(formatQtyId(0.23), '0,23');
    assert.equal(formatQtyId(2.5), '2,5');
    assert.equal(formatQtyId(1250.5), '1.250,5');

    const recap = buildStatisticalXaiRecap({
      targetDate: '2026-12-15',
      context: {
        low_stock_ingredients: [
          {
            ingredient_id: BUNCIS_ID,
            name: 'Buncis',
            current_stock: 0.23,
            min_stock_threshold: 1,
            base_unit: 'kg',
          },
        ],
        expiring_batches: [],
        recent_waste_7d: [],
        predictions: [
          {
            ingredient_id: BUNCIS_ID,
            ingredient_name: 'Buncis',
            base_unit: 'kg',
            recommended_buy_qty: '1.000',
            predicted_usage: '0.230',
            unit_cost: 15000,
            estimated_subtotal: 15000,
            price_available: true,
            trend_pct: 5,
          },
        ],
      },
    });

    assert.equal(recap.explanations[0].recommended_buy_qty, '1.000');
    assert.match(recap.explanations[0].narrative, /Disarankan membeli 1 kg Buncis/);
    assert.match(recap.explanations[0].narrative, /0,23 kg/);
    assert.doesNotMatch(recap.explanations[0].narrative, /1\.000 kg/);
    assert.match(recap.shopping_bullets[0].bullet_text, /beli 1 kg/);
    assert.match(recap.shopping_bullets[0].bullet_text, /0,23 kg/);
    assert.match(recap.priority_actions[0].detail, /0,23 kg.*1 kg/);
  });
});

describe('AI & Jobs Endpoints (Phase H)', () => {
  it('RBAC (Variasi 1B): blocks unauthenticated (401) and allows staff operational access on AI & Jobs routes', async () => {
    const { app, staffToken } = createTestContext();

    const unauth = await request(app).post('/api/v1/ai/predict').send({});
    assert.equal(unauth.statusCode, 401);
    assert.equal(unauth.body.code, 'UNAUTHORIZED');

    const staffPredict = await request(app)
      .post('/api/v1/ai/predict')
      .set('Authorization', `Bearer ${staffToken}`)
      .send({});
    assert.equal(staffPredict.statusCode, 200);

    const staffLatest = await request(app)
      .get('/api/v1/ai/predict/latest')
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(staffLatest.statusCode, 200);

    const staffXai = await request(app)
      .post('/api/v1/ai/xai-recap')
      .set('Authorization', `Bearer ${staffToken}`)
      .send({});
    assert.equal(staffXai.statusCode, 200);

    const staffXaiFinance = await request(app)
      .post('/api/v1/ai/xai/finance')
      .set('Authorization', `Bearer ${staffToken}`)
      .send({});
    assert.equal(staffXaiFinance.statusCode, 200);

    const staffHistory = await request(app)
      .get('/api/v1/ai/history')
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(staffHistory.statusCode, 200);

    const staffJob = await request(app)
      .get('/api/v1/jobs/99999999-9999-4999-8999-999999999999')
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(staffJob.statusCode, 404);
  });

  it('AI-03 & Scheduled Refresh: falls back cleanly, serves Smart Cache, respects 1-day schedule with is_stale, and auto-refreshes after 24h', async () => {
    const { app, aiRepo, advanceHours, ownerToken } = createTestContext({ scheduleDays: 1 });

    const first = await request(app)
      .post('/api/v1/ai/predict')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({});
    assert.equal(first.statusCode, 200);
    assert.equal(first.body.data.source, 'statistical_fallback');
    assert.equal(first.body.data.cached, false);
    assert.equal(first.body.data.refresh_interval_days, 1);
    assert.ok(first.body.data.last_refreshed_at);
    assert.ok(first.body.data.next_scheduled_refresh_at);
    assert.equal(first.body.data.recommendations.length, 2);

    const cached = await request(app)
      .post('/api/v1/ai/predict')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({});
    assert.equal(cached.statusCode, 200);
    assert.equal(cached.body.data.cached, true);
    assert.equal(cached.body.data.history_id, first.body.data.history_id);
    assert.equal(aiRepo.history.length, 1);

    aiRepo.history[0].is_valid = false;
    const latestWithinSchedule = await request(app)
      .get('/api/v1/ai/predict/latest')
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(latestWithinSchedule.statusCode, 200);
    assert.equal(latestWithinSchedule.body.data.cached, true);
    assert.equal(latestWithinSchedule.body.data.is_stale, true);
    assert.equal(latestWithinSchedule.body.data.history_id, first.body.data.history_id);
    assert.equal(aiRepo.history.length, 1);

    advanceHours(25);
    const latestAfterSchedule = await request(app)
      .get('/api/v1/ai/predict/latest')
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(latestAfterSchedule.statusCode, 200);
    assert.equal(latestAfterSchedule.body.data.cached, false);
    assert.equal(latestAfterSchedule.body.data.is_stale, false);
    assert.notEqual(latestAfterSchedule.body.data.history_id, first.body.data.history_id);
    assert.equal(aiRepo.history.length, 2);
  });

  it('AI-01 & AI-02: integrates upstream ai_model, blocks hallucinated XAI ingredients, and returns 404 for unknown ingredient_id', async () => {
    const mockClient = createFastApiClient({
      baseUrl: 'http://127.0.0.1:8000',
      apiKey: 'internal-secret-key-minimum-32-chars-ok',
      fetchImpl: async (url) => {
        if (url.endsWith('/internal/v1/predict')) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                target_date: '2026-12-07',
                recommendations: [
                  {
                    ingredient_id: KENTANG_ID,
                    ingredient_name: 'Kentang Kupas',
                    base_unit: 'kg',
                    predicted_usage: 5.5,
                    recommended_buy_qty: 4.5,
                    confidence: 0.9,
                    reasoning: 'Prediksi model ML.',
                  },
                ],
                metadata: {
                  model_name: 'demand-model-v1',
                  provider: 'local-ml',
                  model_version: '1.0.0',
                  latency_ms: 120,
                },
              }),
          };
        }

        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              executive_summary: 'Disarankan beli Kentang Kupas dan Salmon Fiktif.',
              priority_actions: [],
              explanations: [
                {
                  ingredient_id: KENTANG_ID,
                  ingredient_name: 'Kentang Kupas',
                  base_unit: 'kg',
                  recommended_buy_qty: '4.500',
                  narrative: 'Stok tipis.',
                  factors: [],
                },
                {
                  ingredient_id: '99999999-9999-4999-8999-999999999999',
                  ingredient_name: 'Salmon Fiktif',
                  base_unit: 'kg',
                  recommended_buy_qty: '10.000',
                  narrative: 'Halusinasi LLM.',
                  factors: [],
                },
              ],
              guardrail_triggered: false,
              referenced_ingredients: ['Kentang Kupas', 'Salmon Fiktif'],
              metadata: {
                model_name: 'gemini-3.5-flash-lite',
                provider: 'google',
                prompt_version: 'xai-v1.0',
                latency_ms: 450,
              },
            }),
        };
      },
    });

    const { app, ownerToken } = createTestContext({ aiClient: mockClient });

    const predRes = await request(app)
      .post('/api/v1/ai/predict')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ target_date: '2026-12-07' });
    assert.equal(predRes.statusCode, 200);
    assert.equal(predRes.body.data.source, 'ai_model');
    assert.equal(predRes.body.data.recommendations[0].recommended_buy_qty, '4.500');

    const xaiRes = await request(app)
      .post('/api/v1/ai/xai-recap')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ target_date: '2026-12-07' });
    assert.equal(xaiRes.statusCode, 200);
    assert.equal(xaiRes.body.data.source, 'ai_model');
    assert.equal(xaiRes.body.data.guardrail_triggered, true);
    assert.equal(xaiRes.body.data.guardrail_reason, 'ungrounded_claim');
    assert.deepEqual(xaiRes.body.data.referenced_ingredients, ['Kentang Kupas']);
    assert.equal(xaiRes.body.data.explanations.length, 1);

    const notFoundXai = await request(app)
      .post('/api/v1/ai/xai-recap')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ ingredient_id: '99999999-9999-4999-8999-999999999999' });
    assert.equal(notFoundXai.statusCode, 404);
    assert.equal(notFoundXai.body.code, 'INGREDIENT_NOT_FOUND');
  });

  it('SEC-01, History, Jobs polling, and per-user AI rate limit (429 + Retry-After)', async () => {
    const { app, ownerToken } = createTestContext({
      aiRateLimiter: createAiRateLimiter({ windowMs: 60_000, limit: 2 }),
    });

    const sqliSort = await request(app)
      .get('/api/v1/ai/history?sort=created_at;DROP%20TABLE%20users;--')
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(sqliSort.statusCode, 400);
    assert.equal(sqliSort.body.code, 'VALIDATION_ERROR');

    const r1 = await request(app)
      .post('/api/v1/ai/predict')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({});
    assert.equal(r1.statusCode, 200);
    const jobId = r1.body.data.history_id;

    const r2 = await request(app)
      .post('/api/v1/ai/xai-recap')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({});
    assert.equal(r2.statusCode, 200);

    const limited = await request(app)
      .post('/api/v1/ai/predict')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({});
    assert.equal(limited.statusCode, 429);
    assert.equal(limited.body.code, 'TOO_MANY_REQUESTS');
    assert.ok(limited.headers['retry-after']);

    const historyRes = await request(app)
      .get('/api/v1/ai/history?request_type=prediction')
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(historyRes.statusCode, 200);
    assert.equal(historyRes.body.meta.total, 1);

    const jobRes = await request(app)
      .get(`/api/v1/jobs/${jobId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(jobRes.statusCode, 200);
    assert.equal(jobRes.body.data.state, 'succeeded');
    assert.equal(jobRes.body.data.progress, 100);

    const missingJob = await request(app)
      .get('/api/v1/jobs/99999999-9999-4999-8999-999999999999')
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(missingJob.statusCode, 404);
    assert.equal(missingJob.body.code, 'JOB_NOT_FOUND');
  });

  it('Batch 1 (XAI Finance): enforces RBAC, caches FastAPI output, and handles fallback & cold-start sparse data', async () => {
    let upstreamCalls = 0;
    const mockClient = createFastApiClient({
      baseUrl: 'http://127.0.0.1:8000',
      apiKey: 'internal-secret-key-minimum-32-chars-ok',
      fetchImpl: async (url) => {
        if (url.endsWith('/internal/v1/xai/finance')) {
          upstreamCalls += 1;
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                target_date: '2026-12-06',
                headline: 'Arus kas harian surplus Rp1.600.000, lebih tinggi 33,33% dibanding rata-rata 7 hari.',
                staff_report_summary: 'Total pemasukan Rp2.450.000 dan pengeluaran Rp850.000.',
                highlights: [
                  {
                    topic: 'income',
                    label: 'Pemasukan Harian',
                    value_formatted: 'Rp2.450.000',
                    comparison_to_7d: '+16,67% vs rata-rata 7 hari',
                    direction: 'up',
                    detail: 'Didominasi Penjualan via QRIS (61,2%).',
                  },
                ],
                notes_for_owner: ['Periksa settlement QRIS harian.'],
                data_status: 'sufficient',
                guardrail_triggered: false,
                guardrail_reason: null,
                metadata: {
                  model_name: 'gemini-3.5-flash-lite',
                  provider: 'google',
                  prompt_version: 'xai-finance-v1.0',
                  latency_ms: 510,
                },
              }),
          };
        }
        throw new Error('Unexpected URL');
      },
    });

    const { app, ownerToken } = createTestContext({ aiClient: mockClient });

    const unauthFinance = await request(app)
      .post('/api/v1/ai/xai/finance')
      .send({});
    assert.equal(unauthFinance.statusCode, 401);

    const futureRejected = await request(app)
      .post('/api/v1/ai/xai/finance')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ target_date: '2026-12-08' });
    assert.equal(futureRejected.statusCode, 400);
    assert.equal(futureRejected.body.code, 'VALIDATION_ERROR');

    const first = await request(app)
      .post('/api/v1/ai/xai/finance')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({});
    assert.equal(first.statusCode, 200);
    assert.equal(first.body.data.source, 'ai_model');
    assert.equal(first.body.data.cached, false);
    assert.equal(first.body.data.data_status, 'sufficient');
    assert.equal(upstreamCalls, 1);

    const secondCached = await request(app)
      .post('/api/v1/ai/xai/finance')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({});
    assert.equal(secondCached.statusCode, 200);
    assert.equal(secondCached.body.data.cached, true);
    assert.equal(secondCached.body.data.history_id, first.body.data.history_id);
    assert.equal(upstreamCalls, 1);

    const refreshed = await request(app)
      .post('/api/v1/ai/xai/finance')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ force_refresh: true });
    assert.equal(refreshed.statusCode, 200);
    assert.equal(refreshed.body.data.cached, false);
    assert.equal(upstreamCalls, 2);

    const offlineCtx = createTestContext({
      financeContextOverride: (targetDate) => ({
        target_date: targetDate,
        timezone: 'Asia/Makassar',
        daily_summary: {
          total_income: 500000,
          total_expense: 0,
          net_cashflow: 500000,
          income_tx_count: 1,
          expense_tx_count: 0,
          avg_income_per_tx: 500000,
          avg_expense_per_tx: 0,
          income_by_category: [{ category: 'Penjualan', amount: 500000, tx_count: 1, share_pct: 100 }],
          expense_by_category: [],
          by_payment_method: [],
        },
        baseline_7d: {
          window_start: '2026-11-29',
          window_end: '2026-12-05',
          active_days_count: 1,
          avg_daily_income: 0,
          avg_daily_expense: 0,
          avg_daily_net_cashflow: 0,
          income_delta_pct: null,
          expense_delta_pct: null,
          net_delta_pct: null,
        },
      }),
    });

    const sparseRes = await request(offlineCtx.app)
      .post('/api/v1/ai/xai/finance')
      .set('Authorization', `Bearer ${offlineCtx.ownerToken}`)
      .send({});
    assert.equal(sparseRes.statusCode, 200);
    assert.equal(sparseRes.body.data.source, 'statistical_fallback');
    assert.equal(sparseRes.body.data.data_status, 'sparse');
    assert.equal(sparseRes.body.data.guardrail_triggered, true);
    assert.equal(sparseRes.body.data.guardrail_reason, 'insufficient_context');

    const emptyFallback = buildStatisticalXaiFinance({
      targetDate: '2026-12-06',
      context: {
        daily_summary: { income_tx_count: 0, expense_tx_count: 0 },
        baseline_7d: { active_days_count: 0 },
      },
    });
    assert.equal(emptyFallback.data_status, 'empty');
    assert.equal(emptyFallback.guardrail_triggered, true);
  });

  it('Batch 2 XAI Prediksi Belanja: computes deterministic default_unit_cost subtotals, enforces null-price guard, and reuses prediction cache', async () => {
    const pricedIngredients = [
      {
        ingredient_id: KENTANG_ID,
        name: 'Kentang Kupas',
        base_unit: 'kg',
        shelf_life_days: 7,
        min_stock_threshold: 3,
        default_unit_cost: 18000,
        current_stock: 2,
        expiring_soon_qty: 0.5,
        daily_history: [
          { date: '2026-11-30', used_qty: 4, wasted_qty: 0, in_qty: 10 },
          { date: '2026-11-23', used_qty: 5, wasted_qty: 0, in_qty: 0 },
        ],
      },
      {
        ingredient_id: BUNCIS_ID,
        name: 'Buncis Segar',
        base_unit: 'kg',
        shelf_life_days: 4,
        min_stock_threshold: 2,
        default_unit_cost: null,
        current_stock: 0.5,
        expiring_soon_qty: 0,
        daily_history: [{ date: '2026-11-30', used_qty: 2, wasted_qty: 0, in_qty: 5 }],
      },
    ];

    let capturedUpstreamPayload = null;
    const mockClient = createFastApiClient({
      baseUrl: 'http://127.0.0.1:8000',
      apiKey: 'internal-secret-key-minimum-32-chars-ok',
      fetchImpl: async (url, options) => {
        if (url.endsWith('/internal/v1/xai-recap')) {
          capturedUpstreamPayload = JSON.parse(options.body);
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                executive_summary: 'Disarankan beli 2 bahan dengan anggaran parsial Rp81.000.',
                budget_overview: {
                  total_items_to_buy: 2,
                  total_estimated_budget: 81000,
                  has_unpriced_items: true,
                  note: 'Sebagian bahan belum memiliki harga acuan.',
                },
                shopping_bullets: [
                  {
                    ingredient_id: KENTANG_ID,
                    ingredient_name: 'Kentang Kupas',
                    recommended_buy_qty: 4.5,
                    base_unit: 'kg',
                    unit_cost: 18000,
                    estimated_subtotal: 81000,
                    price_available: true,
                    bullet_text: 'Kentang Kupas: beli 4,5 kg x Rp18.000/kg = Rp81.000.',
                  },
                  {
                    ingredient_id: BUNCIS_ID,
                    ingredient_name: 'Buncis Segar',
                    recommended_buy_qty: 1.5,
                    base_unit: 'kg',
                    unit_cost: null,
                    estimated_subtotal: null,
                    price_available: false,
                    bullet_text: 'Buncis Segar: beli 1,5 kg (Harga belum tersedia).',
                  },
                ],
                priority_actions: [],
                explanations: [
                  {
                    ingredient_id: KENTANG_ID,
                    ingredient_name: 'Kentang Kupas',
                    base_unit: 'kg',
                    recommended_buy_qty: 4.5,
                    narrative: 'Stok tipis.',
                    factors: [],
                  },
                ],
                guardrail_triggered: false,
                guardrail_reason: null,
                referenced_ingredients: ['Buncis Segar', 'Kentang Kupas'],
                metadata: {
                  model_name: 'xai-recap-deterministic-v2',
                  provider: 'fastapi-local',
                  prompt_version: 'xai-recap-v2.0',
                  latency_ms: 15,
                },
              }),
          };
        }
        return { ok: false, status: 503, text: async () => '' };
      },
    });

    const ctx = createTestContext({ aiClient: mockClient });
    ctx.aiRepo.getPredictionIngredientsContext = async ({ ingredientIds = null } = {}) =>
      Array.isArray(ingredientIds) && ingredientIds.length > 0
        ? pricedIngredients.filter((item) => ingredientIds.includes(item.ingredient_id))
        : pricedIngredients;

    await ctx.aiRepo.saveHistoryRecord({
      userId: OWNER_ID,
      requestType: 'prediction',
      inputPayload: { cache_key: 'pred:2026-12-07:all', scope: 'all', target_date: '2026-12-07' },
      responseData: {
        target_date: '2026-12-07',
        recommendations: [
          {
            ingredient_id: KENTANG_ID,
            ingredient_name: 'Kentang Kupas',
            base_unit: 'kg',
            current_stock: 1.5,
            predicted_usage: 5.8,
            recommended_buy_qty: '4.500',
          },
          {
            ingredient_id: BUNCIS_ID,
            ingredient_name: 'Buncis Segar',
            base_unit: 'kg',
            current_stock: 0.5,
            predicted_usage: 2,
            recommended_buy_qty: '1.500',
          },
        ],
      },
      source: 'ai_model',
      status: 'succeeded',
      isValid: true,
    });

    const res = await request(ctx.app)
      .post('/api/v1/ai/xai-recap')
      .set('Authorization', `Bearer ${ctx.ownerToken}`)
      .send({ target_date: '2026-12-07' });

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.source, 'statistical_fallback');
    assert.equal(res.body.data.target_date, '2026-12-07');
    assert.equal(res.body.data.budget_overview.total_estimated_budget, 81000);
    assert.equal(res.body.data.budget_overview.has_unpriced_items, true);
    assert.equal(res.body.data.shopping_bullets.length, 2);

    assert.equal(capturedUpstreamPayload.context.budget_summary.total_items_to_buy, 2);
    assert.equal(capturedUpstreamPayload.context.budget_summary.priced_items_count, 1);
    assert.equal(capturedUpstreamPayload.context.budget_summary.unpriced_items_count, 1);
    assert.equal(capturedUpstreamPayload.context.budget_summary.total_estimated_budget, 81000);
    assert.equal(capturedUpstreamPayload.context.predictions[0].estimated_subtotal, 81000);
    assert.equal(capturedUpstreamPayload.context.predictions[1].unit_cost, null);
    assert.equal(capturedUpstreamPayload.context.predictions[1].estimated_subtotal, null);
    assert.equal(capturedUpstreamPayload.context.predictions[1].price_available, false);

    const offlineCtx = createTestContext();
    offlineCtx.aiRepo.getPredictionIngredientsContext = ctx.aiRepo.getPredictionIngredientsContext;
    const offlineRes = await request(offlineCtx.app)
      .post('/api/v1/ai/xai-recap')
      .set('Authorization', `Bearer ${offlineCtx.ownerToken}`)
      .send({ target_date: '2026-12-07' });
    assert.equal(offlineRes.statusCode, 200);
    assert.equal(offlineRes.body.data.source, 'statistical_fallback');
    assert.equal(offlineRes.body.data.budget_overview.has_unpriced_items, true);
    assert.ok(offlineRes.body.data.shopping_bullets.length >= 1);
  });

  it('AUD-05: GET /api/v1/jobs/:job_id blocks staff from accessing another user job (403) while allowing owner', async () => {
    const { app, ownerToken, staffToken } = createTestContext();

    const ownerPred = await request(app)
      .post('/api/v1/ai/predict')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({});
    assert.equal(ownerPred.statusCode, 200);
    const ownerJobId = ownerPred.body.data.history_id;

    const staffBlocked = await request(app)
      .get(`/api/v1/jobs/${ownerJobId}`)
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(staffBlocked.statusCode, 403);
    assert.equal(staffBlocked.body.code, 'FORBIDDEN');

    const ownerAllowed = await request(app)
      .get(`/api/v1/jobs/${ownerJobId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(ownerAllowed.statusCode, 200);
  });

  it('AUD-31: GET /api/v1/ai/predict/latest refreshes automatically after WITA midnight even within 24h', async () => {
    const { app, advanceHours, ownerToken } = createTestContext({ scheduleDays: 1 });

    // 2026-12-06 09:00 WITA -> target_date 2026-12-07
    const day1 = await request(app)
      .post('/api/v1/ai/predict')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({});
    assert.equal(day1.statusCode, 200);
    assert.equal(day1.body.data.target_date, '2026-12-07');

    // Maju 16 jam -> 2026-12-07 01:00 WITA (masih < 24 jam, namun sudah lewat 00:00 WITA)
    advanceHours(16);
    const afterMidnight = await request(app)
      .get('/api/v1/ai/predict/latest')
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(afterMidnight.statusCode, 200);
    assert.equal(afterMidnight.body.data.cached, false);
    assert.equal(afterMidnight.body.data.target_date, '2026-12-08');
  });
});