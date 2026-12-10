const MIN_SECRET_LENGTH = 32;

function assertProductionConfig(config) {
  if (!config || !config.isProduction) {
    return true;
  }

  const problems = [];

  if (!config.databaseUrl) {
    problems.push('DATABASE_URL wajib diisi di lingkungan produksi');
  }

  if (!config.jwtAccessSecret || config.jwtAccessSecret.length < MIN_SECRET_LENGTH) {
    problems.push(`JWT_ACCESS_SECRET wajib diisi minimal ${MIN_SECRET_LENGTH} karakter`);
  }

  if (!config.jwtRefreshSecret || config.jwtRefreshSecret.length < MIN_SECRET_LENGTH) {
    problems.push(`JWT_REFRESH_SECRET wajib diisi minimal ${MIN_SECRET_LENGTH} karakter`);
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
  }

  if (problems.length > 0) {
    throw new Error(`Konfigurasi produksi tidak valid: ${problems.join('; ')}`);
  }

  return true;
}

module.exports = {
  MIN_SECRET_LENGTH,
  assertProductionConfig,
};