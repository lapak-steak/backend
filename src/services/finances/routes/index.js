const express = require('express');
const { authenticate, authorize } = require('../../../middlewares/auth');
const { requireIdempotencyKey } = require('../../../middlewares/idempotency');
const { validate } = require('../../../middlewares/validate');
const {
  listFinancesQuerySchema,
  financeIdParamSchema,
  createFinanceBodySchema,
  financeSummaryQuerySchema,
} = require('../validator/schema');
const { createFinanceController } = require('../controller/financeController');

function createFinanceRouter({
  repository,
  authenticateMiddleware = authenticate,
  idempotencyMiddleware = requireIdempotencyKey,
} = {}) {
  const router = express.Router();
  const controller = createFinanceController({ repository });

  router.get(
    '/finances',
    authenticateMiddleware,
    authorize('owner', 'staff'),
    validate(listFinancesQuerySchema, 'query'),
    controller.listFinances,
  );

  router.post(
    '/finances',
    authenticateMiddleware,
    authorize('owner', 'staff'),
    validate(createFinanceBodySchema, 'body'),
    idempotencyMiddleware,
    controller.createFinance,
  );

  router.get(
    '/finances/summary',
    authenticateMiddleware,
    authorize('owner', 'staff'),
    validate(financeSummaryQuerySchema, 'query'),
    controller.getFinanceSummary,
  );

  router.get(
    '/finances/:id',
    authenticateMiddleware,
    authorize('owner', 'staff'),
    validate(financeIdParamSchema, 'params'),
    controller.getFinanceById,
  );

  return router;
}

module.exports = {
  createFinanceRouter,
};
