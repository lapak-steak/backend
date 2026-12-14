const { getPool } = require('../../../config/database');
const { ConflictError } = require('../../../exceptions');
const {
  revokeAllByUserId,
} = require('../../authentications/repositories/authenticationRepository');

const USER_SELECT_COLUMNS = 'id, username, email, full_name, role, is_active, created_at';

function requirePool() {
  const pool = getPool();
  if (!pool) {
    throw new Error('DATABASE_URL is not configured');
  }
  return pool;
}

function mapUniqueViolation(err) {
  if (!err || err.code !== '23505') {
    return null;
  }

  if (err.constraint === 'uq_users_email_lower') {
    return new ConflictError('Email sudah digunakan oleh pengguna lain', {
      code: 'EMAIL_ALREADY_EXISTS',
    });
  }

  return new ConflictError('Username sudah terdaftar', {
    code: 'USERNAME_ALREADY_EXISTS',
  });
}

async function findById(id) {
  const pool = requirePool();
  const { rows } = await pool.query(
    `SELECT ${USER_SELECT_COLUMNS}
     FROM users
     WHERE id = $1
     LIMIT 1`,
    [id],
  );
  return rows[0] || null;
}

async function findAll({ page = 1, limit = 20, role, isActive } = {}) {
  const pool = requirePool();
  const conditions = [];
  const params = [];

  if (role !== undefined) {
    params.push(role);
    conditions.push(`role = $${params.length}`);
  }

  if (isActive !== undefined) {
    params.push(isActive);
    conditions.push(`is_active = $${params.length}`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const countResult = await pool.query(
    `SELECT COUNT(*)::int AS total FROM users ${whereClause}`,
    params,
  );
  const total = countResult.rows[0]?.total ?? 0;

  const offset = (page - 1) * limit;
  const listParams = [...params, limit, offset];
  const limitParam = `$${params.length + 1}`;
  const offsetParam = `$${params.length + 2}`;

  const { rows } = await pool.query(
    `SELECT ${USER_SELECT_COLUMNS}
     FROM users
     ${whereClause}
     ORDER BY created_at DESC, id DESC
     LIMIT ${limitParam} OFFSET ${offsetParam}`,
    listParams,
  );

  return {
    users: rows,
    total,
  };
}

async function createUser({ username, email = null, passwordHash, fullName, role = 'staff', updatedBy }) {
  const pool = requirePool();

  try {
    const { rows } = await pool.query(
      `INSERT INTO users (username, email, password_hash, full_name, role, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING ${USER_SELECT_COLUMNS}`,
      [username, email, passwordHash, fullName, role, updatedBy],
    );
    return rows[0];
  } catch (err) {
    const conflict = mapUniqueViolation(err);
    if (conflict) {
      throw conflict;
    }
    throw err;
  }
}

async function updateUser({
  id,
  fullName,
  email,
  hasEmail = false,
  isActive,
  passwordHash,
  updatedBy,
}) {
  const pool = requirePool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const { rows: existingRows } = await client.query(
      `SELECT id, username, role, is_active
       FROM users
       WHERE id = $1
       FOR UPDATE`,
      [id],
    );

    const existing = existingRows[0];
    if (!existing) {
      await client.query('ROLLBACK');
      return { status: 'not_found' };
    }

    if (existing.role === 'owner' && existing.is_active && isActive === false) {
      const { rows: otherActiveOwners } = await client.query(
        `SELECT id
         FROM users
         WHERE role = 'owner' AND is_active = true AND id <> $1
         FOR UPDATE`,
        [id],
      );

      if (otherActiveOwners.length === 0) {
        await client.query('ROLLBACK');
        return { status: 'last_active_owner' };
      }
    }

    const updates = [];
    const params = [];

    if (fullName !== undefined) {
      params.push(fullName);
      updates.push(`full_name = $${params.length}`);
    }

    if (hasEmail) {
      params.push(email);
      updates.push(`email = $${params.length}`);
    }

    if (isActive !== undefined) {
      params.push(isActive);
      updates.push(`is_active = $${params.length}`);
    }

    if (passwordHash !== undefined) {
      params.push(passwordHash);
      updates.push(`password_hash = $${params.length}`);
      updates.push('password_changed_at = NOW()');
    }

    params.push(updatedBy);
    updates.push(`updated_by = $${params.length}`);
    updates.push('updated_at = NOW()');

    params.push(id);
    const idParam = `$${params.length}`;

    const { rows: updatedRows } = await client.query(
      `UPDATE users
       SET ${updates.join(', ')}
       WHERE id = ${idParam}
       RETURNING ${USER_SELECT_COLUMNS}`,
      params,
    );

    if (passwordHash !== undefined || isActive === false) {
      await revokeAllByUserId(id, client);
    }

    await client.query('COMMIT');
    return {
      status: 'updated',
      user: updatedRows[0],
    };
  } catch (err) {
    await client.query('ROLLBACK');
    const conflict = mapUniqueViolation(err);
    if (conflict) {
      throw conflict;
    }
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  findById,
  findAll,
  createUser,
  updateUser,
};