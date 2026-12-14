const MIN_SECRET_LENGTH = 32;
const PLACEHOLDER_PATTERN = /(change_me|replace_me|your_secret|default_secret|example_secret|placeholder)/i;

function isWeakPlaceholder(secret) {
  const normalized = String(secret || '').trim();
  if (!normalized) return true;
  if (PLACEHOLDER_PATTERN.test(normalized)) return true;
  return new Set(normalized).size < 6;
}

function isInvalidProductionOrigin(origin) {
  const trimmed = String(origin || '').trim();
  if (!trimmed || trimmed === '*') return true;

  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    const isLocalHost =
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host === '[::1]';
    return parsed.protocol !== 'https:' || isLocalHost;
  } catch {
    return true;
  }
}

function assertProductionConfig(config) {
  if (!config || !config.isProduction) {
    return true;
  }

  const problems = [];

  if (!config.databaseUrl) {
    problems.push('DATABASE_URL wajib diisi di lingkungan produksi');
  }

  if (config.dbSslRejectUnauthorized === false) {
    problems.push('DB_SSL_REJECT_UNAUTHORIZED tidak boleh false di lingkungan produksi');
  }

  if (!config.jwtAccessSecret || config.jwtAccessSecret.length < MIN_SECRET_LENGTH) {
    problems.push(`JWT_ACCESS_SECRET wajib diisi minimal ${MIN_SECRET_LENGTH} karakter`);
  } else if (isWeakPlaceholder(config.jwtAccessSecret)) {
    problems.push('JWT_ACCESS_SECRET tidak boleh menggunakan nilai placeholder/lemah');
  }

  if (!config.jwtRefreshSecret || config.jwtRefreshSecret.length < MIN_SECRET_LENGTH) {
    problems.push(`JWT_REFRESH_SECRET wajib diisi minimal ${MIN_SECRET_LENGTH} karakter`);
  } else if (isWeakPlaceholder(config.jwtRefreshSecret)) {
    problems.push('JWT_REFRESH_SECRET tidak boleh menggunakan nilai placeholder/lemah');
  }

  if (
    config.jwtAccessSecret &&
    config.jwtRefreshSecret &&
    config.jwtAccessSecret === config.jwtRefreshSecret
  ) {
    problems.push('JWT_ACCESS_SECRET dan JWT_REFRESH_SECRET tidak boleh sama');
  }

  if (!Array.isArray(config.corsOrigins) || config.corsOrigins.length === 0) {
    problems.push('CORS_ORIGINS wajib diisi minimal satu origin produksi');
  } else if (config.corsOrigins.includes('*')) {
    problems.push('CORS_ORIGINS tidak boleh berisi wildcard (*)');
  } else if (config.corsOrigins.some(isInvalidProductionOrigin)) {
    problems.push('CORS_ORIGINS produksi wajib berupa origin HTTPS non-localhost');
  }

  if (config.aiServiceUrl) {
    if (!config.internalApiKey || config.internalApiKey.length < MIN_SECRET_LENGTH) {
      problems.push(`INTERNAL_API_KEY wajib diisi minimal ${MIN_SECRET_LENGTH} karakter jika AI_SERVICE_URL aktif`);
    } else if (isWeakPlaceholder(config.internalApiKey)) {
      problems.push('INTERNAL_API_KEY tidak boleh menggunakan nilai placeholder/lemah');
    }
  }

  if (config.streamlitDashboardUrl) {
    if (!config.dsTokenSecret || config.dsTokenSecret.length < MIN_SECRET_LENGTH) {
      problems.push(`DS_TOKEN_SECRET wajib diisi terpisah minimal ${MIN_SECRET_LENGTH} karakter jika STREAMLIT_DASHBOARD_URL aktif`);
    } else if (isWeakPlaceholder(config.dsTokenSecret)) {
      problems.push('DS_TOKEN_SECRET tidak boleh menggunakan nilai placeholder/lemah');
    } else if (config.dsTokenSecret === config.jwtAccessSecret) {
      problems.push('DS_TOKEN_SECRET tidak boleh sama dengan JWT_ACCESS_SECRET');
    }
  }

  if (problems.length > 0) {
    throw new Error(`Konfigurasi produksi tidak valid: ${problems.join('; ')}`);
  }

  return true;
}

module.exports = {
  MIN_SECRET_LENGTH,
  isWeakPlaceholder,
  isInvalidProductionOrigin,
  assertProductionConfig,
};