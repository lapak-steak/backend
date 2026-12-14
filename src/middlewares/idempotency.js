const crypto = require('node:crypto');
const { getPool } = require('../config/database');
const logger = require('../config/logger');
const { AuthError, ConflictError, InvariantError } = require('../exceptions');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_PROCESSING_TTL_SECONDS = 90;
const DEFAULT_COMPLETED_TTL_HOURS = 24;

function canonicalizeValue(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (value !== null && typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) {
        sorted[key] = canonicalizeValue(value[key]);
      }
    }
    return sorted;
  }
  return value;
}

function hashRequestBody(body) {
  const normalized = canonicalizeValue(body === undefined ? null : body);
  return crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

function normalizeEndpoint(req) {
  const fullPath = `${req.baseUrl || ''}${req.path || ''}`.replace(/\/+$/, '') || '/';
  return `${req.method.toUpperCase()} ${fullPath}`;
}

function createPostgresIdempotencyStore({
  processingTtlSeconds = DEFAULT_PROCESSING_TTL_SECONDS,
  completedTtlHours = DEFAULT_COMPLETED_TTL_HOURS,
} = {}) {
  const effectiveProcessingTtl = Math.max(
    1,
    Math.round(Number(processingTtlSeconds) || DEFAULT_PROCESSING_TTL_SECONDS),
  );
  const effectiveCompletedTtlHours = Math.max(
    1,
    Math.round(Number(completedTtlHours) || DEFAULT_COMPLETED_TTL_HOURS),
  );

  function requirePool() {
    const pool = getPool();
    if (!pool) {
      throw new Error('DATABASE_URL is not configured');
    }
    return pool;
  }

  return {
    async claim({ userId, key, endpoint, requestHash }) {
      const pool = requirePool();

      await pool.query(
        `DELETE FROM idempotency_keys
         WHERE user_id = $1 AND key = $2
           AND (
             expires_at <= NOW()
             OR (status = 'processing' AND created_at <= NOW() - ($3 * INTERVAL '1 second'))
           )`,
        [userId, key, effectiveProcessingTtl],
      );

      const inserted = await pool.query(
        `INSERT INTO idempotency_keys (user_id, key, endpoint, request_hash, status, expires_at)
         VALUES ($1, $2, $3, $4, 'processing', NOW() + ($5 * INTERVAL '1 second'))
         ON CONFLICT (user_id, key) DO NOTHING
         RETURNING status`,
        [userId, key, endpoint, requestHash, effectiveProcessingTtl],
      );

      if (inserted.rows.length > 0) {
        return { claimed: true, existing: null };
      }

      const existing = await pool.query(
        `SELECT endpoint, request_hash, status, response_status, response_body
         FROM idempotency_keys
         WHERE user_id = $1 AND key = $2
         LIMIT 1`,
        [userId, key],
      );

      return { claimed: false, existing: existing.rows[0] || null };
    },

    async complete({ userId, key, responseStatus, responseBody }) {
      const pool = requirePool();
      await pool.query(
        `UPDATE idempotency_keys
         SET status = 'completed',
             response_status = $3,
             response_body = $4::jsonb,
             expires_at = NOW() + ($5 * INTERVAL '1 hour')
         WHERE user_id = $1 AND key = $2
           AND status = 'processing'`,
        [userId, key, responseStatus, JSON.stringify(responseBody), effectiveCompletedTtlHours],
      );
    },

    async release({ userId, key }) {
      const pool = requirePool();
      await pool.query(
        `DELETE FROM idempotency_keys
         WHERE user_id = $1 AND key = $2 AND status = 'processing'`,
        [userId, key],
      );
    },
  };
}

function createIdempotencyMiddleware({
  store = createPostgresIdempotencyStore(),
  required = true,
} = {}) {
  return async (req, res, next) => {
    try {
      const rawKey = req.get('idempotency-key');
      if (!rawKey) {
        if (!required) {
          return next();
        }
        throw new InvariantError('Header Idempotency-Key (UUID) wajib disertakan', {
          code: 'INVALID_IDEMPOTENCY_KEY',
          errors: [{ field: 'Idempotency-Key', message: 'Header Idempotency-Key wajib diisi' }],
        });
      }

      const key = rawKey.trim();
      if (!UUID_REGEX.test(key)) {
        throw new InvariantError('Header Idempotency-Key harus berupa UUID yang valid', {
          code: 'INVALID_IDEMPOTENCY_KEY',
          errors: [
            { field: 'Idempotency-Key', message: 'Idempotency-Key harus berformat UUID valid' },
          ],
        });
      }

      if (!req.user?.id) {
        throw new AuthError('Autentikasi diperlukan sebelum validasi idempotency', {
          code: 'UNAUTHORIZED',
        });
      }

      const userId = req.user.id;
      const endpoint = normalizeEndpoint(req);
      const requestHash = hashRequestBody(req.body);

      const { claimed, existing } = await store.claim({
        userId,
        key,
        endpoint,
        requestHash,
      });

      if (!claimed) {
        if (!existing) {
          throw new ConflictError('Permintaan dengan Idempotency-Key ini sedang diproses', {
            code: 'IDEMPOTENCY_IN_PROGRESS',
          });
        }

        if (existing.endpoint !== endpoint || existing.request_hash !== requestHash) {
          throw new ConflictError(
            'Idempotency-Key sudah digunakan untuk payload atau endpoint yang berbeda',
            { code: 'IDEMPOTENCY_PAYLOAD_MISMATCH' },
          );
        }

        if (existing.status === 'processing') {
          throw new ConflictError('Permintaan dengan Idempotency-Key ini masih sedang diproses', {
            code: 'IDEMPOTENCY_IN_PROGRESS',
          });
        }

        res.setHeader('Idempotency-Replayed', 'true');
        return res.status(existing.response_status || 200).json(existing.response_body);
      }

      let finalized = false;
      const originalJson = res.json.bind(res);

      res.json = (body) => {
        if (finalized) {
          if (!res.writableEnded && !res.destroyed) {
            return originalJson(body);
          }
          return res;
        }
        finalized = true;

        const statusCode = res.statusCode || 200;
        const persistPromise =
          statusCode >= 200 && statusCode < 300
            ? store.complete({
                userId,
                key,
                responseStatus: statusCode,
                responseBody: body,
              })
            : store.release({ userId, key });

        Promise.resolve(persistPromise)
          .catch((err) => {
            logger.warn({ err, endpoint }, 'Failed to finalize idempotency record');
          })
          .finally(() => {
            if (!res.writableEnded && !res.destroyed && !res.socket?.destroyed) {
              try {
                originalJson(body);
              } catch (sendErr) {
                logger.debug(
                  { err: sendErr, endpoint },
                  'Client disconnected before idempotent response was written',
                );
              }
            }
          });

        return res;
      };

      // Jangan melepas lock pada res.on('close') karena transaksi DB mungkin masih berjalan.
      // Hanya tangani fallback finish untuk respons gagal non-JSON yang selesai tanpa res.json().
      res.on('finish', () => {
        if (!finalized) {
          finalized = true;
          if ((res.statusCode || 500) >= 400) {
            Promise.resolve(store.release({ userId, key })).catch((err) => {
              logger.warn({ err, endpoint }, 'Failed to release non-JSON failed idempotency record');
            });
          }
        }
      });

      return next();
    } catch (err) {
      return next(err);
    }
  };
}

const requireIdempotencyKey = createIdempotencyMiddleware();

module.exports = {
  DEFAULT_PROCESSING_TTL_SECONDS,
  DEFAULT_COMPLETED_TTL_HOURS,
  hashRequestBody,
  createPostgresIdempotencyStore,
  createIdempotencyMiddleware,
  requireIdempotencyKey,
};
