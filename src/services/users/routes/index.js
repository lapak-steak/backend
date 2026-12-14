const express = require('express');
const { authenticate, authorize } = require('../../../middlewares/auth');
const { requireIdempotencyKey } = require('../../../middlewares/idempotency');
const { validate } = require('../../../middlewares/validate');
const {
  userIdParamSchema,
  listUsersQuerySchema,
  createUserSchema,
  updateUserSchema,
} = require('../validator/schema');
const { createUserController } = require('../controller/userController');

function createUserRouter({
  repository,
  authenticateMiddleware = authenticate,
  idempotencyMiddleware = requireIdempotencyKey,
} = {}) {
  const router = express.Router();
  const controller = createUserController({ repository });

  router.get('/users/me', authenticateMiddleware, controller.getMe);

  router.get(
    '/users',
    authenticateMiddleware,
    authorize('owner'),
    validate(listUsersQuerySchema, 'query'),
    controller.listUsers,
  );

  router.post(
    '/users',
    authenticateMiddleware,
    authorize('owner'),
    validate(createUserSchema, 'body'),
    idempotencyMiddleware,
    controller.createUser,
  );

  router.patch(
    '/users/:id',
    authenticateMiddleware,
    authorize('owner'),
    validate(userIdParamSchema, 'params'),
    validate(updateUserSchema, 'body'),
    controller.updateUser,
  );

  return router;
}

module.exports = {
  createUserRouter,
};
