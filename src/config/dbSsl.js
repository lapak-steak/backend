const env = require('./env');

function isLocalConnection(connectionString) {
  try {
    const parsed = new URL(connectionString);
    const host = (parsed.hostname || '').toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return connectionString.includes('localhost') || connectionString.includes('127.0.0.1');
  }
}

function shouldUseSsl(connectionString) {
  if (!connectionString) return false;
  if (connectionString.includes('sslmode=disable')) return false;
  return !isLocalConnection(connectionString);
}

function normalizeCaCert(rawCert) {
  const trimmed = String(rawCert || '').trim();
  if (!trimmed) return '';
  return trimmed.replace(/\\n/g, '\n');
}

function buildPgSslConfig(
  connectionString,
  {
    rejectUnauthorized = env.dbSslRejectUnauthorized,
    caCert = env.dbSslCaCert,
  } = {},
) {
  if (!shouldUseSsl(connectionString)) {
    return false;
  }

  const sslConfig = {
    rejectUnauthorized: Boolean(rejectUnauthorized),
  };

  const normalizedCa = normalizeCaCert(caCert);
  if (normalizedCa) {
    sslConfig.ca = normalizedCa;
  }

  return sslConfig;
}

module.exports = {
  shouldUseSsl,
  normalizeCaCert,
  buildPgSslConfig,
};
