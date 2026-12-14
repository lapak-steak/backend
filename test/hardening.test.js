process.env.LOG_LEVEL = 'silent';

const crypto = require('node:crypto');
const http = require('node:http');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');
const { createApp } = require('../src/app');
const { cleanupExpiredRecords } = require('../src/config/database');
const { assertProductionConfig } = require('../src/config/productionGuard');
const {
  DEFAULT_COMPLETED_TTL_HOURS,
  DEFAULT_PROCESSING_TTL_SECONDS,
  createIdempotencyMiddleware,
} = require('../src/middlewares/idempotency');
const { createApiRateLimiter } = require('../src/middlewares/rateLimiter');
const { menuBodySchema } = require('../src/services/menus/validator/schema');

const STRONG_ACCESS_SECRET = 'ProdAccessSecret#2026!Random9876543210AbCdEf';
const STRONG_REFRESH_SECRET = 'ProdRefreshSecret#2026!Random0123456789ZyXwVu';
const STRONG_INTERNAL_KEY = 'ProdInternalApiKey#2026!Random5678901234MnOpQr';
const STRONG_DS_SECRET = 'ProdDsTokenSecret#2026!Random4321098765GhIjKl';

describe('Production Hardening', () => {
  it('assertProductionConfig lolos di development/test meski env belum lengkap', () => {
    assert.equal(
      assertProductionConfig({
        isProduction: false,
        databaseUrl: '',
        jwtAccessSecret: '',
        jwtRefreshSecret: '',
        corsOrigins: [],
      }),
      true,
    );
  });

  it('assertProductionConfig menolak konfigurasi produksi yang lemah, placeholder, atau localhost', () => {
    assert.throws(
      () =>
        assertProductionConfig({
          isProduction: true,
          databaseUrl: '',
          jwtAccessSecret: 'short',
          jwtRefreshSecret: 'short',
          corsOrigins: ['*'],
        }),
      /Konfigurasi produksi tidak valid/,
    );

    assert.throws(
      () =>
        assertProductionConfig({
          isProduction: true,
          databaseUrl: 'postgresql://user:pass@host:5432/db',
          jwtAccessSecret: STRONG_ACCESS_SECRET,
          jwtRefreshSecret: STRONG_ACCESS_SECRET,
          corsOrigins: ['https://lapaksteak.example.com'],
        }),
      /tidak boleh sama/,
    );

    assert.throws(
      () =>
        assertProductionConfig({
          isProduction: true,
          databaseUrl: 'postgresql://user:pass@host:5432/db',
          jwtAccessSecret: 'change_me_min_32_chars_placeholder_value_12345',
          jwtRefreshSecret: 'a'.repeat(48),
          corsOrigins: ['http://localhost:5173'],
        }),
      /placeholder\/lemah.*HTTPS non-localhost/,
    );
  });

  it('assertProductionConfig mewajibkan INTERNAL_API_KEY saat AI aktif dan DS_TOKEN_SECRET terpisah saat Streamlit aktif', () => {
    assert.throws(
      () =>
        assertProductionConfig({
          isProduction: true,
          databaseUrl: 'postgresql://user:pass@host:5432/db',
          jwtAccessSecret: STRONG_ACCESS_SECRET,
          jwtRefreshSecret: STRONG_REFRESH_SECRET,
          corsOrigins: ['https://lapaksteak.example.com'],
          aiServiceUrl: 'https://ai.lapaksteak.example.com',
          internalApiKey: '',
        }),
      /INTERNAL_API_KEY wajib diisi/,
    );

    assert.throws(
      () =>
        assertProductionConfig({
          isProduction: true,
          databaseUrl: 'postgresql://user:pass@host:5432/db',
          jwtAccessSecret: STRONG_ACCESS_SECRET,
          jwtRefreshSecret: STRONG_REFRESH_SECRET,
          corsOrigins: ['https://lapaksteak.example.com'],
          streamlitDashboardUrl: 'https://ds.lapaksteak.example.com',
          dsTokenSecret: STRONG_ACCESS_SECRET,
        }),
      /DS_TOKEN_SECRET tidak boleh sama dengan JWT_ACCESS_SECRET/,
    );
  });

  it('assertProductionConfig meloloskan konfigurasi produksi yang valid', () => {
    assert.equal(
      assertProductionConfig({
        isProduction: true,
        databaseUrl: 'postgresql://user:pass@host:5432/db',
        jwtAccessSecret: STRONG_ACCESS_SECRET,
        jwtRefreshSecret: STRONG_REFRESH_SECRET,
        corsOrigins: ['https://lapaksteak.example.com'],
        aiServiceUrl: 'https://ai.lapaksteak.example.com',
        internalApiKey: STRONG_INTERNAL_KEY,
        streamlitDashboardUrl: 'https://ds.lapaksteak.example.com',
        dsTokenSecret: STRONG_DS_SECRET,
      }),
      true,
    );
  });

  it('cleanupExpiredRecords melewati dengan aman jika pool null dan menghapus baris kedaluwarsa saat pool tersedia', async () => {
    const skipped = await cleanupExpiredRecords(null);
    assert.deepEqual(skipped, {
      skipped: true,
      deletedIdempotencyKeys: 0,
      deletedAuthTokens: 0,
    });

    const queries = [];
    const mockPool = {
      async query(sql) {
        queries.push(sql);
        return { rowCount: queries.length === 1 ? 3 : 5 };
      },
    };

    const result = await cleanupExpiredRecords(mockPool);
    assert.deepEqual(result, {
      skipped: false,
      deletedIdempotencyKeys: 3,
      deletedAuthTokens: 5,
    });
    assert.equal(queries.length, 2);
    assert.match(queries[0], /DELETE FROM idempotency_keys/i);
    assert.match(queries[1], /DELETE FROM authentications/i);
  });

  it('menuBodySchema menerima image_url aman (null, /menu/*, http/https) dan menolak skema berbahaya', () => {
    const validUrls = [
      null,
      '',
      '/menu/chicken-single.png',
      '/menu/es-teh.webp',
      'https://your-project.supabase.co/storage/v1/object/public/menu-images/abc.webp',
    ];

    for (const url of validUrls) {
      const { error } = menuBodySchema.validate({
        name: 'Chicken Steak Test',
        category: 'Makanan',
        price: 20000,
        image_url: url,
      });
      assert.equal(error, undefined, `Seharusnya valid untuk image_url: ${String(url)}`);
    }

    const invalidUrls = [
      'javascript:alert(1)',
      'data:image/svg+xml,<svg/>',
      '/etc/passwd',
      'ftp://example.com/foto.png',
      '/menu/../../secret.png',
    ];

    for (const url of invalidUrls) {
      const { error } = menuBodySchema.validate({
        name: 'Chicken Steak Test',
        category: 'Makanan',
        price: 20000,
        image_url: url,
      });
      assert.ok(error, `Seharusnya ditolak untuk image_url: ${url}`);
    }
  });

  it('global API rate limiter membatasi /api/v1 dengan 429 + Retry-After tanpa memblokir /health', async () => {
    const app = createApp({
      enableApiDocs: true,
      apiRateLimiter: createApiRateLimiter({ windowMs: 60_000, limit: 2 }),
    });

    const first = await request(app).get('/api/v1/openapi.yaml');
    const second = await request(app).get('/api/v1/openapi.yaml');
    const third = await request(app).get('/api/v1/openapi.yaml');

    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(third.status, 429);
    assert.equal(third.body.code, 'TOO_MANY_REQUESTS');
    assert.ok(Number(third.headers['retry-after']) >= 1);

    const health = await request(app).get('/health');
    assert.equal(health.status, 200);
    assert.equal(health.body.data.status, 'ok');
  });

  it('AUD-02: idempotency menahan lock saat klien putus di tengah transaksi, menolak retry in-flight (409), dan me-replay 201 setelah selesai', async () => {
    assert.equal(DEFAULT_PROCESSING_TTL_SECONDS, 90);
    assert.equal(DEFAULT_COMPLETED_TTL_HOURS, 24);

    const records = new Map();
    const store = {
      async claim({ userId, key, endpoint, requestHash }) {
        const ck = `${userId}:${key}`;
        const existing = records.get(ck);
        if (existing) {
          return { claimed: false, existing: { ...existing } };
        }
        records.set(ck, {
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
        if (existing && existing.status === 'processing') {
          existing.status = 'completed';
          existing.response_status = responseStatus;
          existing.response_body = responseBody;
        }
      },
      async release({ userId, key }) {
        const ck = `${userId}:${key}`;
        const existing = records.get(ck);
        if (existing && existing.status === 'processing') {
          records.delete(ck);
        }
      },
    };

    let dbExecutions = 0;
    let releaseHandler;
    let signalHandlerStarted;
    const handlerStarted = new Promise((resolve) => {
      signalHandlerStarted = resolve;
    });
    const handlerGate = new Promise((resolve) => {
      releaseHandler = resolve;
    });

    const testApp = express();
    testApp.use(express.json());
    testApp.use((req, _res, next) => {
      req.user = { id: '11111111-1111-4111-8111-111111111111', role: 'owner' };
      next();
    });
    testApp.post('/mutate', createIdempotencyMiddleware({ store }), async (_req, res) => {
      dbExecutions += 1;
      signalHandlerStarted();
      await handlerGate;
      return res.status(201).json({ status: 'success', data: { tx_id: `tx-${dbExecutions}` } });
    });
    testApp.use((err, _req, res, _next) => {
      res.status(err.statusCode || 500).json({ status: 'fail', code: err.code || 'ERROR' });
    });

    const server = http.createServer(testApp);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const idemKey = crypto.randomUUID();
    const payload = JSON.stringify({ amount: 50000 });

    try {
      const abortedReq = http.request({
        hostname: '127.0.0.1',
        port,
        path: '/mutate',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          'Idempotency-Key': idemKey,
          Connection: 'close',
        },
      });
      abortedReq.on('error', () => {});
      abortedReq.write(payload);
      abortedReq.end();

      await handlerStarted;
      abortedReq.destroy();
      await new Promise((resolve) => setTimeout(resolve, 40));

      const inFlightRetry = await request(testApp)
        .post('/mutate')
        .set('Idempotency-Key', idemKey)
        .send({ amount: 50000 });
      assert.equal(inFlightRetry.status, 409);
      assert.equal(inFlightRetry.body.code, 'IDEMPOTENCY_IN_PROGRESS');
      assert.equal(dbExecutions, 1);

      releaseHandler();
      await new Promise((resolve) => setTimeout(resolve, 40));

      const replayed = await request(testApp)
        .post('/mutate')
        .set('Idempotency-Key', idemKey)
        .send({ amount: 50000 });
      assert.equal(replayed.status, 201);
      assert.equal(replayed.headers['idempotency-replayed'], 'true');
      assert.equal(replayed.body.data.tx_id, 'tx-1');
      assert.equal(dbExecutions, 1);
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});