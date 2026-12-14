process.env.LOG_LEVEL = 'silent';
process.env.JWT_ACCESS_SECRET = 'test-access-secret-minimum-32-characters-long-123456';
process.env.JWT_REFRESH_SECRET = 'test-refresh-secret-minimum-32-characters-long-123456';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { createApp } = require('../src/app');
const { createAuthenticate } = require('../src/middlewares/auth');
const { signAccessToken } = require('../src/utils/jwt');
const { DS_TOKEN_AUDIENCE, DS_TOKEN_ISSUER, signDsEmbedToken } = require('../src/utils/streamlit');
const TEST_DS_SECRET = 'test-ds-dedicated-secret-minimum-32-characters-987654';
const { computeWasteRatePct, computeValueBasedWasteRate, formatTopMenuRow } = require('../src/services/dashboard/repositories/dashboardRepository');

const OWNER_ID = '11111111-1111-4111-8111-111111111111';
const STAFF_ID = '22222222-2222-4222-8222-222222222222';
const KENTANG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';

function createFakeDashboardRepository() {
  const calls = {
    summary: [],
    analytics: [],
  };

  return {
    calls,
    async getSummary({ startDate, endDate } = {}) {
      calls.summary.push({ startDate, endDate });
      return {
        total_active_ingredients: 8,
        low_stock_count: 2,
        warning_batches_count: 1,
        expired_batches_count: 1,
        total_wasted_qty_period: '0.600',
        total_wasted_value_period: '24000.00',
        waste_rate_pct: 16.7,
        total_portions_sold_period: 120,
        total_transactions_period: 45,
        top_menus: [
          {
            menu_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
            menu_name: 'Chicken Steak Single BBQ',
            category: 'Makanan',
            total_portions: 50,
            total_revenue: '1000000.00',
          },
        ],
        recent_activities: [
          {
            activity_type: 'stock_mutation',
            summary: 'Pemakaian 3.000 kg Kentang',
            actor_name: 'Yulia Agustin',
            created_at: '2026-12-05T18:20:00.000Z',
          },
        ],
      };
    },
    async getAnalytics({ startDate, endDate, ingredientId } = {}) {
      calls.analytics.push({ startDate, endDate, ingredientId });
      return {
        timezone: 'Asia/Makassar',
        daily_trends: [
          {
            date_wita: '2026-12-06',
            ingredient_id: ingredientId || KENTANG_ID,
            ingredient_name: 'Kentang',
            total_in: '17.000',
            total_used: '3.000',
            total_wasted: '0.500',
          },
        ],
      };
    },
  };
}

function createTestContext({
  checkDb = async () => ({ status: 'up' }),
  checkAi = async () => ({ status: 'up' }),
  checkStreamlit = async () => ({ status: 'skipped' }),
  streamlitBaseUrl = '',
} = {}) {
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

  const dashboardRepo = createFakeDashboardRepository();
  const authenticateMiddleware = createAuthenticate({
    findUserById: async (id) => users.find((u) => u.id === id) || null,
  });

  const app = createApp({
    checkDb,
    checkAi,
    checkStreamlit,
    streamlitBaseUrl,
    dsTokenSecret: TEST_DS_SECRET,
    dashboardRepository: dashboardRepo,
    authenticateMiddleware,
  });

  return {
    app,
    dashboardRepo,
    ownerToken: signAccessToken(users[0]).token,
    staffToken: signAccessToken(users[1]).token,
  };
}

describe('Dashboard Endpoints (Phase G & H)', () => {
  it('RBAC (Variasi 1B): blocks unauthenticated (401) and allows staff operational access on dashboard routes', async () => {
    const { app, staffToken } = createTestContext();

    const unauthSummary = await request(app).get('/api/v1/dashboard/summary');
    assert.equal(unauthSummary.statusCode, 401);
    assert.equal(unauthSummary.body.code, 'UNAUTHORIZED');

    const staffSummary = await request(app)
      .get('/api/v1/dashboard/summary')
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(staffSummary.statusCode, 200);

    const staffAnalytics = await request(app)
      .get('/api/v1/dashboard/analytics')
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(staffAnalytics.statusCode, 200);

    const staffDsToken = await request(app)
      .get('/api/v1/dashboard/ds-token')
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(staffDsToken.statusCode, 200);
  });

  it('DASH-01: GET /api/v1/dashboard/summary returns KPIs and validates calendar date ranges', async () => {
    const { app, dashboardRepo, ownerToken } = createTestContext();

    const okRes = await request(app)
      .get('/api/v1/dashboard/summary?start_date=2026-12-01&end_date=2026-12-06')
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.body.status, 'success');
    assert.equal(okRes.body.data.total_active_ingredients, 8);
    assert.equal(okRes.body.data.warning_batches_count, 1);
    assert.equal(okRes.body.data.total_wasted_qty_period, '0.600');
    assert.equal(okRes.body.data.total_wasted_value_period, '24000.00');
    assert.equal(okRes.body.data.waste_rate_pct, 16.7);
    assert.equal(okRes.body.data.total_portions_sold_period, 120);
    assert.equal(okRes.body.data.total_transactions_period, 45);
    assert.equal(okRes.body.data.top_menus.length, 1);
    assert.equal(okRes.body.data.top_menus[0].menu_name, 'Chicken Steak Single BBQ');
    assert.equal(okRes.body.data.recent_activities.length, 1);
    assert.deepEqual(dashboardRepo.calls.summary[0], {
      startDate: '2026-12-01',
      endDate: '2026-12-06',
    });

    const badDate = await request(app)
      .get('/api/v1/dashboard/summary?start_date=2026-02-30')
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(badDate.statusCode, 400);
    assert.equal(badDate.body.code, 'VALIDATION_ERROR');

    const invertedRange = await request(app)
      .get('/api/v1/dashboard/summary?start_date=2026-12-07&end_date=2026-12-01')
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(invertedRange.statusCode, 400);
    assert.equal(invertedRange.body.code, 'VALIDATION_ERROR');
  });

  it('GET /api/v1/dashboard/analytics returns WITA trends and rejects invalid ingredient_id or inverted dates', async () => {
    const { app, dashboardRepo, ownerToken } = createTestContext();

    const okRes = await request(app)
      .get(`/api/v1/dashboard/analytics?start_date=2026-12-01&end_date=2026-12-06&ingredient_id=${KENTANG_ID}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.body.data.timezone, 'Asia/Makassar');
    assert.equal(okRes.body.data.daily_trends[0].date_wita, '2026-12-06');
    assert.equal(okRes.body.data.daily_trends[0].total_in, '17.000');
    assert.deepEqual(dashboardRepo.calls.analytics[0], {
      startDate: '2026-12-01',
      endDate: '2026-12-06',
      ingredientId: KENTANG_ID,
    });

    const badUuid = await request(app)
      .get('/api/v1/dashboard/analytics?ingredient_id=bukan-uuid')
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(badUuid.statusCode, 400);
    assert.equal(badUuid.body.code, 'VALIDATION_ERROR');

    const invertedRange = await request(app)
      .get('/api/v1/dashboard/analytics?start_date=2026-12-10&end_date=2026-12-01')
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(invertedRange.statusCode, 400);
    assert.equal(invertedRange.body.code, 'VALIDATION_ERROR');
  });

  it('DASH-02: keeps /api/v1/dashboard/ds-token and /ready at 200 degraded when Streamlit is down', async () => {
    const { app, ownerToken } = createTestContext({
      checkStreamlit: async () => ({ status: 'down' }),
      streamlitBaseUrl: 'https://ds.lapaksteak.example.com',
    });

    const dsRes = await request(app)
      .get('/api/v1/dashboard/ds-token')
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(dsRes.statusCode, 200);
    assert.equal(dsRes.body.data.streamlit_status, 'degraded');
    assert.equal(dsRes.body.data.embed_url, null);
    assert.equal(dsRes.body.data.expires_in_seconds, 0);

    const readyRes = await request(app).get('/ready');
    assert.equal(readyRes.statusCode, 200);
    assert.equal(readyRes.body.data.status, 'degraded');
    assert.equal(readyRes.body.data.checks.streamlit, 'down');
  });

  it('DASH-02: signs short-lived HS256 ds-token (<= 300s) with embed URL when Streamlit is up', async () => {
    const { app, ownerToken } = createTestContext({
      checkStreamlit: async () => ({ status: 'up' }),
      streamlitBaseUrl: 'https://ds.lapaksteak.example.com',
    });

    const dsRes = await request(app)
      .get('/api/v1/dashboard/ds-token?halaman=ringkasan')
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(dsRes.statusCode, 200);
    assert.equal(dsRes.body.data.streamlit_status, 'ok');
    assert.ok(dsRes.body.data.expires_in_seconds > 0 && dsRes.body.data.expires_in_seconds <= 300);

    const parsedUrl = new URL(dsRes.body.data.embed_url);
    assert.equal(parsedUrl.searchParams.get('embed'), 'true');
    assert.equal(parsedUrl.searchParams.get('halaman'), 'ringkasan');

    const signedToken = parsedUrl.searchParams.get('token');
    const decoded = jwt.verify(signedToken, TEST_DS_SECRET, {
      algorithms: ['HS256'],
      issuer: DS_TOKEN_ISSUER,
      audience: DS_TOKEN_AUDIENCE,
    });
    assert.equal(decoded.sub, OWNER_ID);
    assert.equal(decoded.role, 'owner');
    assert.equal(decoded.scope, 'ds:embed');
  });

  it('Native DS Analytics helpers compute exact waste_rate_pct and format top_menus cleanly', () => {
    assert.equal(computeWasteRatePct('0', '0'), 0);
    assert.equal(computeWasteRatePct('0', '5.000'), 0);
    assert.equal(computeWasteRatePct('1.000', '3.000'), 25);
    assert.equal(computeWasteRatePct('1.000', '2.000'), 33.3);
    assert.equal(computeWasteRatePct('2.500', '0'), 100);

    const formatted = formatTopMenuRow({
      menu_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
      menu_name: 'Burger Lapak Spesial',
      category: 'Makanan',
      total_portions: '177',
      total_revenue: '4425000',
    });
    assert.deepEqual(formatted, {
      menu_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
      menu_name: 'Burger Lapak Spesial',
      category: 'Makanan',
      total_portions: 177,
      total_revenue: '4425000.00',
    });
  });

  it('AUD-08: signDsEmbedToken refuses signing without dedicated DS_TOKEN_SECRET (no fallback to JWT_ACCESS_SECRET)', () => {
    assert.throws(
      () =>
        signDsEmbedToken({
          user: { id: OWNER_ID, username: 'yulia', role: 'owner' },
          secret: '',
        }),
      /DS_TOKEN_SECRET wajib dikonfigurasi terpisah/,
    );
  });

  it('AUD-07: computeValueBasedWasteRate computes Rupiah-based ratio without kg/pcs unit mixing and falls back when unpriced', () => {
    const rpRate = computeValueBasedWasteRate({
      wastedValue: '50000.00',
      usedValue: '5000.00',
      wastedQty: '1.000',
      usedQty: '10.000',
    });
    assert.deepEqual(rpRate, { wasteRatePct: 90.9, basis: 'value_rp' });

    const fallbackRate = computeValueBasedWasteRate({
      wastedValue: '0.00',
      usedValue: '0.00',
      wastedQty: '1.000',
      usedQty: '3.000',
    });
    assert.deepEqual(fallbackRate, { wasteRatePct: 25, basis: 'qty_fallback' });
  });
});