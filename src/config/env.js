const path = require('node:path');
const dotenv = require('dotenv');
const Joi = require('joi');

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const schema = Joi.object({
  NODE_ENV: Joi.string().valid('development', 'test', 'production').default('development'),
  PORT: Joi.number().port().default(3000),
  BIND_HOST: Joi.string().trim().min(1).default('0.0.0.0'),
  LOG_LEVEL: Joi.string()
    .valid('fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent')
    .default('info'),
  TRUST_PROXY: Joi.boolean().truthy('1').falsy('0').default(false),
  ENABLE_API_DOCS: Joi.boolean().truthy('1').falsy('0').optional(),
  SERVER_KEEP_ALIVE_TIMEOUT_MS: Joi.number().integer().min(5000).max(300000).default(65000),
  SERVER_HEADERS_TIMEOUT_MS: Joi.number().integer().min(6000).max(305000).optional(),
  SHUTDOWN_TIMEOUT_MS: Joi.number().integer().min(5000).max(120000).default(35000),
  BUSINESS_TIMEZONE: Joi.string().default('Asia/Makassar'),
  LOG_TIMEZONE: Joi.string().default('Asia/Jakarta'),
  CORS_ORIGINS: Joi.string().default('http://localhost:5173'),
  DATABASE_URL: Joi.string().uri({ scheme: ['postgresql', 'postgres'] }).allow('').optional(),
  DIRECT_URL: Joi.string().uri({ scheme: ['postgresql', 'postgres'] }).allow('').optional(),
  DB_SSL_REJECT_UNAUTHORIZED: Joi.boolean().truthy('1').falsy('0').default(true),
  DB_SSL_CA_CERT: Joi.string().allow('').optional(),
  JWT_ACCESS_SECRET: Joi.string().allow('').optional(),
  JWT_REFRESH_SECRET: Joi.string().allow('').optional(),
  JWT_ACCESS_TTL_SECONDS: Joi.number().integer().min(60).max(86400).default(1800),
  JWT_REFRESH_TTL_DAYS: Joi.number().integer().min(1).max(30).default(7),
  INTERNAL_API_KEY: Joi.string().allow('').optional(),
  AI_SERVICE_URL: Joi.string().uri().allow('').optional(),
  AI_TIMEOUT_MS: Joi.number().integer().min(1000).default(25000),
  AI_CIRCUIT_FAILURE_THRESHOLD: Joi.number().integer().min(1).max(20).default(3),
  AI_CIRCUIT_OPEN_SECONDS: Joi.number().integer().min(5).max(600).default(60),
  AI_RATE_LIMIT_WINDOW_MS: Joi.number().integer().min(1000).default(5 * 60 * 1000),
  AI_RATE_LIMIT_MAX: Joi.number().integer().min(1).max(500).default(30),
  AI_PREDICT_COOLDOWN_MINUTES: Joi.number().integer().min(0).max(1440).default(0),
  AI_PREDICT_SCHEDULE_DAYS: Joi.number().integer().min(1).max(30).default(1),
  STREAMLIT_DASHBOARD_URL: Joi.string().uri().allow('').optional(),
  DS_TOKEN_SECRET: Joi.string().allow('').optional(),
  DS_TOKEN_TTL_SECONDS: Joi.number().integer().min(30).max(300).default(300),
  SUPABASE_URL: Joi.string().uri().allow('').optional(),
  SUPABASE_SERVICE_ROLE_KEY: Joi.string().allow('').optional(),
  SUPABASE_STORAGE_BUCKET: Joi.string().default('receipts'),
  SUPABASE_MENU_IMAGES_BUCKET: Joi.string().trim().min(1).default('menu-images'),
}).unknown(true);

const { value, error } = schema.validate(process.env, {
  abortEarly: false,
  convert: true,
});

if (error) {
  throw new Error(`Invalid environment configuration: ${error.message}`);
}

const serverHeadersTimeoutMs =
  value.SERVER_HEADERS_TIMEOUT_MS || value.SERVER_KEEP_ALIVE_TIMEOUT_MS + 1000;

const env = Object.freeze({
  nodeEnv: value.NODE_ENV,
  port: value.PORT,
  bindHost: value.BIND_HOST,
  logLevel: value.LOG_LEVEL,
  trustProxy: value.TRUST_PROXY,
  enableApiDocs:
    typeof value.ENABLE_API_DOCS === 'boolean'
      ? value.ENABLE_API_DOCS
      : value.NODE_ENV !== 'production',
  serverKeepAliveTimeoutMs: value.SERVER_KEEP_ALIVE_TIMEOUT_MS,
  serverHeadersTimeoutMs,
  shutdownTimeoutMs: value.SHUTDOWN_TIMEOUT_MS,
  businessTimezone: value.BUSINESS_TIMEZONE,
  logTimezone: value.LOG_TIMEZONE,
  corsOrigins: value.CORS_ORIGINS.split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
  databaseUrl: value.DATABASE_URL || '',
  directUrl: value.DIRECT_URL || '',
  dbSslRejectUnauthorized: value.DB_SSL_REJECT_UNAUTHORIZED,
  dbSslCaCert: value.DB_SSL_CA_CERT || '',
  jwtAccessSecret: value.JWT_ACCESS_SECRET || '',
  jwtRefreshSecret: value.JWT_REFRESH_SECRET || '',
  jwtAccessTtlSeconds: value.JWT_ACCESS_TTL_SECONDS,
  jwtRefreshTtlDays: value.JWT_REFRESH_TTL_DAYS,
  internalApiKey: value.INTERNAL_API_KEY || '',
  aiServiceUrl: value.AI_SERVICE_URL || '',
  aiTimeoutMs: value.AI_TIMEOUT_MS,
  aiCircuitFailureThreshold: value.AI_CIRCUIT_FAILURE_THRESHOLD,
  aiCircuitOpenSeconds: value.AI_CIRCUIT_OPEN_SECONDS,
  aiRateLimitWindowMs: value.AI_RATE_LIMIT_WINDOW_MS,
  aiRateLimitMax: value.AI_RATE_LIMIT_MAX,
  aiPredictCooldownMinutes: value.AI_PREDICT_COOLDOWN_MINUTES,
  aiPredictScheduleDays: value.AI_PREDICT_SCHEDULE_DAYS,
  streamlitDashboardUrl: value.STREAMLIT_DASHBOARD_URL || '',
  dsTokenSecret: value.DS_TOKEN_SECRET || '',
  dsTokenTtlSeconds: value.DS_TOKEN_TTL_SECONDS,
  supabaseUrl: value.SUPABASE_URL || '',
  supabaseServiceRoleKey: value.SUPABASE_SERVICE_ROLE_KEY || '',
  supabaseStorageBucket: value.SUPABASE_STORAGE_BUCKET,
  supabaseMenuImagesBucket: value.SUPABASE_MENU_IMAGES_BUCKET,
  isProduction: value.NODE_ENV === 'production',
  isTest: value.NODE_ENV === 'test',
});

module.exports = env;