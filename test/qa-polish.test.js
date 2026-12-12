const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { shouldSkipRecipeIngredient } = require('../src/services/cashier/repositories/cashierRepository');
const {
  formatActivitySummary,
  formatRupiahDisplay,
} = require('../src/services/dashboard/repositories/dashboardRepository');

describe('QA Polish: Cashier No-Ice Rule & Dashboard Rupiah Format', () => {
  it('melewati pemotongan Es Batu untuk minuman Normal/Hot/Panas namun tetap memotong untuk Dingin/Ice/tanpa opsi', () => {
    const esBatu = { ingredient_name: 'Es Batu' };
    const tehCelup = { ingredient_name: 'Teh Celup' };

    assert.equal(shouldSkipRecipeIngredient(esBatu, { temperature: 'Normal' }), true);
    assert.equal(shouldSkipRecipeIngredient(esBatu, { temperature: 'Hot' }), true);
    assert.equal(shouldSkipRecipeIngredient(esBatu, { temperature: 'Panas' }), true);

    assert.equal(shouldSkipRecipeIngredient(esBatu, { temperature: 'Dingin' }), false);
    assert.equal(shouldSkipRecipeIngredient(esBatu, { temperature: 'Ice' }), false);
    assert.equal(shouldSkipRecipeIngredient(esBatu, null), false);

    assert.equal(shouldSkipRecipeIngredient(tehCelup, { temperature: 'Normal' }), false);
  });

  it('memformat Rupiah pada recent_activities dengan pemisah ribuan tanpa .00 berlebih', () => {
    assert.equal(formatRupiahDisplay('82000.00'), 'Rp82.000');
    assert.equal(formatRupiahDisplay('1500.50'), 'Rp1.500,50');
    assert.equal(
      formatActivitySummary({
        activity_type: 'cashier_transaction',
        amount_value: '82000.00',
      }),
      'Pesanan kasir Rp82.000',
    );
    assert.equal(
      formatActivitySummary({
        activity_type: 'financial_record',
        sub_type: 'expense',
        amount_value: '1500.00',
        item_label: 'Belanja stok masuk',
      }),
      'Pengeluaran Rp1.500 — Belanja stok masuk',
    );
  });
});