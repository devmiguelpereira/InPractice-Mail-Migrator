'use strict';

// Entry point (also the "Application startup file" in cPanel -> Setup Node.js App).
const { loadConfig } = require('./src/config');
const { JobStore } = require('./src/store');
const { JobManager } = require('./src/runner');
const { createServer } = require('./src/server');

const config = loadConfig();
if (!config.passwordHash) {
  process.stderr.write('mailmigrate: ERRO FATAL: APP_PASSWORD_HASH não definido; ninguém conseguiria entrar. Execute "npm run hash -- PALAVRA-PASSE" e defina a variável.\n');
  process.exit(1);
}

const store = new JobStore(config);
const manager = new JobManager({ store, config });
const server = createServer({ config, store, manager });

const HOUR_MS = 3600 * 1000;
manager.sweepCredentials(); // expire first, so jobs past the retention period are not resumed
manager.resumeInterrupted();
// Jobs that were updated moments ago may still be alive in another instance; look again once they are stale.
setTimeout(() => manager.resumeInterrupted(), (config.staleSeconds + 5) * 1000).unref();
setInterval(() => manager.sweepCredentials(), HOUR_MS).unref();

server.listen(config.port, config.host, () => {
  process.stderr.write(`mailmigrate: a escutar em ${config.host}:${config.port}${config.basePath || ''}\n`);
});

async function shutdown() {
  server.close();
  await manager.stopAll(); // jobs are marked "stopped" and can be resumed after restart
  process.exit(0);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
