'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomToken } = require('./secure');

/** Reads the secret from APP_SECRET, or creates/reuses <dataDir>/.secret (mode 0600). */
function resolveSecret(env, dataDir) {
  if (env.APP_SECRET) return env.APP_SECRET;
  const file = path.join(dataDir, '.secret');
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    const secret = randomToken(48);
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, secret, { mode: 0o600 });
    return secret;
  }
}

function normalizeBasePath(value) {
  const trimmed = String(value || '').trim().replace(/\/+$/, '');
  return trimmed && !trimmed.startsWith('/') ? `/${trimmed}` : trimmed;
}

function loadConfig(env = process.env) {
  const dataDir = path.resolve(env.DATA_DIR || path.join(__dirname, '..', 'data'));
  const sessionTtlHours = Math.max(1, Number(env.SESSION_TTL_HOURS) || 8);
  // Not frozen: the Settings page changes a few values (concurrency, retention, log level) at runtime.
  return {
    port: Number(env.PORT) || 3000,
    host: env.HOST || '127.0.0.1',
    dataDir,
    secret: resolveSecret(env, dataDir),
    passwordHash: env.APP_PASSWORD_HASH || '',
    basePath: normalizeBasePath(env.BASE_PATH),
    trustProxy: env.TRUST_PROXY === '1',
    allowPrivateHosts: env.ALLOW_PRIVATE_HOSTS === '1',
    allowedPorts: [143, 993],
    maxAccounts: 200,
    maxConcurrentJobs: Number(env.MAX_JOBS) || 2,
    staleSeconds: 90,
    credentialsTtlHours: Math.max(1, Number(env.CREDENTIALS_TTL_HOURS) || 24),
    logLevel: ['debug', 'info', 'warn', 'error'].includes(env.LOG_LEVEL) ? env.LOG_LEVEL : 'info',
    logRetentionDays: Math.max(1, Number(env.LOG_RETENTION_DAYS) || 14),
    logMaxMbPerDay: Math.max(1, Number(env.LOG_MAX_MB_PER_DAY) || 20),
    sessionTtlHours,
    sessionTtlMs: sessionTtlHours * 3600 * 1000,
  };
}

module.exports = { loadConfig };
