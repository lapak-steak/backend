const { NotFoundError } = require('../../../exceptions');
const { sendSuccess } = require('../../../utils/response');
const financeRepository = require('../repositories/financeRepository');

function createFinanceController({ repository = financeRepository } = {}) {
  async function listFinances(req, res) {
    const {
      page,
      limit,
      start_date: startDate,
      end_date: endDate,
      type,
      category,
      source,
      sort,
    } = req.query;

    const { records, total } = await repository.findAll({
      page,
      limit,
      startDate,
      endDate,
      type,
      category,
      source,
      sort,
    });

    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

    return sendSuccess(res, {
      statusCode: 200,
      message: 'Daftar keuangan berhasil diambil',
      data: records,
      meta: {
        page,
        limit,
        total,
        total_pages: totalPages,
      },
    });
  }

  async function createFinance(req, res) {
    const {
      type,
      category,
      amount,
      description,
      payment_method: paymentMethod,
      counterparty,
      recorded_at: recordedAt,
    } = req.body;

    const created = await repository.createRecord({
      type,
      category,
      amount,
      description,
      paymentMethod,
      counterparty,
      recordedAt,
      userId: req.user.id,
      actorName: req.user.full_name || null,
    });

    return sendSuccess(res, {
      statusCode: 201,
      message: 'Transaksi keuangan berhasil dicatat',
      data: created,
    });
  }

  async function getFinanceSummary(req, res) {
    const { start_date: startDate, end_date: endDate } = req.query;
    const summary = await repository.getSummary({ startDate, endDate });

    return sendSuccess(res, {
      statusCode: 200,
      message: 'Rekap keuangan berhasil diambil',
      data: summary,
    });
  }

  async function getFinanceById(req, res) {
    const record = await repository.findById(req.params.id);
    if (!record) {
      throw new NotFoundError('Catatan keuangan tidak ditemukan', {
        code: 'FINANCE_RECORD_NOT_FOUND',
      });
    }

    return sendSuccess(res, {
      statusCode: 200,
      message: 'Detail catatan keuangan berhasil diambil',
      data: record,
    });
  }

  return {
    listFinances,
    getFinanceById,
    createFinance,
    getFinanceSummary,
  };
}

module.exports = {
  createFinanceController,
};
