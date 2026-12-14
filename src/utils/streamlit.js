const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const env = require('../config/env');

const DS_TOKEN_ALGORITHM = 'HS256';
const DS_TOKEN_ISSUER = 'lapak-steak-api';
const DS_TOKEN_AUDIENCE = 'lapak-steak-ds';
const MAX_DS_TOKEN_TTL_SECONDS = 300;
const MIN_SECRET_LENGTH = 32;

async function checkStreamlitHealth({
  baseUrl = env.streamlitDashboardUrl,
  timeoutMs = 2000,
  fetchImpl = globalThis.fetch,
} = {}) {
  const cleanBase = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!cleanBase) {
    return { status: 'skipped' };
  }

  try {
    const response = await fetchImpl(`${cleanBase}/_stcore/health`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.ok ? { status: 'up' } : { status: 'down' };
  } catch {
    return { status: 'down' };
  }
}

function signDsEmbedToken({
  user,
  secret = env.dsTokenSecret,
  ttlSeconds = env.dsTokenTtlSeconds,
} = {}) {
  if (!secret || secret.length < MIN_SECRET_LENGTH) {
    throw new Error('DS_TOKEN_SECRET wajib dikonfigurasi terpisah minimal 32 karakter');
  }

  const effectiveTtl = Math.max(
    30,
    Math.min(MAX_DS_TOKEN_TTL_SECONDS, Number(ttlSeconds) || MAX_DS_TOKEN_TTL_SECONDS),
  );

  const token = jwt.sign(
    {
      sub: user.id,
      username: user.username,
      role: user.role,
      scope: 'ds:embed',
    },
    secret,
    {
      algorithm: DS_TOKEN_ALGORITHM,
      issuer: DS_TOKEN_ISSUER,
      audience: DS_TOKEN_AUDIENCE,
      jwtid: crypto.randomUUID(),
      expiresIn: effectiveTtl,
    },
  );

  return {
    token,
    expiresInSeconds: effectiveTtl,
  };
}

function buildDsEmbedUrl({ baseUrl = env.streamlitDashboardUrl, token, halaman } = {}) {
  const cleanBase = String(baseUrl || '').trim();
  if (!cleanBase || !token) {
    return null;
  }

  const url = new URL(cleanBase);
  url.searchParams.set('embed', 'true');
  url.searchParams.set('token', token);
  if (halaman) {
    url.searchParams.set('halaman', halaman);
  }
  return url.toString();
}

module.exports = {
  DS_TOKEN_ALGORITHM,
  DS_TOKEN_ISSUER,
  DS_TOKEN_AUDIENCE,
  MAX_DS_TOKEN_TTL_SECONDS,
  checkStreamlitHealth,
  signDsEmbedToken,
  buildDsEmbedUrl,
};