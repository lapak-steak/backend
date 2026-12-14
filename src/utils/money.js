const { InvariantError } = require('../exceptions');
const { formatMoney } = require('./units');

const MAX_MONEY_CENTS = 999999999999n; // NUMERIC(12,2) max: 9,999,999,999.99

function toCents(
  value,
  {
    allowNegative = false,
    errorMessage = 'Nilai nominal uang tidak valid',
  } = {},
) {
  const normalized = formatMoney(value);
  if (normalized === null) {
    throw new InvariantError(errorMessage, {
      code: 'VALIDATION_ERROR',
    });
  }

  const negative = normalized.startsWith('-');
  const unsigned = negative ? normalized.slice(1) : normalized;
  const [intPart, fracPart = '00'] = unsigned.split('.');
  const cents = BigInt(intPart) * 100n + BigInt(fracPart.padEnd(2, '0').slice(0, 2));
  const signedCents = negative ? -cents : cents;

  if (!allowNegative && signedCents < 0n) {
    throw new InvariantError(errorMessage, {
      code: 'VALIDATION_ERROR',
    });
  }

  return signedCents;
}

function formatCents(cents) {
  const value = typeof cents === 'bigint' ? cents : BigInt(cents);
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const intPart = abs / 100n;
  const fracPart = String(abs % 100n).padStart(2, '0');
  return `${negative ? '-' : ''}${intPart}.${fracPart}`;
}

module.exports = {
  MAX_MONEY_CENTS,
  toCents,
  formatCents,
};
