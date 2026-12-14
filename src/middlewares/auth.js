const { getPool } = require('../config/database');
const { AuthError, AuthorizationError } = require('../exceptions');
const { verifyAccessToken } = require('../utils/jwt');

async function defaultFindUserById(userId) {
  const pool = getPool();
  if (!pool) {
    throw new Error('DATABASE_URL is not configured');
  }

  const { rows } = await pool.query(
    'SELECT id, username, full_name, email, role, is_active, password_changed_at FROM users WHERE id = $1 LIMIT 1',
    [userId],
  );
  return rows[0] || null;
}

function createAuthenticate({
  findUserById = defaultFindUserById,
  verifyToken = verifyAccessToken,
} = {}) {
  return async (req, _res, next) => {
    try {
      const authHeader = req.get('authorization');
      if (!authHeader) {
        throw new AuthError('Token autentikasi diperlukan', { code: 'UNAUTHORIZED' });
      }

      const parts = authHeader.trim().split(/\s+/);
      if (parts.length !== 2 || parts[0].toLowerCase() !== 'bearer' || !parts[1]) {
        throw new AuthError('Format header Authorization harus Bearer <token>', {
          code: 'UNAUTHORIZED',
        });
      }

      const payload = verifyToken(parts[1]);
      const user = await findUserById(payload.sub);

      if (!user) {
        throw new AuthError('Pengguna tidak ditemukan atau sesi tidak valid', {
          code: 'UNAUTHORIZED',
        });
      }

      if (!user.is_active) {
        throw new AuthError('Akun pengguna telah dinonaktifkan', {
          code: 'ACCOUNT_INACTIVE',
        });
      }

      if (user.password_changed_at && typeof payload.iat === 'number') {
        const changedAtSec = Math.floor(new Date(user.password_changed_at).getTime() / 1000);
        if (Number.isFinite(changedAtSec) && payload.iat < changedAtSec) {
          throw new AuthError('Kata sandi telah diperbarui, silakan login kembali', {
            code: 'TOKEN_REVOKED',
          });
        }
      }

      req.user = {
        id: user.id,
        username: user.username,
        full_name: user.full_name,
        email: user.email,
        role: user.role,
        is_active: user.is_active,
      };

      return next();
    } catch (err) {
      return next(err);
    }
  };
}

function authorize(...allowedRoles) {
  return (req, _res, next) => {
    if (!req.user) {
      return next(new AuthError('Autentikasi diperlukan', { code: 'UNAUTHORIZED' }));
    }

    if (!allowedRoles.includes(req.user.role)) {
      return next(
        new AuthorizationError('Anda tidak memiliki izin untuk mengakses sumber daya ini', {
          code: 'FORBIDDEN',
        }),
      );
    }

    return next();
  };
}

const authenticate = createAuthenticate();

module.exports = {
  createAuthenticate,
  authenticate,
  authorize,
};