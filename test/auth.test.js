process.env.LOG_LEVEL = 'silent';
process.env.JWT_ACCESS_SECRET = 'test-access-secret-minimum-32-characters-long-123456';
process.env.JWT_REFRESH_SECRET = 'test-refresh-secret-minimum-32-characters-long-123456';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const request = require('supertest');
const { createApp } = require('../src/app');
const { createLoginRateLimiter } = require('../src/middlewares/rateLimiter');

const TEST_PASSWORD = 'UnitTestPass#2026!';
const TEST_PASSWORD_HASH = bcrypt.hashSync(TEST_PASSWORD, 4);

function createFakeAuthRepository() {
  const users = [
    {
      id: '11111111-1111-4111-8111-111111111111',
      username: 'yulia',
      email: 'yulia@lapaksteak.example.com',
      full_name: 'Yulia Agustin',
      role: 'owner',
      is_active: true,
      password_hash: TEST_PASSWORD_HASH,
      created_at: '2026-11-29T08:00:00.000Z',
    },
    {
      id: '22222222-2222-4222-8222-222222222222',
      username: 'mantan_staf',
      email: null,
      full_name: 'Mantan Staf',
      role: 'staff',
      is_active: false,
      password_hash: TEST_PASSWORD_HASH,
      created_at: '2026-11-29T08:00:00.000Z',
    },
  ];

  const tokens = [];

  return {
    tokens,
    async findUserByUsername(username) {
      return users.find((u) => u.username.toLowerCase() === username.toLowerCase()) || null;
    },
    async createRefreshToken({ userId, tokenHash, familyId, expiresAt }) {
      const record = {
        id: `tok-${tokens.length + 1}`,
        userId,
        tokenHash,
        familyId,
        expiresAt,
        revokedAt: null,
      };
      tokens.push(record);
      return record;
    },
    async rotateRefreshToken({ currentTokenHash, newTokenHash, newExpiresAt }) {
      const record = tokens.find((t) => t.tokenHash === currentTokenHash);
      if (!record) {
        return { status: 'not_found' };
      }

      const user = users.find((u) => u.id === record.userId);
      if (record.revokedAt !== null) {
        for (const item of tokens) {
          if (item.familyId === record.familyId && item.revokedAt === null) {
            item.revokedAt = new Date();
          }
        }
        return { status: 'reused', userId: record.userId, familyId: record.familyId };
      }

      if (new Date(record.expiresAt).getTime() <= Date.now()) {
        record.revokedAt = new Date();
        return { status: 'expired' };
      }

      if (!user || !user.is_active) {
        for (const item of tokens) {
          if (item.userId === record.userId && item.revokedAt === null) {
            item.revokedAt = new Date();
          }
        }
        return { status: 'inactive' };
      }

      record.revokedAt = new Date();
      tokens.push({
        id: `tok-${tokens.length + 1}`,
        userId: record.userId,
        tokenHash: newTokenHash,
        familyId: record.familyId,
        expiresAt: newExpiresAt,
        revokedAt: null,
      });

      return {
        status: 'rotated',
        user: { id: user.id, username: user.username, role: user.role },
      };
    },
    async revokeByTokenHash(tokenHash) {
      const record = tokens.find((t) => t.tokenHash === tokenHash && t.revokedAt === null);
      if (!record) {
        return false;
      }
      record.revokedAt = new Date();
      return true;
    },
  };
}

describe('Authentications Endpoints (Phase F)', () => {
  it('LOGIN-01: POST /api/v1/authentications logs in active owner (case-insensitive) and hashes refresh token', async () => {
    const authRepo = createFakeAuthRepository();
    const app = createApp({ authenticationRepository: authRepo });

    const res = await request(app)
      .post('/api/v1/authentications')
      .send({ username: 'YULIA', password: TEST_PASSWORD });

    assert.equal(res.statusCode, 201);
    assert.equal(res.body.status, 'success');
    assert.equal(res.body.data.expires_in_seconds, 1800);
    assert.ok(res.body.data.access_token);
    assert.ok(res.body.data.refresh_token.startsWith('rft_'));
    assert.equal(res.body.data.user.username, 'yulia');
    assert.equal(res.body.data.user.role, 'owner');
    assert.equal(res.body.data.user.password_hash, undefined);

    assert.equal(authRepo.tokens.length, 1);
    assert.equal(authRepo.tokens[0].tokenHash.length, 64);
    assert.notEqual(authRepo.tokens[0].tokenHash, res.body.data.refresh_token);
  });

  it('POST /api/v1/authentications rejects wrong password, unknown user, and inactive account', async () => {
    const app = createApp({ authenticationRepository: createFakeAuthRepository() });

    const wrongPass = await request(app)
      .post('/api/v1/authentications')
      .send({ username: 'yulia', password: 'WrongPassword123!' });
    assert.equal(wrongPass.statusCode, 401);
    assert.equal(wrongPass.body.code, 'INVALID_CREDENTIALS');

    const unknownUser = await request(app)
      .post('/api/v1/authentications')
      .send({ username: 'tidak_ada', password: TEST_PASSWORD });
    assert.equal(unknownUser.statusCode, 401);
    assert.equal(unknownUser.body.code, 'INVALID_CREDENTIALS');

    const inactive = await request(app)
      .post('/api/v1/authentications')
      .send({ username: 'mantan_staf', password: TEST_PASSWORD });
    assert.equal(inactive.statusCode, 401);
    assert.equal(inactive.body.code, 'ACCOUNT_INACTIVE');
  });

  it('POST /api/v1/authentications rejects invalid payload with 400 VALIDATION_ERROR', async () => {
    const app = createApp({ authenticationRepository: createFakeAuthRepository() });

    const res = await request(app)
      .post('/api/v1/authentications')
      .send({ username: 'yu', password: '123' });

    assert.equal(res.statusCode, 400);
    assert.equal(res.body.status, 'fail');
    assert.equal(res.body.code, 'VALIDATION_ERROR');
    assert.ok(Array.isArray(res.body.errors));
    assert.ok(res.body.errors.length >= 2);
  });

  it('PUT /api/v1/authentications rotates refresh token and revokes entire family on token reuse', async () => {
    const authRepo = createFakeAuthRepository();
    const app = createApp({ authenticationRepository: authRepo });

    const loginRes = await request(app)
      .post('/api/v1/authentications')
      .send({ username: 'yulia', password: TEST_PASSWORD });
    const firstRefreshToken = loginRes.body.data.refresh_token;

    const rotateRes = await request(app)
      .put('/api/v1/authentications')
      .send({ refresh_token: firstRefreshToken });
    assert.equal(rotateRes.statusCode, 200);
    assert.ok(rotateRes.body.data.access_token);
    const secondRefreshToken = rotateRes.body.data.refresh_token;
    assert.notEqual(secondRefreshToken, firstRefreshToken);

    const reuseRes = await request(app)
      .put('/api/v1/authentications')
      .send({ refresh_token: firstRefreshToken });
    assert.equal(reuseRes.statusCode, 401);
    assert.equal(reuseRes.body.code, 'REFRESH_TOKEN_REUSED');

    const siblingRes = await request(app)
      .put('/api/v1/authentications')
      .send({ refresh_token: secondRefreshToken });
    assert.equal(siblingRes.statusCode, 401);
    assert.equal(siblingRes.body.code, 'REFRESH_TOKEN_REUSED');
  });

  it('DELETE /api/v1/authentications revokes active refresh token on logout', async () => {
    const app = createApp({ authenticationRepository: createFakeAuthRepository() });

    const loginRes = await request(app)
      .post('/api/v1/authentications')
      .send({ username: 'yulia', password: TEST_PASSWORD });
    const refreshToken = loginRes.body.data.refresh_token;

    const logoutRes = await request(app)
      .delete('/api/v1/authentications')
      .send({ refresh_token: refreshToken });
    assert.equal(logoutRes.statusCode, 200);
    assert.equal(logoutRes.body.status, 'success');

    const afterLogout = await request(app)
      .put('/api/v1/authentications')
      .send({ refresh_token: refreshToken });
    assert.equal(afterLogout.statusCode, 401);
  });

  it('POST /api/v1/authentications enforces rate limit (429 TOO_MANY_REQUESTS + Retry-After)', async () => {
    const app = createApp({
      authenticationRepository: createFakeAuthRepository(),
      loginRateLimiter: createLoginRateLimiter({ windowMs: 60_000, limit: 3 }),
    });

    for (let i = 0; i < 3; i += 1) {
      const failRes = await request(app)
        .post('/api/v1/authentications')
        .send({ username: 'yulia', password: 'WrongPassword123!' });
      assert.equal(failRes.statusCode, 401);
    }

    const limitedRes = await request(app)
      .post('/api/v1/authentications')
      .send({ username: 'yulia', password: 'WrongPassword123!' });
    assert.equal(limitedRes.statusCode, 429);
    assert.equal(limitedRes.body.code, 'TOO_MANY_REQUESTS');
    assert.ok(limitedRes.headers['retry-after']);
  });
});