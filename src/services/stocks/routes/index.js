const express = require('express');
const { authenticate, authorize } = require('../../../middlewares/auth');
const { requireIdempotencyKey } = require('../../../middlewares/idempotency');
const { validate } = require('../../../middlewares/validate');
const {
  listBatchesQuerySchema,
  listMutationsQuerySchema,
  mutationIdParamSchema,
  createMutationSchema,
} = require('../validator/schema');
const { createStockController } = require('../controller/stockController');

function createStockRouter({
  repository,
  authenticateMiddleware = authenticate,
  idempotencyMiddleware = requireIdempotencyKey,
} = {}) {
  const router = express.Router();
  const controller = createStockController({ repository });

  router.get(
    '/stocks/batches',
    authenticateMiddleware,
    authorize('owner', 'staff'),
    validate(listBatchesQuerySchema, 'query'),
    controller.listBatches,
  );

  router.get(
    '/stocks/mutations',
    authenticateMiddleware,
    authorize('owner', 'staff'),
    validate(listMutationsQuerySchema, 'query'),
    controller.listMutations,
  );

  router.get(
    '/stocks/mutations/:id',
    authenticateMiddleware,
    authorize('owner', 'staff'),
    validate(mutationIdParamSchema, 'params'),
    controller.getMutationById,
  );

  router.post(
    '/stocks/mutations',
    authenticateMiddleware,
    authorize('owner', 'staff'),
    validate(createMutationSchema, 'body'),
    idempotencyMiddleware,
    controller.createMutation,
  );

  return router;
}

module.exports = {
  createStockRouter,
};
