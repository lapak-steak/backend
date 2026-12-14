const express = require('express');
const env = require('../config/env');
const { checkDatabaseHealth } = require('../config/database');
const { checkStreamlitHealth } = require('../utils/streamlit');
const { sendSuccess, sendFail } = require('../utils/response');

async function checkAiHealth() {
  if (!env.aiServiceUrl) {
    return { status: 'skipped' };
  }

  const targetUrl = `${env.aiServiceUrl.replace(/\/+$/, '')}/internal/v1/health`;
  try {
    const response = await fetch(targetUrl, {
      method: 'GET',
      headers: {
        'X-Internal-Api-Key': env.internalApiKey || '',
      },
      signal: AbortSignal.timeout(2000),
    });
    return response.ok ? { status: 'up' } : { status: 'down' };
  } catch {
    return { status: 'down' };
  }
}

function createHealthRouter({
  checkDb = checkDatabaseHealth,
  checkAi = checkAiHealth,
  checkStreamlit = checkStreamlitHealth,
  isShuttingDown = () => false,
} = {}) {
  const router = express.Router();

  router.get('/health', (_req, res) => {
    return sendSuccess(res, {
      statusCode: 200,
      message: 'Service is alive',
      data: {
        status: 'ok',
        uptime_seconds: Math.floor(process.uptime()),
        timestamp: new Date().toISOString(),
      },
    });
  });

  router.get('/ready', async (_req, res) => {
    if (typeof isShuttingDown === 'function' && isShuttingDown()) {
      return sendFail(res, {
        statusCode: 503,
        code: 'SERVICE_UNAVAILABLE',
        message: 'Service is shutting down',
        errors: [{ component: 'server', status: 'shutting_down' }],
      });
    }

    const [database, ai, streamlit] = await Promise.all([
      checkDb(),
      checkAi(),
      checkStreamlit(),
    ]);

    if (database.status !== 'up') {
      return sendFail(res, {
        statusCode: 503,
        code: 'SERVICE_UNAVAILABLE',
        message: 'Service is not ready',
        errors: [{ component: 'database', status: database.status }],
      });
    }

    const overallStatus =
      ai.status === 'down' || streamlit.status === 'down' ? 'degraded' : 'ok';

    return sendSuccess(res, {
      statusCode: 200,
      message: overallStatus === 'ok' ? 'Service is ready' : 'Service is degraded',
      data: {
        status: overallStatus,
        checks: {
          database: database.status,
          ai: ai.status,
          streamlit: streamlit.status,
        },
        timestamp: new Date().toISOString(),
      },
    });
  });

  return router;
}

module.exports = {
  createHealthRouter,
  checkAiHealth,
};