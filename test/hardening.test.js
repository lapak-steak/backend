process.env.LOG_LEVEL = 'silent';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { createApp } = require('../src/app');
const { cleanupExpiredRecords } = require('../src/config/database');
const { assertProductionConfig } = require('../src/config/productionGuard');
const { createApiRateLimiter } = require('../src/middlewares/rateLimiter');
const { menuBodySchema } = require('../src/services/menus/validator/schema');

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

  it('assertProductionConfig menolak konfigurasi produksi yang lemah atau tidak lengkap', () => {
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

    const sameSecret = 'a'.repeat(40);
    assert.throws(
      () =>
        assertProductionConfig({
          isProduction: true,
          databaseUrl: 'postgresql://user:pass@host:5432/db',
          jwtAccessSecret: sameSecret,
          jwtRefreshSecret: sameSecret,
          corsOrigins: ['https://lapaksteak.example.com'],
        }),
      /tidak boleh sama/,
    );
  });

  it('assertProductionConfig meloloskan konfigurasi produksi yang valid', () => {
    assert.equal(
      assertProductionConfig({
        isProduction: true,
        databaseUrl: 'postgresql://user:pass@host:5432/db',
        jwtAccessSecret: 'a'.repeat(48),
        jwtRefreshSecret: 'b'.repeat(48),
        corsOrigins: ['https://lapaksteak.example.com'],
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
      'https://gukpnvdflccihhmyexcb.supabase.co/storage/v1/object/public/menu-images/abc.webp',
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
});