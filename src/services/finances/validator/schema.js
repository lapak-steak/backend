const Joi = require('joi');
const { validateCalendarDate } = require('../../stocks/validator/schema');

const FINANCE_SORT_WHITELIST = [
  'recorded_at:desc',
  'recorded_at:asc',
  'amount:desc',
  'amount:asc',
];

function validateDateRange(value, helpers) {
  if (value.start_date && value.end_date && value.start_date > value.end_date) {
    return helpers.message('start_date tidak boleh lebih besar dari end_date');
  }
  return value;
}

const listFinancesQuerySchema = Joi.object({
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(20),
  start_date: Joi.string().custom(validateCalendarDate).optional(),
  end_date: Joi.string().custom(validateCalendarDate).optional(),
  type: Joi.string().valid('income', 'expense').optional(),
  category: Joi.string().trim().max(50).empty('').optional(),
  source: Joi.string().valid('manual', 'cashier', 'ocr').optional(),
  sort: Joi.string()
    .valid(...FINANCE_SORT_WHITELIST)
    .default('recorded_at:desc'),
}).custom(validateDateRange);

const createFinanceBodySchema = Joi.object({
  type: Joi.string().valid('income', 'expense').required(),
  category: Joi.string().trim().min(2).max(50).required(),
  amount: Joi.number().min(0.01).max(9999999999).required(),
  description: Joi.string().trim().min(2).max(500).required(),
  payment_method: Joi.string().trim().max(30).empty('').allow(null).default(null),
  counterparty: Joi.string().trim().max(120).empty('').allow(null).default(null),
  recorded_at: Joi.date().iso().optional(),
});

const financeSummaryQuerySchema = Joi.object({
  start_date: Joi.string().custom(validateCalendarDate).optional(),
  end_date: Joi.string().custom(validateCalendarDate).optional(),
}).custom(validateDateRange);

const financeIdParamSchema = Joi.object({
  id: Joi.string().uuid().required(),
});

module.exports = {
  FINANCE_SORT_WHITELIST,
  listFinancesQuerySchema,
  financeIdParamSchema,
  createFinanceBodySchema,
  financeSummaryQuerySchema,
};
