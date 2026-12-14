const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const env = require('./config/env');
const { AuthorizationError } = require('./exceptions');
const requestLogger = require('./middlewares/requestLogger');
const { createApiRateLimiter } = require('./middlewares/rateLimiter');
const { notFoundHandler, errorHandler } = require('./middlewares/errorHandler');
const { createHealthRouter } = require('./routes/health');
const { createApiV1Router } = require('./routes');

function createCorsOptions() {
  const allowedOrigins = new Set(env.corsOrigins);

  return {
    origin(origin, callback) {
      if (!origin || allowedOrigins.has(origin)) {
        return callback(null, true);
      }
      return callback(
        new AuthorizationError('Origin not allowed by CORS', {
          code: 'CORS_NOT_ALLOWED',
        }),
      );
    },
    credentials: true,
    exposedHeaders: ['Retry-After', 'X-Request-Id', 'Idempotency-Replayed'],
    optionsSuccessStatus: 204,
  };
}

function createApp({
  checkDb,
  checkAi,
  checkStreamlit,
  isShuttingDown,
  enableApiDocs,
  authenticationRepository,
  userRepository,
  ingredientRepository,
  stockRepository,
  dashboardRepository,
  aiRepository,
  menuRepository,
  menuImageStorage,
  cashierRepository,
  financeRepository,
  aiClient,
  authenticateMiddleware,
  idempotencyMiddleware,
  apiRateLimiter,
  loginRateLimiter,
  aiRateLimiter,
  uploadRateLimiter,
  aiScheduleDays,
  aiCooldownMinutes,
  aiNowFn,
  streamlitBaseUrl,
  dsTokenSecret,
  dsTokenTtlSeconds,
} = {}) {
  const app = express();

  app.disable('x-powered-by');
  if (env.trustProxy) {
    app.set('trust proxy', 1);
  }

  app.use(helmet());
  app.use(cors(createCorsOptions()));
  app.use(express.json({ limit: '1mb' }));
  app.use(requestLogger);

  app.use('/', createHealthRouter({ checkDb, checkAi, checkStreamlit, isShuttingDown }));
  app.use(
    '/api/v1',
    apiRateLimiter || createApiRateLimiter(),
    createApiV1Router({
      enableApiDocs,
      authenticationRepository,
      userRepository,
      ingredientRepository,
      stockRepository,
      dashboardRepository,
      aiRepository,
      menuRepository,
      menuImageStorage,
      cashierRepository,
      financeRepository,
      aiClient,
      authenticateMiddleware,
      idempotencyMiddleware,
      loginRateLimiter,
      aiRateLimiter,
      uploadRateLimiter,
      aiScheduleDays,
      aiCooldownMinutes,
      aiNowFn,
      checkStreamlit,
      streamlitBaseUrl,
      dsTokenSecret,
      dsTokenTtlSeconds,
    }),
  );

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

module.exports = { createApp };