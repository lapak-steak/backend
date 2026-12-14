const Joi = require('joi');

const BATCH_SORT_WHITELIST = [
  'received_at:asc',
  'received_at:desc',
  'expired_at:asc',
  'expired_at:desc',
];

const MUTATION_SORT_WHITELIST = [
  'created_at:desc',
  'created_at:asc',
  'qty:desc',
  'qty:asc',
];

function validateCalendarDate(value, helpers) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return helpers.message('Tanggal harus berformat YYYY-MM-DD');
  }
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() + 1 !== month ||
    date.getUTCDate() !== day
  ) {
    return helpers.message('Tanggal kalender tidak valid');
  }
  return value;
}

const listBatchesQuerySchema = Joi.object({
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(20),
  ingredient_id: Joi.string().uuid().optional(),
  expiry_status: Joi.string().valid('SAFE', 'WARNING', 'EXPIRED').optional(),
  include_empty: Joi.boolean().default(false),
  sort: Joi.string()
    .valid(...BATCH_SORT_WHITELIST)
    .default('received_at:asc'),
});

const listMutationsQuerySchema = Joi.object({
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(20),
  start_date: Joi.string().custom(validateCalendarDate).optional(),
  end_date: Joi.string().custom(validateCalendarDate).optional(),
  ingredient_id: Joi.string().uuid().optional(),
  type: Joi.string().valid('in', 'used', 'wasted').optional(),
  source: Joi.string().valid('manual', 'cashier', 'ocr').optional(),
  sort: Joi.string()
    .valid(...MUTATION_SORT_WHITELIST)
    .default('created_at:desc'),
}).custom((value, helpers) => {
  if (value.start_date && value.end_date && value.start_date > value.end_date) {
    return helpers.message('start_date tidak boleh lebih besar dari end_date');
  }
  return value;
});

const createMutationSchema = Joi.object({
  ingredient_id: Joi.string().uuid().required(),
  type: Joi.string().valid('in', 'used', 'wasted').required(),
  qty: Joi.number().greater(0).max(9999999).required(),
  input_unit: Joi.string()
    .trim()
    .lowercase()
    .min(1)
    .max(20)
    .pattern(/^[a-z0-9._-]+$/)
    .empty('')
    .optional(),
  unit_cost: Joi.number().min(0).max(9999999999).allow(null).optional(),
  received_at: Joi.date().iso().optional(),
  expired_at: Joi.date().iso().optional(),
  batch_id: Joi.string().uuid().allow(null).optional(),
  notes: Joi.string().trim().max(500).empty('').allow(null).default(null),
}).custom((value, helpers) => {
  if (value.batch_id && value.type !== 'wasted') {
    return helpers.message('batch_id hanya boleh diisi untuk mutasi bertipe wasted');
  }
  if (value.received_at && value.expired_at && value.expired_at <= value.received_at) {
    return helpers.message('expired_at harus lebih besar dari received_at');
  }
  return value;
});

const mutationIdParamSchema = Joi.object({
  id: Joi.string().uuid().required(),
});

module.exports = {
  BATCH_SORT_WHITELIST,
  MUTATION_SORT_WHITELIST,
  validateCalendarDate,
  listBatchesQuerySchema,
  listMutationsQuerySchema,
  mutationIdParamSchema,
  createMutationSchema,
};