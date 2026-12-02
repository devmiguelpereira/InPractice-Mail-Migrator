'use strict';

const os = require('node:os');
const pkg = require('../package.json');
const { sanitizeValue, sanitizeString, maskIdentity } = require('./applog');

const MB = 1024 * 1024;
const MAX_JOBS = 50;
const MAX_ACCOUNTS_PER_JOB = 100;
const MAX_REASONS = 10;
const REASON_LENGTH = 120;
const DEFAULT_DAYS = 7;

const NOTES = [
  'Palavras-passe, tokens e cookies nunca são registados.',
  'Emails aparecem mascarados (a***@dominio) e os IPs truncados.',
  'Nomes de pastas aparecem apenas como hash nos eventos; mensagens de erro de servidores podem, ainda assim, citar nomes de pastas.',
  'Cada linha é um objeto JSON: type=meta|job|log.',
];

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
const mb = (bytes) => Math.round((bytes / MB) * 10) / 10;
const record = (type, data) => JSON.stringify({ ...sanitizeValue(data), type });

function topReasons(failures) {
  const counts = new Map();
  failures.forEach((f) => {
    const reason = sanitizeString(String(f.reason || '').slice(0, REASON_LENGTH));
    counts.set(reason, (counts.get(reason) || 0) + 1);
  });
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_REASONS)
    .map(([reason, count]) => ({ reason, count }));
}

function summariseVerification(rows) {
  return {
    folders: rows.length,
    foldersWithGaps: rows.filter((r) => r.unexplained > 0).length,
    unexplainedMissing: rows.reduce((sum, r) => sum + (r.unexplained || 0), 0),
    tooLarge: rows.reduce((sum, r) => sum + (r.tooLarge || 0), 0),
  };
}

function jobRecord(store, status) {
  const accounts = status.accounts || [];
  const failures = store.readFailures(status.id);
  return {
    id: status.id,
    state: status.state,
    created: iso(status.created),
    started: iso(status.started),
    finished: iso(status.finished),
    durationMs: status.finished && status.started ? status.finished - status.started : null,
    interrupted: Boolean(status.interrupted),
    message: status.message || '',
    ...store.describe(status.id),
    totals: status.totals,
    accounts: accounts.slice(0, MAX_ACCOUNTS_PER_JOB).map((a) => ({
      label: String(a.label || '').split(' -> ').map(maskIdentity).join(' -> '), state: a.state, copied: a.copied, skipped: a.skipped, failed: a.failed, missing: a.missing || 0, bytes: a.bytes, error: a.error,
    })),
    accountsOmitted: Math.max(0, accounts.length - MAX_ACCOUNTS_PER_JOB),
    verification: summariseVerification(store.readVerification(status.id)),
    failureCount: failures.length,
    failureReasons: topReasons(failures),
  };
}

function metaRecord({ config, jobs, days }) {
  const memory = process.memoryUsage();
  const byState = {};
  jobs.forEach((j) => { byState[j.state] = (byState[j.state] || 0) + 1; });
  return {
    generatedAt: new Date().toISOString(),
    windowDays: days,
    app: {
      name: pkg.name, version: pkg.version, node: process.version, platform: process.platform, arch: process.arch,
      uptimeS: Math.round(process.uptime()), pid: process.pid,
    },
    host: { cpus: os.cpus().length, totalMemMb: mb(os.totalmem()), freeMemMb: mb(os.freemem()), load: os.loadavg().map((n) => Math.round(n * 100) / 100) },
    process: { rssMb: mb(memory.rss), heapUsedMb: mb(memory.heapUsed) },
    config: {
      port: config.port, basePath: Boolean(config.basePath), trustProxy: config.trustProxy,
      maxConcurrentJobs: config.maxConcurrentJobs, credentialsTtlHours: config.credentialsTtlHours,
      staleSeconds: config.staleSeconds, allowPrivateHosts: config.allowPrivateHosts, allowedPorts: config.allowedPorts,
      logLevel: config.logLevel, logRetentionDays: config.logRetentionDays,
    },
    jobsByState: byState,
    notes: NOTES,
  };
}

/** NDJSON text: one meta line, one line per recent job, then the application log of the last `days` days. */
function buildDiagnostics({ config, store, manager, appLog, days = DEFAULT_DAYS }) {
  const jobs = store.list((id) => manager.isLive(id));
  const lines = [record('meta', metaRecord({ config, jobs, days }))];
  jobs.slice(0, MAX_JOBS).forEach((status) => lines.push(record('job', jobRecord(store, status))));
  return `${lines.join('\n')}\n${appLog.readRecent({ days })}`;
}

module.exports = { buildDiagnostics, DEFAULT_DAYS };
