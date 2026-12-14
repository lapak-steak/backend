const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const env = require('../config/env');
const { TooManyRequestsError } = require('../exceptions');

function createRateLimitHandler(message) {
  return (req, res, next, options) => {
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil(
        req.rateLimit?.resetTime
          ? (req.rateLimit.resetTime.getTime() - Date.now()) / 1000
          : options.windowMs / 1000,
      ),
    );

    if (!res.getHeader('Retry-After')) {
      res.setHeader('Retry-After', String(retryAfterSeconds));
    }

    next(new TooManyRequestsError(message));
  };
}

function createApiRateLimiter({
  windowMs = 60 * 1000,
  limit = 300,
} = {}) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: createRateLimitHandler(
      'Terlalu banyak permintaan dalam waktu singkat, silakan coba lagi sebentar lagi',
    ),
  });
}

function createLoginRateLimiter({
  windowMs = 15 * 60 * 1000,
  limit = 10,
} = {}) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    keyGenerator: (req) => {
      const ipKey = ipKeyGenerator(req.ip || '127.0.0.1');
      const username =
        typeof req.body?.username === 'string'
          ? req.body.username.trim().toLowerCase().slice(0, 50)
          : '';
      return username ? `${ipKey}:${username}` : ipKey;
    },
    handler: createRateLimitHandler(
      'Terlalu banyak percobaan login gagal, silakan coba lagi nanti',
    ),
  });
}

function createAiRateLimiter({
  windowMs = env.aiRateLimitWindowMs,
  limit = env.aiRateLimitMax,
} = {}) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    keyGenerator: (req) =>
      req.user?.id ? `user:${req.user.id}` : ipKeyGenerator(req.ip || '127.0.0.1'),
    handler: createRateLimitHandler(
      'Terlalu banyak permintaan ke layanan AI, silakan coba lagi sebentar lagi',
    ),
  });
}

function createUploadRateLimiter({
  windowMs = 15 * 60 * 1000,
  limit = 30,
} = {}) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    keyGenerator: (req) =>
      req.user?.id ? `upload:${req.user.id}` : `upload:${ipKeyGenerator(req.ip || '127.0.0.1')}`,
    handler: createRateLimitHandler(
      'Terlalu banyak unggahan foto dalam waktu singkat, silakan coba lagi sebentar lagi',
    ),
  });
}

module.exports = {
  createApiRateLimiter,
  createLoginRateLimiter,
  createAiRateLimiter,
  createUploadRateLimiter,
};
