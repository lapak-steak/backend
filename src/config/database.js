const { Pool } = require('pg');
const env = require('./env');
const logger = require('./logger');
const { buildPgSslConfig } = require('./dbSsl');

let pool = null;

function getPool() {
  if (!env.databaseUrl) {
    return null;
  }

  if (!pool) {
    pool = new Pool({
      connectionString: env.databaseUrl,
      max: 10,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000,
      query_timeout: 20000,
      ssl: buildPgSslConfig(env.databaseUrl),
    });

    pool.on('error', (err) => {
      logger.error({ err }, 'Unexpected PostgreSQL pool error');
    });
  }

  return pool;
}

async function checkDatabaseHealth() {
  const activePool = getPool();
  if (!activePool) {
    return { status: 'down', reason: 'DATABASE_URL not configured' };
  }

  try {
    await activePool.query('SELECT 1');
    return { status: 'up' };
  } catch (err) {
    logger.warn({ err }, 'Database readiness check failed');
    return { status: 'down', reason: 'Database connection failed' };
  }
}

async function cleanupExpiredRecords(targetPool = getPool()) {
  if (!targetPool) {
    return {
      skipped: true,
      deletedIdempotencyKeys: 0,
      deletedAuthTokens: 0,
      deletedAiHistory: 0,
    };
  }

  const idempotencyRes = await targetPool.query(
    'DELETE FROM idempotency_keys WHERE expires_at <= NOW()',
  );
  const authRes = await targetPool.query(
    "DELETE FROM authentications WHERE expires_at <= NOW() OR revoked_at <= NOW() - INTERVAL '7 days'",
  );
  const aiHistoryRes = await targetPool.query(
    "DELETE FROM ai_recommendations_history WHERE status IN ('succeeded', 'failed') AND created_at < NOW() - INTERVAL '90 days'",
  );

  return {
    skipped: false,
    deletedIdempotencyKeys: idempotencyRes.rowCount || 0,
    deletedAuthTokens: authRes.rowCount || 0,
    deletedAiHistory: aiHistoryRes.rowCount || 0,
  };
}

async function closeDatabase() {
  if (pool) {
    await pool.end();
    pool = null;
  }
}

module.exports = {
  getPool,
  checkDatabaseHealth,
  cleanupExpiredRecords,
  closeDatabase,
};
