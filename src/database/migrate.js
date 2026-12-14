const path = require('node:path');
const { Client } = require('pg');
const { runner } = require('node-pg-migrate');
const env = require('../config/env');
const logger = require('../config/logger');
const { buildPgSslConfig } = require('../config/dbSsl');

function assertDirectMigrationUrl(connectionString) {
  if (!connectionString) {
    throw new Error('DIRECT_URL atau DATABASE_URL belum dikonfigurasi pada file .env');
  }

  let parsed;
  try {
    parsed = new URL(connectionString);
  } catch {
    return true;
  }

  const isPoolerPort = parsed.port === '6543';
  const hasPgBouncerParam = parsed.searchParams.get('pgbouncer') === 'true';

  if (isPoolerPort || hasPgBouncerParam) {
    throw new Error(
      'Migrasi DDL tidak boleh dijalankan lewat Transaction Pooler (:6543 / pgbouncer=true). Gunakan DIRECT_URL koneksi langsung port :5432.',
    );
  }

  return true;
}

async function runMigrations() {
  const direction = process.argv[2] === 'down' ? 'down' : 'up';
  const connectionString = env.directUrl || env.databaseUrl;

  assertDirectMigrationUrl(connectionString);

  const client = new Client({
    connectionString,
    ssl: buildPgSslConfig(connectionString),
  });

  await client.connect();

  try {
    const executed = await runner({
      dbClient: client,
      dir: path.resolve(__dirname, 'migrations'),
      direction,
      count: direction === 'down' ? 1 : undefined,
      migrationsTable: 'pgmigrations',
      schema: 'public',
      checkOrder: true,
      singleTransaction: true,
      logger: {
        debug: (msg) => logger.debug({ component: 'migrate' }, msg),
        info: (msg) => logger.info({ component: 'migrate' }, msg),
        warn: (msg) => logger.warn({ component: 'migrate' }, msg),
        error: (msg) => logger.error({ component: 'migrate' }, msg),
      },
    });

    logger.info(
      { direction, count: executed.length, migrations: executed.map((m) => m.name) },
      'Database migration completed',
    );
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  runMigrations().catch((err) => {
    logger.error({ err }, 'Database migration failed');
    process.exit(1);
  });
}

module.exports = {
  assertDirectMigrationUrl,
  runMigrations,
};
