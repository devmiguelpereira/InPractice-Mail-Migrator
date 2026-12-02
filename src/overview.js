'use strict';

const DAY_MS = 24 * 3600 * 1000;
const MB = 1024 * 1024;
const CHART_DAYS = 14;
const RECENT_JOBS = 8;
const UPCOMING_SCHEDULES = 5;
const STATES = ['running', 'queued', 'scheduled', 'done', 'done_with_errors', 'error', 'stopped', 'stalled'];
const FINISHED = ['done', 'done_with_errors', 'error'];
const TOTAL_KEYS = ['copied', 'skipped', 'failed', 'missing', 'bytes', 'folders'];

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);

function brief(job) {
  const totals = job.totals || {};
  return {
    id: job.id,
    state: job.state,
    srcHost: job.srcHost,
    dstHost: job.dstHost,
    dryRun: job.dryRun,
    accountTotal: job.accountTotal,
    accountIndex: job.accountIndex,
    copied: totals.copied || 0,
    failed: totals.failed || 0,
    created: job.created,
    started: job.started || null,
    finished: job.finished || null,
  };
}

/** Migrations per day for the last CHART_DAYS days (UTC), oldest first. */
function dailySeries(jobs, now) {
  const days = Array.from({ length: CHART_DAYS }, (_, i) => ({ day: dayOf(now - (CHART_DAYS - 1 - i) * DAY_MS), jobs: 0, copied: 0, bytes: 0 }));
  const byDay = new Map(days.map((d) => [d.day, d]));
  jobs.forEach((job) => {
    const bucket = byDay.get(dayOf(job.started || job.created));
    if (!bucket) return;
    bucket.jobs += 1;
    bucket.copied += (job.totals && job.totals.copied) || 0;
    bucket.bytes += (job.totals && job.totals.bytes) || 0;
  });
  return days;
}

/** Everything the Dashboard shows, in one read-only snapshot. */
function buildOverview({ store, manager, scheduler, appLog, config, now = Date.now() }) {
  const jobs = store.list((id) => manager.isLive(id));
  const counts = Object.fromEntries(STATES.map((state) => [state, 0]));
  jobs.forEach((job) => { counts[job.state] = (counts[job.state] || 0) + 1; });
  const totals = Object.fromEntries(TOTAL_KEYS.map((key) => [key, jobs.reduce((sum, job) => sum + ((job.totals && job.totals[key]) || 0), 0)]));
  const recent24h = jobs.filter((job) => (job.started || job.created) >= now - DAY_MS);
  const finished = jobs.filter((job) => FINISHED.includes(job.state));
  const memory = process.memoryUsage();
  return {
    counts: { total: jobs.length, ...counts },
    totals,
    last24h: {
      jobs: recent24h.length,
      copied: recent24h.reduce((sum, job) => sum + ((job.totals && job.totals.copied) || 0), 0),
      bytes: recent24h.reduce((sum, job) => sum + ((job.totals && job.totals.bytes) || 0), 0),
    },
    successRate: finished.length ? Math.round((finished.filter((job) => job.state === 'done').length / finished.length) * 100) : null,
    daily: dailySeries(jobs, now),
    capacity: { live: manager.live.size, max: config.maxConcurrentJobs },
    process: { uptimeS: Math.round(process.uptime()), rssMb: Math.round((memory.rss / MB) * 10) / 10 },
    alerts: appLog.levelCounts(),
    recent: jobs.slice(0, RECENT_JOBS).map(brief),
    upcoming: scheduler
      ? scheduler.list().filter((s) => s.enabled && s.nextRun !== null).slice(0, UPCOMING_SCHEDULES)
      : [],
    serverTime: now,
  };
}

module.exports = { buildOverview };
