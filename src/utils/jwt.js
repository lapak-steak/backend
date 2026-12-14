const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const env = require('../config/env');
const { AuthError } = require('../exceptions');

const JWT_ALGORITHM = 'HS256';
const JWT_ISSUER = 'lapak-steak-api';
const JWT_AUDIENCE = 'lapak-steak-web';
const JWT_CLOCK_TOLERANCE_SECONDS = 30;
const MIN_SECRET_LENGTH = 32;
const REFRESH_TOKEN_PREFIX = 'rft_';

function resolveAccessSecret(secretOverride) {
  const secret = secretOverride ?? env.jwtAccessSecret;
  if (!secret || secret.length < MIN_SECRET_LENGTH) {
    throw new Error('JWT_ACCESS_SECRET must be configured with at least 32 characters');
  }
  return secret;
}

function signAccessToken(user, { secret, expiresInSeconds = env.jwtAccessTtlSeconds } = {}) {
  const accessSecret = resolveAccessSecret(secret);
  const payload = {
    sub: user.id,
    username: user.username,
    role: user.role,
  };

  const token = jwt.sign(payload, accessSecret, {
    algorithm: JWT_ALGORITHM,
    expiresIn: expiresInSeconds,
    issuer: JWT_ISSUER,
    audience: JWT_AUDIENCE,
    jwtid: crypto.randomUUID(),
  });

  return {
    token,
    expiresInSeconds,
  };
}

function verifyAccessToken(token, { secret } = {}) {
  const accessSecret = resolveAccessSecret(secret);

  try {
    const decoded = jwt.verify(token, accessSecret, {
      algorithms: [JWT_ALGORITHM],
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
      clockTolerance: JWT_CLOCK_TOLERANCE_SECONDS,
    });

    if (
      !decoded ||
      typeof decoded !== 'object' ||
      typeof decoded.sub !== 'string' ||
      typeof decoded.role !== 'string'
    ) {
      throw new AuthError('Token akses tidak valid', { code: 'INVALID_TOKEN' });
    }

    return decoded;
  } catch (err) {
    if (err instanceof AuthError) {
      throw err;
    }
    if (err && err.name === 'TokenExpiredError') {
      throw new AuthError('Sesi telah berakhir, silakan perbarui token atau login kembali', {
        code: 'TOKEN_EXPIRED',
      });
    }
    throw new AuthError('Token akses tidak valid', { code: 'INVALID_TOKEN' });
  }
}

function generateRefreshToken() {
  return `${REFRESH_TOKEN_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
}

function hashRefreshToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken)).digest('hex');
}

function getRefreshTokenExpiresAt(ttlDays = env.jwtRefreshTtlDays) {
  return new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000);
}

module.exports = {
  JWT_ALGORITHM,
  JWT_ISSUER,
  JWT_AUDIENCE,
  signAccessToken,
  verifyAccessToken,
  generateRefreshToken,
  hashRefreshToken,
  getRefreshTokenExpiresAt,
};