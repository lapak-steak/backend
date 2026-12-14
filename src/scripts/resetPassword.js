const readline = require('node:readline');
const bcrypt = require('bcryptjs');
const { getPool, closeDatabase } = require('../config/database');

const BCRYPT_ROUNDS = 10;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 128;

function parseCliArgs(argv = process.argv.slice(2)) {
  let username = '';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--password' || arg.startsWith('--password=') || arg === '-p') {
      throw new Error(
        'Demi keamanan, jangan kirim sandi lewat argumen CLI. Gunakan prompt interaktif atau env RESET_NEW_PASSWORD.',
      );
    }
    if (arg.startsWith('--username=')) {
      username = arg.slice('--username='.length).trim();
    } else if (arg === '--username' && i + 1 < argv.length) {
      username = String(argv[i + 1]).trim();
      i += 1;
    }
  }

  return { username };
}

function validateNewPassword(username, newPassword) {
  if (typeof newPassword !== 'string' || newPassword.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`Kata sandi baru minimal ${MIN_PASSWORD_LENGTH} karakter`);
  }

  if (newPassword.length > MAX_PASSWORD_LENGTH) {
    throw new Error(`Kata sandi baru maksimal ${MAX_PASSWORD_LENGTH} karakter`);
  }

  if (username && newPassword.toLowerCase() === username.toLowerCase()) {
    throw new Error('Kata sandi baru tidak boleh sama dengan username');
  }
}

async function resetUserPassword({
  pool,
  username,
  newPassword,
  bcryptRounds = BCRYPT_ROUNDS,
}) {
  if (!pool) {
    throw new Error('DATABASE_URL belum dikonfigurasi');
  }

  const normalizedUsername = typeof username === 'string' ? username.trim() : '';
  if (!normalizedUsername) {
    throw new Error('Parameter --username wajib diisi');
  }

  validateNewPassword(normalizedUsername, newPassword);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { rows } = await client.query(
      `SELECT id, username, full_name, role, is_active
       FROM users
       WHERE LOWER(username) = LOWER($1)
       LIMIT 1
       FOR UPDATE`,
      [normalizedUsername],
    );

    const user = rows[0];
    if (!user) {
      throw new Error(`Pengguna dengan username "${normalizedUsername}" tidak ditemukan`);
    }

    const passwordHash = await bcrypt.hash(newPassword, bcryptRounds);

    await client.query(
      `UPDATE users
       SET password_hash = $2,
           password_changed_at = NOW(),
           updated_at = NOW()
       WHERE id = $1`,
      [user.id, passwordHash],
    );

    const revokeResult = await client.query(
      `UPDATE authentications
       SET revoked_at = NOW()
       WHERE user_id = $1 AND revoked_at IS NULL`,
      [user.id],
    );

    await client.query('COMMIT');

    return {
      id: user.id,
      username: user.username,
      full_name: user.full_name,
      role: user.role,
      is_active: user.is_active,
      revoked_sessions: revokeResult.rowCount || 0,
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

function promptHidden(label) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      reject(new Error('Terminal non-interaktif membutuhkan env RESET_NEW_PASSWORD'));
      return;
    }

    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: true,
    });

    const originalWrite = rl._writeToOutput;
    rl._writeToOutput = function writeMasked(chunk) {
      if (chunk.includes('\n') || chunk.includes('\r')) {
        originalWrite.call(rl, chunk);
      } else if (rl.stdoutMuted) {
        originalWrite.call(rl, '*');
      } else {
        originalWrite.call(rl, chunk);
      }
    };

    rl.stdoutMuted = false;
    rl.question(label, (answer) => {
      rl.stdoutMuted = false;
      process.stdout.write('\n');
      rl.close();
      resolve(answer);
    });
    rl.stdoutMuted = true;
  });
}

async function main() {
  const { username } = parseCliArgs(process.argv.slice(2));
  if (!username) {
    process.stderr.write(
      'Penggunaan: npm run user:reset-password -- --username=<username>\n',
    );
    process.exitCode = 1;
    return;
  }

  let newPassword = process.env.RESET_NEW_PASSWORD;
  if (newPassword !== undefined) {
    delete process.env.RESET_NEW_PASSWORD;
  } else {
    newPassword = await promptHidden('Kata sandi baru (minimal 8 karakter): ');
    const confirmPassword = await promptHidden('Ulangi kata sandi baru: ');
    if (newPassword !== confirmPassword) {
      throw new Error('Konfirmasi kata sandi tidak cocok');
    }
  }

  try {
    const result = await resetUserPassword({
      pool: getPool(),
      username,
      newPassword,
    });

    process.stdout.write(
      `Berhasil memperbarui kata sandi untuk "${result.username}" (${result.role}) dan mencabut ${result.revoked_sessions} sesi aktif.\n`,
    );
  } finally {
    await closeDatabase();
  }
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`Gagal mereset kata sandi: ${err.message}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  parseCliArgs,
  validateNewPassword,
  resetUserPassword,
};