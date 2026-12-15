process.env.LOG_LEVEL = 'silent';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');
const { createApp } = require('../src/app');
const { cleanupExpiredRecords } = require('../src/config/database');
const { buildPgSslConfig } = require('../src/config/dbSsl');
const { assertProductionConfig } = require('../src/config/productionGuard');
const { assertDirectMigrationUrl } = require('../src/database/migrate');
const { resolveSeedMode } = require('../src/database/seeds/seed');
const { createAuthenticate } = require('../src/middlewares/auth');
const { signAccessToken, verifyAccessToken } = require('../src/utils/jwt');
const { stripImageMetadata } = require('../src/utils/stripImageMetadata');
const {
  DEFAULT_COMPLETED_TTL_HOURS,
  DEFAULT_PROCESSING_TTL_SECONDS,
  createIdempotencyMiddleware,
} = require('../src/middlewares/idempotency');
const {
  createApiRateLimiter,
  createLoginRateLimiter,
  createUploadRateLimiter,
} = require('../src/middlewares/rateLimiter');
const { menuBodySchema } = require('../src/services/menus/validator/schema');
const { MAX_MONEY_CENTS, toCents, formatCents } = require('../src/utils/money');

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

  it('cleanupExpiredRecords melewati dengan aman jika pool null dan menghapus baris kedaluwarsa serta riwayat AI >90 hari', async () => {
    const skipped = await cleanupExpiredRecords(null);
    assert.deepEqual(skipped, {
      skipped: true,
      deletedIdempotencyKeys: 0,
      deletedAuthTokens: 0,
      deletedAiHistory: 0,
    });

    const queries = [];
    const counts = [3, 5, 2];
    const mockPool = {
      async query(sql) {
        queries.push(sql);
        return { rowCount: counts[queries.length - 1] };
      },
    };

    const result = await cleanupExpiredRecords(mockPool);
    assert.deepEqual(result, {
      skipped: false,
      deletedIdempotencyKeys: 3,
      deletedAuthTokens: 5,
      deletedAiHistory: 2,
    });
    assert.equal(queries.length, 3);
    assert.match(queries[0], /DELETE FROM idempotency_keys/i);
    assert.match(queries[1], /DELETE FROM authentications/i);
    assert.match(queries[2], /DELETE FROM ai_recommendations_history/i);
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

  it('AUD-09: buildPgSslConfig menegakkan rejectUnauthorized=true secara default & productionGuard menolak false', () => {
    assert.equal(buildPgSslConfig('postgresql://postgres@127.0.0.1:5432/db'), false);
    assert.equal(buildPgSslConfig('postgresql://user:pass@remote.db:5432/db?sslmode=disable'), false);
    assert.deepEqual(
      buildPgSslConfig('postgresql://user:pass@db.example.com:5432/postgres', {
        rejectUnauthorized: true,
        caCert: '',
      }),
      { rejectUnauthorized: true },
    );
    assert.deepEqual(
      buildPgSslConfig('postgresql://user:pass@db.example.com:5432/postgres', {
        rejectUnauthorized: true,
        caCert: '-----BEGIN CERTIFICATE-----\\nABC\\n-----END CERTIFICATE-----',
      }),
      {
        rejectUnauthorized: true,
        ca: '-----BEGIN CERTIFICATE-----\nABC\n-----END CERTIFICATE-----',
      },
    );

    assert.throws(
      () =>
        assertProductionConfig({
          isProduction: true,
          databaseUrl: 'postgresql://user:pass@host:5432/db',
          dbSslRejectUnauthorized: false,
          jwtAccessSecret: STRONG_ACCESS_SECRET,
          jwtRefreshSecret: STRONG_REFRESH_SECRET,
          corsOrigins: ['https://lapaksteak.example.com'],
        }),
      /DB_SSL_REJECT_UNAUTHORIZED tidak boleh false/,
    );
  });

  it('AUD-30: assertDirectMigrationUrl menolak Transaction Pooler :6543 / pgbouncer=true dan menerima :5432', () => {
    assert.throws(
      () => assertDirectMigrationUrl('postgresql://u:p@aws-0.pooler.supabase.com:6543/postgres'),
      /Transaction Pooler/,
    );
    assert.throws(
      () => assertDirectMigrationUrl('postgresql://u:p@db.example.com:5432/postgres?pgbouncer=true'),
      /Transaction Pooler/,
    );
    assert.equal(
      assertDirectMigrationUrl('postgresql://u:p@db.example.com:5432/postgres'),
      true,
    );
  });

  it('AUD-47: resolveSeedMode mendukung demo/production dan menolak nilai tak dikenal', () => {
    assert.equal(resolveSeedMode(undefined), 'demo');
    assert.equal(resolveSeedMode(''), 'demo');
    assert.equal(resolveSeedMode('PRODUCTION'), 'production');
    assert.throws(() => resolveSeedMode('staging'), /SEED_MODE tidak valid/);
  });

  it('AUD-36: stripImageMetadata menghapus EXIF/XMP/COM pada JPEG, PNG, dan WebP tanpa merusak struktur gambar', () => {
    // 1) JPEG: SOI + APP0 (dipertahankan) + APP1 EXIF GPS (dihapus) + COM (dihapus) + SOS scan + EOI
    const app0Payload = Buffer.from([0x00, 0x07, 0x4a, 0x46, 0x49, 0x46, 0x00]);
    const exifText = Buffer.from('Exif\0\0GPS_SECRET_COORD', 'ascii');
    const app1Len = Buffer.alloc(2);
    app1Len.writeUInt16BE(2 + exifText.length, 0);
    const comText = Buffer.from('PRIVATE_COMMENT', 'ascii');
    const comLen = Buffer.alloc(2);
    comLen.writeUInt16BE(2 + comText.length, 0);
    const fakeJpeg = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      Buffer.from([0xff, 0xe0]),
      app0Payload,
      Buffer.from([0xff, 0xe1]),
      app1Len,
      exifText,
      Buffer.from([0xff, 0xfe]),
      comLen,
      comText,
      Buffer.from([0xff, 0xda, 0x00, 0x04, 0x11, 0x22, 0xff, 0xd9]),
    ]);
    const cleanJpeg = stripImageMetadata(fakeJpeg, 'image/jpeg');
    assert.equal(cleanJpeg.includes(Buffer.from('GPS_SECRET_COORD')), false);
    assert.equal(cleanJpeg.includes(Buffer.from('PRIVATE_COMMENT')), false);
    assert.equal(cleanJpeg.includes(Buffer.from('JFIF')), true);
    assert.equal(cleanJpeg[0], 0xff);
    assert.equal(cleanJpeg[1], 0xd8);

    // 2) PNG: signature + IHDR + tEXt (dihapus) + eXIf (dihapus) + IEND
    const makePngChunk = (type, data) => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      return Buffer.concat([len, Buffer.from(type, 'ascii'), data, Buffer.alloc(4)]);
    };
    const fakePng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      makePngChunk('IHDR', Buffer.alloc(13)),
      makePngChunk('tEXt', Buffer.from('Comment\0SECRET_META')),
      makePngChunk('eXIf', Buffer.from('EXIF_GPS_BYTES')),
      makePngChunk('IEND', Buffer.alloc(0)),
    ]);
    const cleanPng = stripImageMetadata(fakePng, 'image/png');
    assert.equal(cleanPng.includes(Buffer.from('SECRET_META')), false);
    assert.equal(cleanPng.includes(Buffer.from('EXIF_GPS_BYTES')), false);
    assert.equal(cleanPng.includes(Buffer.from('IHDR')), true);
    assert.equal(cleanPng.includes(Buffer.from('IEND')), true);

    // 3) WebP: RIFF WEBP + VP8X (flag EXIF+XMP 0x0c) + VP8  + EXIF (dihapus) + XMP  (dihapus)
    const makeRiffChunk = (fourCC, data) => {
      const len = Buffer.alloc(4);
      len.writeUInt32LE(data.length, 0);
      const pad = data.length % 2 === 1 ? Buffer.from([0x00]) : Buffer.alloc(0);
      return Buffer.concat([Buffer.from(fourCC, 'ascii'), len, data, pad]);
    };
    const vp8xData = Buffer.alloc(10);
    vp8xData[0] = 0x10 | 0x08 | 0x04; // Alpha + EXIF + XMP
    const webpBody = Buffer.concat([
      makeRiffChunk('VP8X', vp8xData),
      makeRiffChunk('VP8 ', Buffer.from([0x01, 0x02, 0x03, 0x04])),
      makeRiffChunk('EXIF', Buffer.from('WEBP_EXIF_GPS')),
      makeRiffChunk('XMP ', Buffer.from('<xmp>SECRET</xmp>')),
    ]);
    const webpHeader = Buffer.alloc(12);
    webpHeader.write('RIFF', 0, 'ascii');
    webpHeader.writeUInt32LE(4 + webpBody.length, 4);
    webpHeader.write('WEBP', 8, 'ascii');
    const fakeWebp = Buffer.concat([webpHeader, webpBody]);
    const cleanWebp = stripImageMetadata(fakeWebp, 'image/webp');
    assert.equal(cleanWebp.includes(Buffer.from('WEBP_EXIF_GPS')), false);
    assert.equal(cleanWebp.includes(Buffer.from('SECRET')), false);
    assert.equal(cleanWebp.readUInt32LE(4), cleanWebp.length - 8);
    // Bit Alpha (0x10) dipertahankan, bit EXIF/XMP (0x0c) dibersihkan
    assert.equal(cleanWebp[20] & 0x0c, 0);
    assert.equal(cleanWebp[20] & 0x10, 0x10);
  });

  it('AUD-42: signAccessToken menyertakan klaim jti UUID dan createAuthenticate mencabut token lama saat password_changed_at lebih baru', async () => {
    const user = {
      id: '11111111-1111-4111-8111-111111111111',
      username: 'yulia',
      full_name: 'Yulia Agustin',
      email: 'yulia@lapaksteak.example.com',
      role: 'owner',
      is_active: true,
    };

    const { token } = signAccessToken(user, { secret: STRONG_ACCESS_SECRET });
    const decoded = verifyAccessToken(token, { secret: STRONG_ACCESS_SECRET });
    assert.match(
      decoded.jti,
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );

    const buildAppWithChangedAt = (passwordChangedAt) => {
      const testApp = express();
      testApp.get(
        '/me',
        createAuthenticate({
          verifyToken: (raw) => verifyAccessToken(raw, { secret: STRONG_ACCESS_SECRET }),
          findUserById: async () => ({ ...user, password_changed_at: passwordChangedAt }),
        }),
        (req, res) => res.status(200).json({ status: 'success', data: req.user }),
      );
      testApp.use((err, _req, res, _next) => {
        res.status(err.statusCode || 500).json({ status: 'fail', code: err.code || 'ERROR' });
      });
      return testApp;
    };

    // password_changed_at lebih baru dari iat -> wajib 401 TOKEN_REVOKED
    const revokedApp = buildAppWithChangedAt(new Date((decoded.iat + 5) * 1000).toISOString());
    const revokedRes = await request(revokedApp)
      .get('/me')
      .set('Authorization', `Bearer ${token}`);
    assert.equal(revokedRes.status, 401);
    assert.equal(revokedRes.body.code, 'TOKEN_REVOKED');

    // password_changed_at sama/lebih lama dari iat -> tetap 200 OK
    const validApp = buildAppWithChangedAt(new Date(decoded.iat * 1000).toISOString());
    const validRes = await request(validApp)
      .get('/me')
      .set('Authorization', `Bearer ${token}`);
    assert.equal(validRes.status, 200);
  });

  it('AUD-56: menuBodySchema menolak URL http:// publik namun tetap menerima https://, localhost dev, dan /menu/*', () => {
    const validPublicOrLocal = [
      'https://demo.supabase.co/storage/v1/object/public/menu-images/a.webp',
      'http://localhost:5173/menu/test.png',
      '/menu/chicken-double.webp',
    ];
    for (const url of validPublicOrLocal) {
      const { error } = menuBodySchema.validate({
        name: 'Steak Test',
        category: 'Makanan',
        price: 25000,
        image_url: url,
      });
      assert.equal(error, undefined, `Seharusnya valid untuk ${url}`);
    }

    const { error: insecureErr } = menuBodySchema.validate({
      name: 'Steak Test',
      category: 'Makanan',
      price: 25000,
      image_url: 'http://evil.example.com/foto.png',
    });
    assert.ok(insecureErr, 'Seharusnya menolak URL http:// publik');
  });

  it('AUD-55: createUploadRateLimiter membatasi unggahan berlebih dengan 429 + Retry-After', async () => {
    const testApp = express();
    testApp.use((req, _res, next) => {
      req.user = { id: '11111111-1111-4111-8111-111111111111', role: 'owner' };
      next();
    });
    testApp.post(
      '/upload',
      createUploadRateLimiter({ windowMs: 60_000, limit: 2 }),
      (_req, res) => res.status(201).json({ status: 'success' }),
    );
    testApp.use((err, _req, res, _next) => {
      res.status(err.statusCode || 500).json({ status: 'fail', code: err.code || 'ERROR' });
    });

    assert.equal((await request(testApp).post('/upload')).status, 201);
    assert.equal((await request(testApp).post('/upload')).status, 201);
    const blocked = await request(testApp).post('/upload');
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.code, 'TOO_MANY_REQUESTS');
    assert.ok(Number(blocked.headers['retry-after']) >= 1);
  });

  it('AUD-55: createLoginRateLimiter memisahkan hitungan gagal per kombinasi IP + username', async () => {
    const testApp = express();
    testApp.use(express.json());
    testApp.post(
      '/login',
      createLoginRateLimiter({ windowMs: 60_000, limit: 2 }),
      (_req, res) => res.status(401).json({ status: 'fail', code: 'INVALID_CREDENTIALS' }),
    );
    testApp.use((err, _req, res, _next) => {
      res.status(err.statusCode || 500).json({ status: 'fail', code: err.code || 'ERROR' });
    });

    assert.equal((await request(testApp).post('/login').send({ username: 'yulia' })).status, 401);
    assert.equal((await request(testApp).post('/login').send({ username: 'yulia' })).status, 401);
    assert.equal((await request(testApp).post('/login').send({ username: 'yulia' })).status, 429);
    // Pengguna lain di IP Wi-Fi warung yang sama tetap tidak langsung terblokir
    assert.equal((await request(testApp).post('/login').send({ username: 'budi' })).status, 401);
  });

  it('AUD-58: utilitas bersama money.js memproses BigInt cents secara presisi', () => {
    assert.equal(MAX_MONEY_CENTS, 999999999999n);
    assert.equal(toCents('25000.50'), 2500050n);
    assert.equal(toCents(-1500, { allowNegative: true }), -150000n);
    assert.throws(() => toCents(-1), /tidak valid/i);
    assert.throws(() => toCents('bukan-angka'), /tidak valid/i);
    assert.equal(formatCents(2500050n), '25000.50');
    assert.equal(formatCents(-5n), '-0.05');
    assert.equal(formatCents(0n), '0.00');
  });

  it('AUD-10: dokumentasi OpenAPI, README, dan seed bebas kata sandi demo serta project ref Supabase asli', () => {
    const rootDir = path.resolve(__dirname, '..');
    const openapiText = fs.readFileSync(path.join(rootDir, 'docs', 'openapi.yaml'), 'utf8');
    const readmeText = fs.readFileSync(path.join(rootDir, 'README.md'), 'utf8');
    const seedText = fs.readFileSync(path.join(rootDir, 'src', 'database', 'seeds', 'seed.js'), 'utf8');

    assert.match(openapiText, /example:\s+<owner_password>/);
    assert.match(openapiText, /example:\s+<staff_password>/);
    assert.doesNotMatch(
      openapiText,
      /format:\s*password[\r\n]+(?:[^\r\n]*[\r\n]+){0,3}\s*example:\s*(?!<[a-z0-9_]+>)\S+/i,
    );

    [openapiText, readmeText, seedText].forEach((content) => {
      assert.doesNotMatch(content, /https:\/\/[a-z0-9]{20}\.supabase\.co/i);
    });
  });
});