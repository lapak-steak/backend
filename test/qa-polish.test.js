const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  shouldSkipRecipeIngredient,
  getCashierCacheInvalidationScope,
} = require('../src/services/cashier/repositories/cashierRepository');
const {
  formatActivitySummary,
  formatRupiahDisplay,
} = require('../src/services/dashboard/repositories/dashboardRepository');

describe('QA Polish: Cashier Recipe Rules, Smart Cache Scope, & Dashboard Rupiah Format', () => {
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

  it('melewati pemotongan Kentang untuk karbo Nasi Putih Pulen namun tetap memotong untuk Kentang/kombinasi/tanpa opsi', () => {
    const kentang = { ingredient_name: 'Kentang' };
    const ayam = { ingredient_name: 'Ayam Fillet' };

    assert.equal(shouldSkipRecipeIngredient(kentang, { carb: 'Nasi Putih Pulen' }), true);
    assert.equal(shouldSkipRecipeIngredient(kentang, { carb: 'Nasi' }), true);

    assert.equal(shouldSkipRecipeIngredient(kentang, { carb: 'Kentang Goreng Renyah' }), false);
    assert.equal(shouldSkipRecipeIngredient(kentang, { carb: 'Nasi + Kentang' }), false);
    assert.equal(shouldSkipRecipeIngredient(kentang, null), false);

    assert.equal(shouldSkipRecipeIngredient(ayam, { carb: 'Nasi Putih Pulen' }), false);
  });

  it('menentukan cakupan invalidasi Smart Cache kasir dengan tepat saat ada atau tidak ada mutasi stok', () => {
    assert.equal(getCashierCacheInvalidationScope(3), null);
    assert.deepEqual(getCashierCacheInvalidationScope(0), ['xai_finance', 'xai_timeseries']);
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