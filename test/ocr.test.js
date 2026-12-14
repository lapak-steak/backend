process.env.LOG_LEVEL = 'silent';
process.env.JWT_ACCESS_SECRET = 'test-access-secret-minimum-32-characters-long-123456';
process.env.JWT_REFRESH_SECRET = 'test-refresh-secret-minimum-32-characters-long-123456';

const crypto = require('node:crypto');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { createApp } = require('../src/app');
const {
  ConflictError,
  NotFoundError,
} = require('../src/exceptions');
const { createAuthenticate } = require('../src/middlewares/auth');
const { createIdempotencyMiddleware } = require('../src/middlewares/idempotency');
const { createAiRateLimiter } = require('../src/middlewares/rateLimiter');
const { createFastApiClient } = require('../src/services/ai/client/fastApiClient');
const {
  assertReceiptConfirmable,
  OCR_FINANCE_CATEGORY,
  toCents,
  computeLineExpenseCents,
  assertValidOcrTotalCents,
  formatCents: formatOcrCents,
} = require('../src/services/ai/repositories/aiRepository');
const { signAccessToken } = require('../src/utils/jwt');
const { toMilliUnits } = require('../src/utils/units');

const OWNER_ID = '11111111-1111-4111-8111-111111111111';
const STAFF_ID = '22222222-2222-4222-8222-222222222222';
const KENTANG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const BUNCIS_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';

const VALID_PNG_1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const VALID_PNG_2 = Buffer.concat([VALID_PNG_1, Buffer.from('receipt-variant-2')]);
const OVERSIZED_PNG = Buffer.alloc(5 * 1024 * 1024 + 1024, 0);
VALID_PNG_1.copy(OVERSIZED_PNG, 0);
const PDF_BUFFER = Buffer.from('%PDF-1.4 fake pdf receipt');

function formatCents(cents) {
  const absStr = String(Math.abs(cents)).padStart(3, '0');
  const intPart = absStr.slice(0, absStr.length - 2);
  const fracPart = absStr.slice(absStr.length - 2);
  return cents < 0 ? `-${intPart}.${fracPart}` : `${intPart}.${fracPart}`;
}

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

function createOcrTestContext({ extractOcrImpl } = {}) {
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

  const ingredients = new Map([
    [KENTANG_ID, { id: KENTANG_ID, name: 'Kentang', base_unit: 'kg', is_active: true }],
    [BUNCIS_ID, { id: BUNCIS_ID, name: 'Buncis', base_unit: 'kg', is_active: true }],
  ]);

  const state = {
    jobs: new Map(),
    receipts: new Map(),
    confirmedReceiptIds: new Set(),
    batches: [],
    expenses: [],
  };

  const aiRepository = {
    async createOcrJob({ userId, receiptHash, storagePath, mimeType, fileSizeBytes }) {
      for (const receipt of state.receipts.values()) {
        if (receipt.receipt_hash === receiptHash && receipt.status !== 'failed') {
          throw new ConflictError('Foto struk yang sama sudah pernah diunggah sebelumnya', {
            code: 'DUPLICATE_RECEIPT',
          });
        }
      }

      const jobId = crypto.randomUUID();
      const receiptId = crypto.randomUUID();
      state.jobs.set(jobId, {
        job_id: jobId,
        user_id: userId,
        request_type: 'ocr',
        status: 'processing',
        response_data: null,
        error_code: null,
        completed_at: null,
      });
      state.receipts.set(receiptId, {
        id: receiptId,
        job_id: jobId,
        receipt_hash: receiptHash,
        storage_path: storagePath,
        mime_type: mimeType,
        file_size_bytes: fileSizeBytes,
        status: 'processing',
        uploaded_by: userId,
      });

      return {
        job_id: jobId,
        receipt_id: receiptId,
        state: 'processing',
        known_ingredients: [...ingredients.values()].map(({ id, name, base_unit }) => ({
          id,
          name,
          base_unit,
        })),
      };
    },

    async completeOcrJob({ jobId, receiptId, status, responseData = null, errorCode = null }) {
      const job = state.jobs.get(jobId);
      if (job) {
        job.status = status;
        job.response_data = responseData;
        job.error_code = errorCode;
        job.completed_at = new Date().toISOString();
      }
      const receipt = state.receipts.get(receiptId);
      if (receipt) {
        receipt.status = status;
      }
    },

    async findJobById(jobId) {
      const job = state.jobs.get(jobId);
      if (!job) {
        return null;
      }
      const progress =
        job.status === 'succeeded' || job.status === 'failed'
          ? 100
          : job.status === 'processing'
            ? 50
            : 0;
      return {
        job_id: job.job_id,
        user_id: job.user_id,
        request_type: job.request_type,
        state: job.status,
        progress,
        result: job.status === 'succeeded' ? job.response_data : null,
        error_code: job.error_code,
        completed_at: job.completed_at,
      };
    },

    async confirmOcrReceipt({ receiptId, items, userId, userRole = 'owner' }) {
      const receipt = state.receipts.get(receiptId);
      assertReceiptConfirmable(receipt, { userId, userRole });
      if (state.confirmedReceiptIds.has(receiptId)) {
        throw new ConflictError('Hasil OCR struk ini sudah pernah dikonfirmasi sebelumnya', {
          code: 'RECEIPT_ALREADY_CONFIRMED',
        });
      }

      let totalExpenseCents = 0;
      for (const item of items) {
        const ingredient = ingredients.get(item.ingredient_id);
        if (!ingredient) {
          throw new NotFoundError('Salah satu bahan baku pada konfirmasi OCR tidak ditemukan', {
            code: 'INGREDIENT_NOT_FOUND',
          });
        }
        const qtyMilli = toMilliUnits(item.qty);
        const unitCostCents = Math.round(Number(item.unit_cost) * 100);
        const lineCents = Number((BigInt(qtyMilli) * BigInt(unitCostCents) + 500n) / 1000n);
        totalExpenseCents += lineCents;
        state.batches.push({ receiptId, ingredientId: item.ingredient_id, qty: item.qty });
      }

      const totalExpense = formatCents(totalExpenseCents);
      if (totalExpenseCents > 0) {
        state.expenses.push({ receiptId, amount: totalExpense });
      }
      state.confirmedReceiptIds.add(receiptId);
      receipt.status = 'succeeded';

      return {
        receipt_id: receiptId,
        batches_created: items.length,
        total_expense: totalExpense,
      };
    },
  };

  const aiClient = {
    extractOcr:
      extractOcrImpl ||
      (async ({ payload }) => ({
        ok: true,
        latencyMs: 95,
        data: {
          receipt_id: payload.receipt_id,
          receipt_date: '2026-12-08',
          items: [
            {
              raw_name: 'Kentang 2kg',
              matched_ingredient_id: KENTANG_ID,
              matched_name: 'Kentang',
              qty: 2,
              unit: 'kg',
              unit_price: 20000,
              subtotal: 40000,
              confidence: 0.95,
            },
          ],
          total_amount: 40000,
          needs_manual_review: false,
          metadata: {
            model_name: 'test-vision-ocr-v1',
            provider: 'mock',
            latency_ms: 95,
          },
        },
      })),
  };

  const authenticateMiddleware = createAuthenticate({
    findUserById: async (id) => users.find((u) => u.id === id) || null,
  });
  const idempotencyMiddleware = createIdempotencyMiddleware({
    store: createInMemoryIdempotencyStore(),
  });
  const aiRateLimiter = createAiRateLimiter({ limit: 100 });

  const app = createApp({
    aiRepository,
    aiClient,
    authenticateMiddleware,
    idempotencyMiddleware,
    aiRateLimiter,
  });

  const ownerToken = signAccessToken(users[0]).token;
  const staffToken = signAccessToken(users[1]).token;

  return { app, state, ownerToken, staffToken };
}

async function waitForOcrJob(app, token, jobId, maxAttempts = 30) {
  for (let i = 0; i < maxAttempts; i += 1) {
    const res = await request(app)
      .get(`/api/v1/jobs/${jobId}`)
      .set('Authorization', `Bearer ${token}`);
    if (
      res.status === 200 &&
      (res.body.data.state === 'succeeded' || res.body.data.state === 'failed')
    ) {
      return res;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`OCR job ${jobId} did not finish within timeout`);
}

describe('Phase I-B: OCR Photo Upload & Atomic Confirm Endpoints', () => {
  it('RBAC (Variasi 1B): blocks unauthenticated (401) and allows staff operational access on OCR upload and confirm', async () => {
    const { app, staffToken } = createOcrTestContext();
    const dummyReceiptId = crypto.randomUUID();

    const noAuthUpload = await request(app).post('/api/v1/ai/ocr');
    assert.equal(noAuthUpload.status, 401);

    const staffUpload = await request(app)
      .post('/api/v1/ai/ocr')
      .set('Authorization', `Bearer ${staffToken}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .attach('receipt_image', VALID_PNG_1, { filename: 'struk-staf.png', contentType: 'image/png' });
    assert.equal(staffUpload.status, 202);

    const staffConfirm = await request(app)
      .post(`/api/v1/ai/ocr/${dummyReceiptId}/confirm`)
      .set('Authorization', `Bearer ${staffToken}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({ items: [{ ingredient_id: KENTANG_ID, qty: 1, unit_cost: 18000 }] });
    assert.equal(staffConfirm.status, 404);
    assert.equal(staffConfirm.body.code, 'RECEIPT_NOT_FOUND');
  });

  it('SEC-03 & OCR-02 (N/A): rejects missing file, PDF, spoofed magic bytes, and > 5 MB file', async () => {
    const { app, ownerToken } = createOcrTestContext();

    const missingRes = await request(app)
      .post('/api/v1/ai/ocr')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', crypto.randomUUID());
    assert.equal(missingRes.status, 400);
    assert.equal(missingRes.body.code, 'VALIDATION_ERROR');

    const pdfRes = await request(app)
      .post('/api/v1/ai/ocr')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .attach('receipt_image', PDF_BUFFER, {
        filename: 'struk.pdf',
        contentType: 'application/pdf',
      });
    assert.equal(pdfRes.status, 400);
    assert.equal(pdfRes.body.code, 'UNSUPPORTED_MEDIA_TYPE');

    const spoofedRes = await request(app)
      .post('/api/v1/ai/ocr')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .attach('receipt_image', PDF_BUFFER, {
        filename: 'spoofed.jpg',
        contentType: 'image/jpeg',
      });
    assert.equal(spoofedRes.status, 400);
    assert.equal(spoofedRes.body.code, 'UNSUPPORTED_MEDIA_TYPE');

    const oversizedRes = await request(app)
      .post('/api/v1/ai/ocr')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .attach('receipt_image', OVERSIZED_PNG, {
        filename: 'terlalu-besar.png',
        contentType: 'image/png',
      });
    assert.equal(oversizedRes.status, 413);
    assert.equal(oversizedRes.body.code, 'PAYLOAD_TOO_LARGE');
  });

  it('OCR-05 & Idempotency: accepts valid PNG with 202, replays same key, blocks mismatch, and finishes job', async () => {
    const { app, ownerToken } = createOcrTestContext();
    const idemKey = crypto.randomUUID();

    const uploadRes = await request(app)
      .post('/api/v1/ai/ocr')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', idemKey)
      .attach('receipt_image', VALID_PNG_1, {
        filename: 'struk.png',
        contentType: 'image/png',
      });
    assert.equal(uploadRes.status, 202);
    assert.equal(uploadRes.body.data.state, 'processing');
    assert.ok(uploadRes.body.data.job_id);
    assert.ok(uploadRes.body.data.receipt_id);

    const replayRes = await request(app)
      .post('/api/v1/ai/ocr')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', idemKey)
      .attach('receipt_image', VALID_PNG_1, {
        filename: 'struk.png',
        contentType: 'image/png',
      });
    assert.equal(replayRes.status, 202);
    assert.equal(replayRes.headers['idempotency-replayed'], 'true');
    assert.equal(replayRes.body.data.receipt_id, uploadRes.body.data.receipt_id);

    const mismatchRes = await request(app)
      .post('/api/v1/ai/ocr')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', idemKey)
      .attach('receipt_image', VALID_PNG_2, {
        filename: 'struk-lain.png',
        contentType: 'image/png',
      });
    assert.equal(mismatchRes.status, 409);
    assert.equal(mismatchRes.body.code, 'IDEMPOTENCY_PAYLOAD_MISMATCH');

    const jobRes = await waitForOcrJob(app, ownerToken, uploadRes.body.data.job_id);
    assert.equal(jobRes.status, 200);
    assert.equal(jobRes.body.data.state, 'succeeded');
    assert.equal(jobRes.body.data.progress, 100);
    assert.equal(jobRes.body.data.result.items[0].matched_name, 'Kentang');
    assert.equal(jobRes.body.data.result.total_amount, 40000);
  });

  it('OCR-03 & OCR-04: rejects duplicate non-failed receipt (409) and allows re-upload after 422 OCR_UNREADABLE', async () => {
    let shouldFail = true;
    const { app, ownerToken } = createOcrTestContext({
      extractOcrImpl: async ({ payload }) => {
        if (shouldFail) {
          return {
            ok: false,
            statusCode: 422,
            reason: 'OCR_UNREADABLE',
            message: 'Foto struk buram',
            latencyMs: 50,
          };
        }
        return {
          ok: true,
          latencyMs: 80,
          data: {
            receipt_id: payload.receipt_id,
            receipt_date: '2026-12-08',
            items: [],
            total_amount: 0,
            needs_manual_review: true,
          },
        };
      },
    });

    const blurryUpload = await request(app)
      .post('/api/v1/ai/ocr')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .attach('receipt_image', VALID_PNG_1, {
        filename: 'buram.png',
        contentType: 'image/png',
      });
    assert.equal(blurryUpload.status, 202);

    const failedJob = await waitForOcrJob(app, ownerToken, blurryUpload.body.data.job_id);
    assert.equal(failedJob.body.data.state, 'failed');
    assert.equal(failedJob.body.data.error_code, 'OCR_UNREADABLE');

    const confirmFailed = await request(app)
      .post(`/api/v1/ai/ocr/${blurryUpload.body.data.receipt_id}/confirm`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({ items: [{ ingredient_id: KENTANG_ID, qty: 1, unit_cost: 18000 }] });
    assert.equal(confirmFailed.status, 422);
    assert.equal(confirmFailed.body.code, 'RECEIPT_NOT_CONFIRMABLE');

    shouldFail = false;
    const retryUpload = await request(app)
      .post('/api/v1/ai/ocr')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .attach('receipt_image', VALID_PNG_1, {
        filename: 'jelas.png',
        contentType: 'image/png',
      });
    assert.equal(retryUpload.status, 202);
    await waitForOcrJob(app, ownerToken, retryUpload.body.data.job_id);

    const duplicateUpload = await request(app)
      .post('/api/v1/ai/ocr')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .attach('receipt_image', VALID_PNG_1, {
        filename: 'duplikat.png',
        contentType: 'image/png',
      });
    assert.equal(duplicateUpload.status, 409);
    assert.equal(duplicateUpload.body.code, 'DUPLICATE_RECEIPT');
  });

  it('OCR-01: validates confirm payload, records exact atomic batches & expense, replays, and blocks double confirm', async () => {
    const { app, state, ownerToken } = createOcrTestContext();

    const uploadRes = await request(app)
      .post('/api/v1/ai/ocr')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .attach('receipt_image', VALID_PNG_2, {
        filename: 'struk-belanja.png',
        contentType: 'image/png',
      });
    assert.equal(uploadRes.status, 202);
    const receiptId = uploadRes.body.data.receipt_id;
    await waitForOcrJob(app, ownerToken, uploadRes.body.data.job_id);

    const badParamRes = await request(app)
      .post('/api/v1/ai/ocr/not-a-uuid/confirm')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({ items: [{ ingredient_id: KENTANG_ID, qty: 1, unit_cost: 18000 }] });
    assert.equal(badParamRes.status, 400);

    const badQtyRes = await request(app)
      .post(`/api/v1/ai/ocr/${receiptId}/confirm`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({ items: [{ ingredient_id: KENTANG_ID, qty: 0, unit_cost: 18000 }] });
    assert.equal(badQtyRes.status, 400);

    const notFoundRes = await request(app)
      .post(`/api/v1/ai/ocr/${crypto.randomUUID()}/confirm`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({ items: [{ ingredient_id: KENTANG_ID, qty: 1, unit_cost: 18000 }] });
    assert.equal(notFoundRes.status, 404);
    assert.equal(notFoundRes.body.code, 'RECEIPT_NOT_FOUND');

    const confirmKey = crypto.randomUUID();
    const confirmPayload = {
      notes: 'Belanja pasar pagi',
      items: [
        { ingredient_id: KENTANG_ID, qty: 2, unit_cost: 20000 },
        { ingredient_id: BUNCIS_ID, qty: 1.5, unit_cost: 18500 },
      ],
    };

    const confirmRes = await request(app)
      .post(`/api/v1/ai/ocr/${receiptId}/confirm`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', confirmKey)
      .send(confirmPayload);
    assert.equal(confirmRes.status, 201);
    assert.equal(confirmRes.body.data.receipt_id, receiptId);
    assert.equal(confirmRes.body.data.batches_created, 2);
    assert.equal(confirmRes.body.data.total_expense, '67750.00');
    assert.equal(state.batches.length, 2);
    assert.equal(state.expenses.length, 1);

    const replayConfirm = await request(app)
      .post(`/api/v1/ai/ocr/${receiptId}/confirm`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', confirmKey)
      .send(confirmPayload);
    assert.equal(replayConfirm.status, 201);
    assert.equal(replayConfirm.headers['idempotency-replayed'], 'true');
    assert.equal(state.batches.length, 2);

    const doubleConfirm = await request(app)
      .post(`/api/v1/ai/ocr/${receiptId}/confirm`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send(confirmPayload);
    assert.equal(doubleConfirm.status, 409);
    assert.equal(doubleConfirm.body.code, 'RECEIPT_ALREADY_CONFIRMED');
  });

  it('fastApiClient.extractOcr targets /internal/v1/ocr and keeps circuit CLOSED on 422 OCR_UNREADABLE', async () => {
    const calledUrls = [];
    const client = createFastApiClient({
      baseUrl: 'http://127.0.0.1:8000',
      apiKey: 'secret-internal-key-for-ocr-unit-test-1234',
      failureThreshold: 2,
      fetchImpl: async (url) => {
        calledUrls.push(url);
        if (calledUrls.length <= 2) {
          return {
            ok: false,
            status: 422,
            text: async () =>
              JSON.stringify({ code: 'OCR_UNREADABLE', message: 'Struk tidak terbaca' }),
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ items: [], total_amount: 0 }),
        };
      },
    });

    const first = await client.extractOcr({ payload: { receipt_id: 'r1' } });
    const second = await client.extractOcr({ payload: { receipt_id: 'r2' } });
    const third = await client.extractOcr({ payload: { receipt_id: 'r3' } });

    assert.equal(calledUrls[0], 'http://127.0.0.1:8000/internal/v1/ocr');
    assert.equal(first.ok, false);
    assert.equal(first.reason, 'OCR_UNREADABLE');
    assert.equal(second.reason, 'OCR_UNREADABLE');
    assert.equal(client.getCircuitState(), 'CLOSED');
    assert.equal(third.ok, true);
  });

  it('OCR finance helper uses consistent Bahan baku category and guards BigInt NUMERIC(12,2) overflow', () => {
    assert.equal(OCR_FINANCE_CATEGORY, 'Bahan baku');

    const line1 = computeLineExpenseCents(toMilliUnits('2'), toCents(20000));
    const line2 = computeLineExpenseCents(toMilliUnits('0.5'), toCents(55500));
    assert.equal(formatOcrCents(line1 + line2), '67750.00');
    assert.doesNotThrow(() => assertValidOcrTotalCents(line1 + line2));

    const hugeLine = computeLineExpenseCents(toMilliUnits('9999999'), toCents(9999999));
    assert.throws(
      () => assertValidOcrTotalCents(hugeLine),
      (err) => err.code === 'VALIDATION_ERROR' && err.statusCode === 400,
    );
  });

  it('OCR confirm validation rejects sub-precision qty (< 0.001) with 400 VALIDATION_ERROR', async () => {
    const { app, ownerToken } = createOcrTestContext();
    const res = await request(app)
      .post(`/api/v1/ai/ocr/${crypto.randomUUID()}/confirm`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        items: [{ ingredient_id: KENTANG_ID, qty: 0.0004, unit_cost: 15000 }],
      });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'VALIDATION_ERROR');
  });

  it('AUD-04: rejects OCR confirm while queued/processing (422 RECEIPT_NOT_CONFIRMABLE) and records memory://ocr/ path', async () => {
    assert.throws(
      () => assertReceiptConfirmable(null),
      (err) => err.statusCode === 404 && err.code === 'RECEIPT_NOT_FOUND',
    );
    assert.throws(
      () => assertReceiptConfirmable({ status: 'queued' }),
      (err) => err.statusCode === 422 && err.code === 'RECEIPT_NOT_CONFIRMABLE',
    );
    assert.throws(
      () => assertReceiptConfirmable({ status: 'processing' }),
      (err) => err.statusCode === 422 && err.code === 'RECEIPT_NOT_CONFIRMABLE',
    );
    assert.throws(
      () => assertReceiptConfirmable({ status: 'failed' }),
      (err) => err.statusCode === 422 && err.code === 'RECEIPT_NOT_CONFIRMABLE',
    );
    assert.doesNotThrow(() => assertReceiptConfirmable({ status: 'succeeded' }));

    let releaseOcr;
    const ocrGate = new Promise((resolve) => {
      releaseOcr = resolve;
    });

    const { app, state, ownerToken } = createOcrTestContext({
      extractOcrImpl: async ({ payload }) => {
        await ocrGate;
        return {
          ok: true,
          latencyMs: 50,
          data: {
            receipt_id: payload.receipt_id,
            receipt_date: '2026-12-15',
            items: [],
            total_amount: 0,
            needs_manual_review: true,
          },
        };
      },
    });

    const uploadRes = await request(app)
      .post('/api/v1/ai/ocr')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .attach('receipt_image', VALID_PNG_1, {
        filename: 'sedang-proses.png',
        contentType: 'image/png',
      });
    assert.equal(uploadRes.status, 202);
    const receiptId = uploadRes.body.data.receipt_id;
    assert.match(state.receipts.get(receiptId).storage_path, /^memory:\/\/ocr\/.+\.png$/);

    const earlyConfirm = await request(app)
      .post(`/api/v1/ai/ocr/${receiptId}/confirm`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({ items: [{ ingredient_id: KENTANG_ID, qty: 1, unit_cost: 18000 }] });
    assert.equal(earlyConfirm.status, 422);
    assert.equal(earlyConfirm.body.code, 'RECEIPT_NOT_CONFIRMABLE');

    releaseOcr();
    await waitForOcrJob(app, ownerToken, uploadRes.body.data.job_id);
  });

  it('AUD-05: blocks staff from polling or confirming another user OCR receipt (403 FORBIDDEN) while allowing owner', async () => {
    const { app, ownerToken, staffToken } = createOcrTestContext();

    const ownerUpload = await request(app)
      .post('/api/v1/ai/ocr')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .attach('receipt_image', VALID_PNG_1, { filename: 'owner-struk.png', contentType: 'image/png' });
    assert.equal(ownerUpload.status, 202);
    const { job_id: jobId, receipt_id: receiptId } = ownerUpload.body.data;
    await waitForOcrJob(app, ownerToken, jobId);

    const staffPollOther = await request(app)
      .get(`/api/v1/jobs/${jobId}`)
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(staffPollOther.status, 403);
    assert.equal(staffPollOther.body.code, 'FORBIDDEN');

    const staffConfirmOther = await request(app)
      .post(`/api/v1/ai/ocr/${receiptId}/confirm`)
      .set('Authorization', `Bearer ${staffToken}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({ items: [{ ingredient_id: KENTANG_ID, qty: 1, unit_cost: 20000 }] });
    assert.equal(staffConfirmOther.status, 403);
    assert.equal(staffConfirmOther.body.code, 'FORBIDDEN');

    const ownerConfirm = await request(app)
      .post(`/api/v1/ai/ocr/${receiptId}/confirm`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({ items: [{ ingredient_id: KENTANG_ID, qty: 1, unit_cost: 20000 }] });
    assert.equal(ownerConfirm.status, 201);
  });
});
