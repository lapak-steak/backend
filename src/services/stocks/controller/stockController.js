const { NotFoundError } = require('../../../exceptions');
const { sendSuccess } = require('../../../utils/response');
const stockRepository = require('../repositories/stockRepository');

function createStockController({ repository = stockRepository } = {}) {
  async function listBatches(req, res) {
    const {
      page,
      limit,
      ingredient_id: ingredientId,
      expiry_status: expiryStatus,
      include_empty: includeEmpty,
      sort,
    } = req.query;

    const { batches, total } = await repository.listBatches({
      page,
      limit,
      ingredientId,
      expiryStatus,
      includeEmpty,
      sort,
    });

    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

    return sendSuccess(res, {
      statusCode: 200,
      message: 'Daftar batch stok berhasil diambil',
      data: batches,
      meta: {
        page,
        limit,
        total,
        total_pages: totalPages,
      },
    });
  }

  async function listMutations(req, res) {
    const {
      page,
      limit,
      start_date: startDate,
      end_date: endDate,
      ingredient_id: ingredientId,
      type,
      source,
      sort,
    } = req.query;

    const { mutations, total } = await repository.listMutations({
      page,
      limit,
      startDate,
      endDate,
      ingredientId,
      type,
      source,
      sort,
    });

    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

    return sendSuccess(res, {
      statusCode: 200,
      message: 'Riwayat mutasi stok berhasil diambil',
      data: mutations,
      meta: {
        page,
        limit,
        total,
        total_pages: totalPages,
      },
    });
  }

  async function createMutation(req, res) {
    const {
      ingredient_id: ingredientId,
      type,
      qty,
      input_unit: inputUnit,
      unit_cost: unitCost,
      received_at: receivedAt,
      expired_at: expiredAt,
      batch_id: batchId,
      notes,
    } = req.body;

    const result = await repository.recordManualMutation({
      ingredientId,
      type,
      qty,
      inputUnit,
      unitCost,
      receivedAt,
      expiredAt,
      batchId,
      notes,
      userId: req.user.id,
      actorName: req.user.full_name,
    });

    return sendSuccess(res, {
      statusCode: 201,
      message: 'Mutasi stok berhasil dicatat',
      data: result,
    });
  }

  async function getMutationById(req, res) {
    const mutation = await repository.findMutationById(req.params.id);
    if (!mutation) {
      throw new NotFoundError('Riwayat mutasi stok tidak ditemukan', {
        code: 'MUTATION_NOT_FOUND',
      });
    }

    return sendSuccess(res, {
      statusCode: 200,
      message: 'Detail mutasi stok berhasil diambil',
      data: mutation,
    });
  }

  return {
    listBatches,
    listMutations,
    getMutationById,
    createMutation,
  };
}

module.exports = {
  createStockController,
};