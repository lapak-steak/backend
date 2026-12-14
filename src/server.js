const env = require('./config/env');
const logger = require('./config/logger');
const { assertProductionConfig } = require('./config/productionGuard');
const { cleanupExpiredRecords, closeDatabase } = require('./config/database');
const { createApp } = require('./app');

const CLEANUP_INITIAL_DELAY_MS = 60 * 1000;
const CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;

assertProductionConfig(env);

if (env.isProduction && !env.trustProxy) {
  logger.warn(
    'TRUST_PROXY bernilai false di produksi; aktifkan (TRUST_PROXY=true) bila aplikasi berjalan di balik reverse proxy/load balancer agar rate-limiter membaca IP klien asli',
  );
}

let isShuttingDown = false;

const app = createApp({
  isShuttingDown: () => isShuttingDown,
});

const server = app.listen(env.port, env.bindHost, () => {
  logger.info(
    {
      host: env.bindHost,
      port: env.port,
      env: env.nodeEnv,
      docsEnabled: env.enableApiDocs,
      keepAliveTimeoutMs: env.serverKeepAliveTimeoutMs,
      shutdownTimeoutMs: env.shutdownTimeoutMs,
    },
    'HTTP server listening',
  );
});

// Nilai keep-alive dapat disesuaikan melalui env sesuai idle timeout proxy/load balancer hosting
server.keepAliveTimeout = env.serverKeepAliveTimeoutMs;
server.headersTimeout = env.serverHeadersTimeoutMs;

async function runMaintenanceCleanup() {
  try {
    const result = await cleanupExpiredRecords();
    if (
      !result.skipped &&
      (result.deletedIdempotencyKeys > 0 ||
        result.deletedAuthTokens > 0 ||
        result.deletedAiHistory > 0)
    ) {
      logger.info(result, 'Expired temporary database records cleaned up');
    }
  } catch (err) {
    logger.warn({ err }, 'Periodic cleanup of expired records failed');
  }
}

const initialCleanupTimer = setTimeout(runMaintenanceCleanup, CLEANUP_INITIAL_DELAY_MS);
initialCleanupTimer.unref();

const periodicCleanupTimer = setInterval(runMaintenanceCleanup, CLEANUP_INTERVAL_MS);
periodicCleanupTimer.unref();

async function shutdown(signal, exitCode = 0) {
  if (isShuttingDown) return;
  isShuttingDown = true;

  clearTimeout(initialCleanupTimer);
  clearInterval(periodicCleanupTimer);

  logger.info({ signal, exitCode, shutdownTimeoutMs: env.shutdownTimeoutMs }, 'Graceful shutdown initiated');

  const forceTimer = setTimeout(() => {
    logger.error('Graceful shutdown timed out; forcing exit');
    process.exit(1);
  }, env.shutdownTimeoutMs);
  forceTimer.unref();

  server.close(async (err) => {
    if (err) {
      logger.error({ err }, 'Error while closing HTTP server');
      process.exit(1);
    }

    try {
      await closeDatabase();
      logger.info('Graceful shutdown completed');
      process.exit(exitCode);
    } catch (dbErr) {
      logger.error({ err: dbErr }, 'Error while closing database pool');
      process.exit(1);
    }
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM', 0));
process.on('SIGINT', () => shutdown('SIGINT', 0));
process.on('unhandledRejection', (reason) => {
  logger.fatal({ err: reason }, 'Unhandled promise rejection');
  shutdown('unhandledRejection', 1);
});
process.on('uncaughtException', (err) => {
  logger.fatal({ err }, 'Uncaught exception');
  shutdown('uncaughtException', 1);
});