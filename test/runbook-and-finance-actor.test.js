const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const { formatFinanceRow } = require('../src/services/finances/repositories/financeRepository');
const {
  parseCliArgs,
  validateNewPassword,
  resetUserPassword,
} = require('../src/scripts/resetPassword');

describe('PR #18 — Audit Pencatat Keuangan & Runbook CLI Reset Sandi', () => {
  it('formatFinanceRow mengembalikan created_by_name dari JOIN, fallback, atau null', () => {
    const baseRow = {
      id: '11111111-1111-4111-8111-111111111111',
      type: 'expense',
      category: 'Bahan baku',
      amount: '125000',
      description: 'Belanja harian',
      payment_method: 'Tunai',
      counterparty: 'Pasar',
      source: 'manual',
      reference_type: null,
      reference_id: null,
      recorded_at: '2026-12-13T01:00:00.000Z',
      created_by: '22222222-2222-4222-8222-222222222222',
      created_at: '2026-12-13T01:00:00.000Z',
    };

    const fromJoin = formatFinanceRow({ ...baseRow, created_by_name: 'Budi Santoso' });
    assert.equal(fromJoin.created_by_name, 'Budi Santoso');
    assert.equal(fromJoin.amount, '125000.00');

    const fromFallback = formatFinanceRow(baseRow, 'Yulia Agustin');
    assert.equal(fromFallback.created_by_name, 'Yulia Agustin');

    const withoutActor = formatFinanceRow(baseRow);
    assert.equal(withoutActor.created_by_name, null);
  });

  it('parseCliArgs & validateNewPassword menolak argumen --password plaintext dan sandi lemah', () => {
    assert.deepEqual(parseCliArgs(['--username=yulia']), { username: 'yulia' });
    assert.deepEqual(parseCliArgs(['--username', 'yulia']), { username: 'yulia' });

    assert.throws(() => parseCliArgs(['--username=yulia', '--password=rahasia']), /argumen CLI/i);
    assert.throws(() => parseCliArgs(['--username=yulia', '-p', 'rahasia']), /argumen CLI/i);
    assert.throws(() => validateNewPassword('yulia', '1234567'), /minimal 8 karakter/i);
    assert.throws(() => validateNewPassword('yulia', 'YULIA'), /minimal 8 karakter/i);
    assert.throws(() => validateNewPassword('yulia1234', 'YULIA1234'), /sama dengan username/i);
  });

  it('resetUserPassword memperbarui hash bcrypt dan mencabut sesi aktif dalam 1 transaksi atomik', async () => {
    const queries = [];
    let released = false;
    let savedHash = null;

    const fakePool = {
      async connect() {
        return {
          async query(sql, params = []) {
            const text = sql.trim();
            queries.push(text);
            if (text.startsWith('SELECT id, username')) {
              return {
                rows: [
                  {
                    id: '33333333-3333-4333-8333-333333333333',
                    username: 'yulia',
                    full_name: 'Yulia Agustin',
                    role: 'owner',
                    is_active: true,
                  },
                ],
              };
            }
            if (text.startsWith('UPDATE users')) {
              savedHash = params[1];
              return { rowCount: 1 };
            }
            if (text.startsWith('UPDATE authentications')) {
              return { rowCount: 3 };
            }
            return { rows: [], rowCount: 0 };
          },
          release() {
            released = true;
          },
        };
      },
    };

    const result = await resetUserPassword({
      pool: fakePool,
      username: 'yulia',
      newPassword: 'SandiBaruKuat2026!',
      bcryptRounds: 4,
    });

    assert.equal(released, true);
    assert.equal(result.username, 'yulia');
    assert.equal(result.revoked_sessions, 3);
    assert.equal(queries[0], 'BEGIN');
    assert.equal(queries[queries.length - 1], 'COMMIT');
    assert.equal(await bcrypt.compare('SandiBaruKuat2026!', savedHash), true);
  });

  it('resetUserPassword melakukan ROLLBACK saat username tidak ditemukan', async () => {
    const queries = [];
    let released = false;

    const fakePool = {
      async connect() {
        return {
          async query(sql) {
            const text = sql.trim();
            queries.push(text);
            return { rows: [], rowCount: 0 };
          },
          release() {
            released = true;
          },
        };
      },
    };

    await assert.rejects(
      () =>
        resetUserPassword({
          pool: fakePool,
          username: 'tidak_ada',
          newPassword: 'SandiBaruKuat2026!',
          bcryptRounds: 4,
        }),
      /tidak ditemukan/i,
    );

    assert.equal(released, true);
    assert.equal(queries[0], 'BEGIN');
    assert.equal(queries[queries.length - 1], 'ROLLBACK');
    assert.equal(
      queries.some((q) => q.startsWith('UPDATE ')),
      false,
    );
  });
});