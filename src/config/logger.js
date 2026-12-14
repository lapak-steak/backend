const pino = require('pino');
const env = require('./env');

const logger = pino({
  level: env.logLevel,
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'req.headers["x-internal-api-key"]',
      'req.body.password',
      'req.body.token',
      'req.body.refresh_token',
      'res.headers["set-cookie"]',
      '*.password',
      '*.password_hash',
      '*.token',
      '*.access_token',
      '*.refresh_token',
      '*.secret',
      '*.apiKey',
    ],
    censor: '[REDACTED]',
  },
  base: {
    service: 'lapak-steak-backend',
    env: env.nodeEnv,
  },
});

module.exports = logger;
