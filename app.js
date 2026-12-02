'use strict';

// Entry point (also the "Application startup file" in cPanel -> Setup Node.js App).
const path = require('node:path');
const pkg = require('./package.json');
const { loadConfig } = require('./src/config');
const { JobStore } = require('./src/store');
const { JobManager } = require('./src/runner');
const { createServer } = require('./src/server');
const { AppLog } = require('./src/applog');
const { startMetrics } = require('./src/metrics');
const { Settings } = require('./src/settings');
const { Scheduler } = require('./src/scheduler');

const config = loadConfig();
if (!config.passwordHash) {
  process.stderr.write('mailmigrate: ERRO FATAL: APP_PASSWORD_HASH não definido; ninguém conseguiria entrar. Execute "npm run hash -- PALAVRA-PASSE" e defina a variável.\n');
  process.exit(1);
}

const MB = 1024 * 1024;
const SCHEDULER_TICK_MS = 30 * 1000;
// Overrides saved from the Settings page are applied before anything reads the config.
const settings = new Settings({
  file: path.join(config.dataDir, 'settings.json'),
  config,
  onChange: (keys, current) => {
    appLog.configure({ level: current.logLevel, retentionDays: current.logRetentionDays, maxBytesPerDay: current.logMaxMbPerDay * MB });
  },
});
const appLog = new AppLog({
  dir: path.join(config.dataDir, 'logs'),
  level: config.logLevel,
  retentionDays: config.logRetentionDays,
  maxBytesPerDay: config.logMaxMbPerDay * MB,
});

const store = new JobStore(config);
const manager = new JobManager({ store, config, appLog });
const scheduler = new Scheduler({ file: path.join(config.dataDir, 'schedules.json'), store, manager, appLog });
manager.isProtected = (id) => scheduler.protects(id);
const server = createServer({ config, store, manager, appLog, scheduler, settings });
const metrics = startMetrics({ appLog, manager });

// Deployment hazards that are silent otherwise: say so in the log and on stderr (the Passenger log).
if (!process.env.APP_SECRET) {
  appLog.warn('config.secret_in_data_dir', {});
  process.stderr.write('mailmigrate: AVISO: APP_SECRET não definido; a chave de cifra fica em DATA_DIR/.secret, junto aos dados. Defina APP_SECRET no cPanel.\n');
}
if (!config.trustProxy) {
  appLog.warn('config.trust_proxy_off', {});
  process.stderr.write('mailmigrate: AVISO: TRUST_PROXY não definido; atrás do Passenger todos os pedidos parecem vir do mesmo IP e o cookie não leva Secure.\n');
}

appLog.info('app.start', {
  version: pkg.version, node: process.version, pid: process.pid, port: config.port, basePath: Boolean(config.basePath),
  trustProxy: config.trustProxy, maxConcurrentJobs: config.maxConcurrentJobs, credentialsTtlHours: config.credentialsTtlHours,
});

// A crash must leave a trace in the log before the process exits (the host restarts it).
process.on('uncaughtException', (err) => {
  appLog.error('process.uncaught', { err });
  process.stderr.write(`mailmigrate: ${err.stack || err}\n`);
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  appLog.error('process.unhandled_rejection', { err: reason instanceof Error ? reason : new Error(String(reason)) });
  process.stderr.write(`mailmigrate: ${reason && reason.stack ? reason.stack : reason}\n`);
  process.exit(1);
});

const HOUR_MS = 3600 * 1000;
const RESUME_RETRY_MS = 5 * 60 * 1000;
manager.sweepCredentials(); // expire first, so jobs past the retention period are not resumed
manager.resumeInterrupted();
// Jobs that were updated moments ago may still be alive in another instance; look again once they are stale.
setTimeout(() => manager.resumeInterrupted(), (config.staleSeconds + 5) * 1000).unref();
setInterval(() => manager.sweepCredentials(), HOUR_MS).unref();
// Jobs that did not fit under the concurrency limit at startup are retried until a slot frees up.
setInterval(() => manager.resumeInterrupted(), RESUME_RETRY_MS).unref();
scheduler.tick(); // anything that fell due while the process was down runs now
setInterval(() => scheduler.tick(), SCHEDULER_TICK_MS).unref();

server.listen(config.port, config.host, () => {
  process.stderr.write(`mailmigrate: a escutar em ${config.host}:${config.port}${config.basePath || ''}\n`);
});

async function shutdown(signal) {
  appLog.info('app.shutdown', { signal, liveJobs: manager.live.size });
  server.close();
  await manager.stopAll(); // jobs are marked "stopped" and can be resumed after restart
  metrics.sample(); // a last sample so the log ends with the final memory state
  metrics.stop();
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
