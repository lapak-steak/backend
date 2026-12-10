const env = require('./config/env');
const logger = require('./config/logger');
const { assertProductionConfig } = require('./config/productionGuard');
const { cleanupExpiredRecords, closeDatabase } = require('./config/database');
const { createApp } = require('./app');

const CLEANUP_INITIAL_DELAY_MS = 60 * 1000;
const CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;

assertProductionConfig(env);

const app = createApp();
const server = app.listen(env.port, () => {
  logger.info({ port: env.port, env: env.nodeEnv }, 'HTTP server listening');
});

// Hindari 502 acak di balik reverse proxy cloud (Render/ALB idle timeout 60s)
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

async function runMaintenanceCleanup() {
  try {
    const result = await cleanupExpiredRecords();
    if (!result.skipped && (result.deletedIdempotencyKeys > 0 || result.deletedAuthTokens > 0)) {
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

let isShuttingDown = false;

async function shutdown(signal, exitCode = 0) {
  if (isShuttingDown) return;
  isShuttingDown = true;

  clearTimeout(initialCleanupTimer);
  clearInterval(periodicCleanupTimer);

  logger.info({ signal, exitCode }, 'Graceful shutdown initiated');

  const forceTimer = setTimeout(() => {
    logger.error('Graceful shutdown timed out; forcing exit');
    process.exit(1);
  }, 10000);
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