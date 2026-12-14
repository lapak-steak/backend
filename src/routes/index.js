const express = require('express');
const env = require('../config/env');
const { createDocsRouter } = require('./docs');
const { createAuthenticationRouter } = require('../services/authentications/routes');
const { createUserRouter } = require('../services/users/routes');
const { createIngredientRouter } = require('../services/ingredients/routes');
const { createStockRouter } = require('../services/stocks/routes');
const { createDashboardRouter } = require('../services/dashboard/routes');
const { createAiRouter } = require('../services/ai/routes');
const { createMenuRouter } = require('../services/menus/routes');
const { createCashierRouter } = require('../services/cashier/routes');
const { createFinanceRouter } = require('../services/finances/routes');

function createApiV1Router({
  enableApiDocs = env.enableApiDocs,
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
} = {}) {
  const router = express.Router();

  if (enableApiDocs) {
    router.use(createDocsRouter());
  }
  router.use(
    createAuthenticationRouter({
      repository: authenticationRepository,
      loginRateLimiter,
    }),
  );
  router.use(
    createUserRouter({
      repository: userRepository,
      authenticateMiddleware,
      idempotencyMiddleware,
    }),
  );
  router.use(
    createIngredientRouter({
      repository: ingredientRepository,
      authenticateMiddleware,
      idempotencyMiddleware,
    }),
  );
  router.use(
    createStockRouter({
      repository: stockRepository,
      authenticateMiddleware,
      idempotencyMiddleware,
    }),
  );
  router.use(
    createDashboardRouter({
      repository: dashboardRepository,
      authenticateMiddleware,
      checkStreamlit,
      streamlitBaseUrl,
      dsTokenSecret,
      dsTokenTtlSeconds,
    }),
  );
  router.use(
    createAiRouter({
      repository: aiRepository,
      aiClient,
      authenticateMiddleware,
      idempotencyMiddleware,
      aiRateLimiter,
      scheduleDays: aiScheduleDays,
      cooldownMinutes: aiCooldownMinutes,
      nowFn: aiNowFn,
    }),
  );
  router.use(
    createMenuRouter({
      repository: menuRepository,
      imageStorage: menuImageStorage,
      authenticateMiddleware,
      idempotencyMiddleware,
      uploadRateLimiter,
    }),
  );
  router.use(
    createCashierRouter({
      repository: cashierRepository,
      authenticateMiddleware,
      idempotencyMiddleware,
    }),
  );
  router.use(
    createFinanceRouter({
      repository: financeRepository,
      authenticateMiddleware,
      idempotencyMiddleware,
    }),
  );

  return router;
}

module.exports = {
  createApiV1Router,
};