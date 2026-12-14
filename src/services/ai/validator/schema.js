const Joi = require('joi');
const { validateCalendarDate } = require('../../stocks/validator/schema');

const AI_HISTORY_SORT_WHITELIST = ['created_at:desc', 'created_at:asc'];

const predictBodySchema = Joi.object({
  target_date: Joi.string().custom(validateCalendarDate).optional(),
  ingredient_ids: Joi.array().items(Joi.string().uuid()).max(100).unique().optional(),
  force_refresh: Joi.boolean().default(false),
}).default({});

const latestPredictQuerySchema = Joi.object({
  target_date: Joi.string().custom(validateCalendarDate).optional(),
});

const xaiRecapBodySchema = Joi.object({
  target_date: Joi.string().custom(validateCalendarDate).optional(),
  ingredient_id: Joi.string().uuid().allow(null).optional(),
  force_refresh: Joi.boolean().default(false),
}).default({});

const xaiFinanceBodySchema = Joi.object({
  target_date: Joi.string().custom(validateCalendarDate).optional(),
  force_refresh: Joi.boolean().default(false),
}).default({});

const listAiHistoryQuerySchema = Joi.object({
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(20),
  start_date: Joi.string().custom(validateCalendarDate).optional(),
  end_date: Joi.string().custom(validateCalendarDate).optional(),
  request_type: Joi.string()
    .valid('prediction', 'xai_recap', 'ocr', 'xai_finance', 'xai_timeseries')
    .optional(),
  status: Joi.string().valid('queued', 'processing', 'succeeded', 'failed').optional(),
  sort: Joi.string()
    .valid(...AI_HISTORY_SORT_WHITELIST)
    .default('created_at:desc'),
}).custom((value, helpers) => {
  if (value.start_date && value.end_date && value.start_date > value.end_date) {
    return helpers.message('start_date tidak boleh lebih besar dari end_date');
  }
  return value;
});

const jobIdParamSchema = Joi.object({
  job_id: Joi.string().uuid().required(),
});

const receiptIdParamSchema = Joi.object({
  receipt_id: Joi.string().uuid().required(),
});

const confirmOcrItemSchema = Joi.object({
  ingredient_id: Joi.string().uuid().required(),
  qty: Joi.number().min(0.001).max(9999999).required(),
  unit_cost: Joi.number().min(0).max(9999999999).required(),
});

const confirmOcrBodySchema = Joi.object({
  recorded_at: Joi.date().iso().optional(),
  notes: Joi.string().trim().max(500).empty('').allow(null).default(null),
  items: Joi.array().items(confirmOcrItemSchema).min(1).max(100).required(),
});

module.exports = {
  AI_HISTORY_SORT_WHITELIST,
  predictBodySchema,
  latestPredictQuerySchema,
  xaiRecapBodySchema,
  xaiFinanceBodySchema,
  listAiHistoryQuerySchema,
  jobIdParamSchema,
  receiptIdParamSchema,
  confirmOcrItemSchema,
  confirmOcrBodySchema,
};
