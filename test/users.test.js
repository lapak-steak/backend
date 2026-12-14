process.env.LOG_LEVEL = 'silent';
process.env.JWT_ACCESS_SECRET = 'test-access-secret-minimum-32-characters-long-123456';
process.env.JWT_REFRESH_SECRET = 'test-refresh-secret-minimum-32-characters-long-123456';

const crypto = require('node:crypto');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { createApp } = require('../src/app');
const { ConflictError } = require('../src/exceptions');
const { createAuthenticate } = require('../src/middlewares/auth');
const { createIdempotencyMiddleware } = require('../src/middlewares/idempotency');
const {
  JWT_ALGORITHM,
  JWT_ISSUER,
  JWT_AUDIENCE,
  signAccessToken,
} = require('../src/utils/jwt');

const OWNER_ID = '11111111-1111-4111-8111-111111111111';
const STAFF_ID = '22222222-2222-4222-8222-222222222222';

function createFakeUserRepository() {
  const users = [
    {
      id: OWNER_ID,
      username: 'yulia',
      email: 'yulia@lapaksteak.example.com',
      full_name: 'Yulia Agustin',
      role: 'owner',
      is_active: true,
      created_at: '2026-11-29T08:00:00.000Z',
    },
    {
      id: STAFF_ID,
      username: 'budi',
      email: null,
      full_name: 'Budi Santoso',
      role: 'staff',
      is_active: true,
      created_at: '2026-11-29T08:05:00.000Z',
    },
  ];

  const revokedUserIds = [];

  return {
    users,
    revokedUserIds,
    async findById(id) {
      return users.find((u) => u.id === id) || null;
    },
    async findAll({ page = 1, limit = 20, role, isActive } = {}) {
      let filtered = [...users];
      if (role !== undefined) {
        filtered = filtered.filter((u) => u.role === role);
      }
      if (isActive !== undefined) {
        filtered = filtered.filter((u) => u.is_active === isActive);
      }
      const total = filtered.length;
      const offset = (page - 1) * limit;
      return {
        users: filtered.slice(offset, offset + limit),
        total,
      };
    },
    async createUser({ username, email = null, fullName, role = 'staff' }) {
      const duplicateUsername = users.some(
        (u) => u.username.toLowerCase() === username.toLowerCase(),
      );
      if (duplicateUsername) {
        throw new ConflictError('Username sudah terdaftar', {
          code: 'USERNAME_ALREADY_EXISTS',
        });
      }

      if (email !== null) {
        const duplicateEmail = users.some(
          (u) => u.email && u.email.toLowerCase() === email.toLowerCase(),
        );
        if (duplicateEmail) {
          throw new ConflictError('Email sudah digunakan oleh pengguna lain', {
            code: 'EMAIL_ALREADY_EXISTS',
          });
        }
      }

      const created = {
        id: crypto.randomUUID(),
        username,
        email,
        full_name: fullName,
        role,
        is_active: true,
        created_at: new Date().toISOString(),
      };
      users.push(created);
      return created;
    },
    async updateUser({ id, fullName, email, hasEmail = false, isActive, passwordHash }) {
      const target = users.find((u) => u.id === id);
      if (!target) {
        return { status: 'not_found' };
      }

      if (target.role === 'owner' && target.is_active && isActive === false) {
        const otherActiveOwners = users.filter(
          (u) => u.role === 'owner' && u.is_active && u.id !== id,
        );
        if (otherActiveOwners.length === 0) {
          return { status: 'last_active_owner' };
        }
      }

      if (fullName !== undefined) target.full_name = fullName;
      if (hasEmail) target.email = email;
      if (isActive !== undefined) target.is_active = isActive;

      if (passwordHash !== undefined || isActive === false) {
        revokedUserIds.push(id);
      }

      return { status: 'updated', user: { ...target } };
    },
  };
}

function createInMemoryIdempotencyStore() {
  const records = new Map();
  return {
    async claim({ userId, key, endpoint, requestHash }) {
      const ck = `${userId}:${key}`;
      const existing = records.get(ck);
      if (existing) {
        return { claimed: false, existing: { ...existing } };
      }
      records.set(ck, {
        endpoint,
        request_hash: requestHash,
        status: 'processing',
        response_status: null,
        response_body: null,
      });
      return { claimed: true, existing: null };
    },
    async complete({ userId, key, responseStatus, responseBody }) {
      const existing = records.get(`${userId}:${key}`);
      if (existing && existing.status === 'processing') {
        existing.status = 'completed';
        existing.response_status = responseStatus;
        existing.response_body = responseBody;
      }
    },
    async release({ userId, key }) {
      const ck = `${userId}:${key}`;
      const existing = records.get(ck);
      if (existing && existing.status === 'processing') {
        records.delete(ck);
      }
    },
  };
}

function createTestContext() {
  const userRepo = createFakeUserRepository();
  const authenticateMiddleware = createAuthenticate({
    findUserById: (id) => userRepo.findById(id),
  });
  const idempotencyMiddleware = createIdempotencyMiddleware({
    store: createInMemoryIdempotencyStore(),
  });
  const app = createApp({
    userRepository: userRepo,
    authenticateMiddleware,
    idempotencyMiddleware,
  });

  const ownerToken = signAccessToken(userRepo.users[0]).token;
  const staffToken = signAccessToken(userRepo.users[1]).token;

  return { app, userRepo, ownerToken, staffToken };
}

describe('Users & RBAC Endpoints (Phase F)', () => {
  it('SEC-02: GET /api/v1/users/me returns profile and rejects missing, tampered, or expired JWT', async () => {
    const { app, ownerToken, staffToken } = createTestContext();

    const noToken = await request(app).get('/api/v1/users/me');
    assert.equal(noToken.statusCode, 401);
    assert.equal(noToken.body.code, 'UNAUTHORIZED');

    const tampered = await request(app)
      .get('/api/v1/users/me')
      .set('Authorization', `Bearer ${ownerToken}abc`);
    assert.equal(tampered.statusCode, 401);
    assert.equal(tampered.body.code, 'INVALID_TOKEN');

    const expiredToken = jwt.sign(
      { sub: OWNER_ID, username: 'yulia', role: 'owner' },
      process.env.JWT_ACCESS_SECRET,
      {
        algorithm: JWT_ALGORITHM,
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
        expiresIn: -60,
      },
    );
    const expired = await request(app)
      .get('/api/v1/users/me')
      .set('Authorization', `Bearer ${expiredToken}`);
    assert.equal(expired.statusCode, 401);
    assert.equal(expired.body.code, 'TOKEN_EXPIRED');

    const ownerMe = await request(app)
      .get('/api/v1/users/me')
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(ownerMe.statusCode, 200);
    assert.equal(ownerMe.body.data.username, 'yulia');
    assert.equal(ownerMe.body.data.role, 'owner');
    assert.ok(ownerMe.body.data.created_at);

    const staffMe = await request(app)
      .get('/api/v1/users/me')
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(staffMe.statusCode, 200);
    assert.equal(staffMe.body.data.username, 'budi');
    assert.equal(staffMe.body.data.role, 'staff');
  });

  it('GET /api/v1/users/me immediately blocks deactivated user even with unexpired JWT', async () => {
    const { app, userRepo, staffToken } = createTestContext();

    userRepo.users[1].is_active = false;

    const res = await request(app)
      .get('/api/v1/users/me')
      .set('Authorization', `Bearer ${staffToken}`);

    assert.equal(res.statusCode, 401);
    assert.equal(res.body.code, 'ACCOUNT_INACTIVE');
  });

  it('LOGIN-02: RBAC rejects staff with 403 FORBIDDEN on owner-only user management endpoints', async () => {
    const { app, staffToken } = createTestContext();

    const listRes = await request(app)
      .get('/api/v1/users')
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(listRes.statusCode, 403);
    assert.equal(listRes.body.code, 'FORBIDDEN');

    const createRes = await request(app)
      .post('/api/v1/users')
      .set('Authorization', `Bearer ${staffToken}`)
      .send({ username: 'staf_baru', password: 'Password123!', full_name: 'Staf Baru' });
    assert.equal(createRes.statusCode, 403);
    assert.equal(createRes.body.code, 'FORBIDDEN');

    const patchRes = await request(app)
      .patch(`/api/v1/users/${STAFF_ID}`)
      .set('Authorization', `Bearer ${staffToken}`)
      .send({ full_name: 'Diubah Staf' });
    assert.equal(patchRes.statusCode, 403);
    assert.equal(patchRes.body.code, 'FORBIDDEN');
  });

  it('GET /api/v1/users supports pagination, role filtering, and rejects invalid query params', async () => {
    const { app, ownerToken } = createTestContext();

    const okRes = await request(app)
      .get('/api/v1/users?page=1&limit=10&role=staff')
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.body.data.length, 1);
    assert.equal(okRes.body.data[0].username, 'budi');
    assert.deepEqual(okRes.body.meta, { page: 1, limit: 10, total: 1, total_pages: 1 });

    const badQuery = await request(app)
      .get('/api/v1/users?is_active=notabool')
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(badQuery.statusCode, 400);
    assert.equal(badQuery.body.code, 'VALIDATION_ERROR');
  });

  it('POST /api/v1/users validates password != username, strips unknown fields, and rejects duplicates', async () => {
    const { app, ownerToken } = createTestContext();

    const samePass = await request(app)
      .post('/api/v1/users')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ username: 'kasir123', password: 'kasir123', full_name: 'Kasir' });
    assert.equal(samePass.statusCode, 400);
    assert.equal(samePass.body.code, 'VALIDATION_ERROR');

    const missingIdem = await request(app)
      .post('/api/v1/users')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        username: 'kasir_baru',
        password: 'PasswordKasir123!',
        full_name: 'Kasir Baru',
      });
    assert.equal(missingIdem.statusCode, 400);
    assert.equal(missingIdem.body.code, 'INVALID_IDEMPOTENCY_KEY');

    const createKey = crypto.randomUUID();
    const createPayload = {
      username: 'kasir_baru',
      password: 'PasswordKasir123!',
      full_name: 'Kasir Baru',
      is_admin: true,
    };

    const created = await request(app)
      .post('/api/v1/users')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', createKey)
      .send(createPayload);
    assert.equal(created.statusCode, 201);
    assert.equal(created.body.data.username, 'kasir_baru');
    assert.equal(created.body.data.role, 'staff');
    assert.equal(created.body.data.is_admin, undefined);
    assert.equal(created.body.data.password_hash, undefined);

    const replayed = await request(app)
      .post('/api/v1/users')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', createKey)
      .send(createPayload);
    assert.equal(replayed.statusCode, 201);
    assert.equal(replayed.headers['idempotency-replayed'], 'true');
    assert.equal(replayed.body.data.id, created.body.data.id);

    const duplicate = await request(app)
      .post('/api/v1/users')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        username: 'KASIR_BARU',
        password: 'PasswordKasir123!',
        full_name: 'Kasir Duplikat',
      });
    assert.equal(duplicate.statusCode, 409);
    assert.equal(duplicate.body.code, 'USERNAME_ALREADY_EXISTS');
  });

  it('PATCH /api/v1/users/:id enforces 404, password != username, session revocation, and LAST_ACTIVE_OWNER', async () => {
    const { app, userRepo, ownerToken } = createTestContext();

    const emptyPatch = await request(app)
      .patch(`/api/v1/users/${STAFF_ID}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({});
    assert.equal(emptyPatch.statusCode, 400);
    assert.equal(emptyPatch.body.code, 'VALIDATION_ERROR');

    const notFound = await request(app)
      .patch('/api/v1/users/99999999-9999-4999-8999-999999999999')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ full_name: 'Tidak Ada' });
    assert.equal(notFound.statusCode, 404);
    assert.equal(notFound.body.code, 'USER_NOT_FOUND');

    const sameAsUsername = await request(app)
      .patch(`/api/v1/users/${STAFF_ID}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ password: 'budi' });
    assert.equal(sameAsUsername.statusCode, 400);

    const deactivated = await request(app)
      .patch(`/api/v1/users/${STAFF_ID}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ is_active: false });
    assert.equal(deactivated.statusCode, 200);
    assert.equal(deactivated.body.data.is_active, false);
    assert.ok(userRepo.revokedUserIds.includes(STAFF_ID));

    const lastOwner = await request(app)
      .patch(`/api/v1/users/${OWNER_ID}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ is_active: false });
    assert.equal(lastOwner.statusCode, 409);
    assert.equal(lastOwner.body.code, 'LAST_ACTIVE_OWNER');
  });
});