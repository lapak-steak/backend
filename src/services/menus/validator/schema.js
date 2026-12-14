const Joi = require('joi');

const LOCAL_MENU_IMAGE_REGEX = /^\/menu\/[\w-]+\.(?:jpe?g|png|webp)$/i;

function validateMenuImageUrl(value, helpers) {
  if (value === null || value === undefined || value === '') {
    return value;
  }

  if (LOCAL_MENU_IMAGE_REGEX.test(value)) {
    return value;
  }

  if (/^https?:\/\//i.test(value)) {
    try {
      const parsed = new URL(value);
      const host = (parsed.hostname || '').toLowerCase();
      const isLocalHttp =
        parsed.protocol === 'http:' && (host === 'localhost' || host === '127.0.0.1');
      if (parsed.hostname && (parsed.protocol === 'https:' || isLocalHttp)) {
        return value;
      }
    } catch {
      return helpers.message(
        'image_url harus berupa URL https:// yang valid atau path /menu/<nama>.(jpg|jpeg|png|webp)',
      );
    }
  }

  return helpers.message(
    'image_url harus berupa URL https:// yang valid atau path /menu/<nama>.(jpg|jpeg|png|webp)',
  );
}

const menuIdParamSchema = Joi.object({
  id: Joi.string().uuid().required(),
});

const listMenusQuerySchema = Joi.object({
  category: Joi.string().trim().max(50).empty('').optional(),
  is_active: Joi.boolean().default(true),
});

const menuOptionSchema = Joi.object({
  key: Joi.string().trim().min(1).max(40).required(),
  name: Joi.string().trim().min(1).max(60).required(),
  values: Joi.array().items(Joi.string().trim().min(1).max(60)).min(1).max(20).required(),
});

const menuBodySchema = Joi.object({
  name: Joi.string().trim().min(2).max(100).required(),
  category: Joi.string().trim().max(50).empty('').allow(null).default(null),
  price: Joi.number().min(0).max(9999999999).required(),
  image_url: Joi.string()
    .trim()
    .max(255)
    .empty('')
    .allow(null)
    .custom(validateMenuImageUrl)
    .default(null),
  options: Joi.array().items(menuOptionSchema).max(10).allow(null).default(null),
});

const menuAvailabilityBodySchema = Joi.object({
  is_active: Joi.boolean().required(),
});

const recipeItemSchema = Joi.object({
  ingredient_id: Joi.string().uuid().required(),
  qty_per_portion: Joi.number().min(0.001).max(9999999).required(),
});

const updateMenuRecipesBodySchema = Joi.object({
  recipes: Joi.array()
    .items(recipeItemSchema)
    .min(1)
    .max(100)
    .unique('ingredient_id')
    .messages({
      'array.unique': 'Daftar resep tidak boleh memuat ingredient_id yang duplikat',
    })
    .required(),
});

module.exports = {
  menuIdParamSchema,
  listMenusQuerySchema,
  menuBodySchema,
  menuAvailabilityBodySchema,
  updateMenuRecipesBodySchema,
};