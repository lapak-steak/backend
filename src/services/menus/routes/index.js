const express = require('express');
const { authenticate, authorize } = require('../../../middlewares/auth');
const { requireIdempotencyKey } = require('../../../middlewares/idempotency');
const { createUploadRateLimiter } = require('../../../middlewares/rateLimiter');
const { uploadMenuImageMiddleware } = require('../../../middlewares/uploadMenuImage');
const { validate } = require('../../../middlewares/validate');
const {
  menuIdParamSchema,
  listMenusQuerySchema,
  menuBodySchema,
  menuAvailabilityBodySchema,
  updateMenuRecipesBodySchema,
} = require('../validator/schema');
const { createMenuController } = require('../controller/menuController');

function bindMenuImageMetaForIdempotency(req, _res, next) {
  if (req.menuImageUpload) {
    req.body = {
      image_hash: req.menuImageUpload.imageHash,
      mime_type: req.menuImageUpload.mimeType,
      file_size_bytes: req.menuImageUpload.sizeBytes,
    };
  }
  return next();
}

function createMenuRouter({
  repository,
  imageStorage,
  authenticateMiddleware = authenticate,
  idempotencyMiddleware = requireIdempotencyKey,
  uploadMiddleware = uploadMenuImageMiddleware,
  uploadRateLimiter,
} = {}) {
  const router = express.Router();
  const controller = createMenuController({ repository, imageStorage });
  const activeUploadLimiter = uploadRateLimiter || createUploadRateLimiter();

  router.get(
    '/menus',
    authenticateMiddleware,
    authorize('owner', 'staff'),
    validate(listMenusQuerySchema, 'query'),
    controller.listMenus,
  );

  router.post(
    '/menus/upload-image',
    authenticateMiddleware,
    authorize('owner', 'staff'),
    activeUploadLimiter,
    uploadMiddleware,
    bindMenuImageMetaForIdempotency,
    idempotencyMiddleware,
    controller.uploadMenuImage,
  );

  router.post(
    '/menus',
    authenticateMiddleware,
    authorize('owner', 'staff'),
    validate(menuBodySchema, 'body'),
    idempotencyMiddleware,
    controller.createMenu,
  );

  router.put(
    '/menus/:id',
    authenticateMiddleware,
    authorize('owner', 'staff'),
    validate(menuIdParamSchema, 'params'),
    validate(menuBodySchema, 'body'),
    controller.updateMenu,
  );

  router.delete(
    '/menus/:id',
    authenticateMiddleware,
    authorize('owner', 'staff'),
    validate(menuIdParamSchema, 'params'),
    controller.deleteMenu,
  );

  router.patch(
    '/menus/:id/availability',
    authenticateMiddleware,
    authorize('owner', 'staff'),
    validate(menuIdParamSchema, 'params'),
    validate(menuAvailabilityBodySchema, 'body'),
    controller.updateMenuAvailability,
  );

  router.put(
    '/menus/:id/recipes',
    authenticateMiddleware,
    authorize('owner', 'staff'),
    validate(menuIdParamSchema, 'params'),
    validate(updateMenuRecipesBodySchema, 'body'),
    controller.updateMenuRecipes,
  );

  return router;
}

module.exports = {
  createMenuRouter,
};
