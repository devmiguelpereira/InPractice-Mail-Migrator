'use strict';

const { runMigration } = require('./migrator');
const { HttpError } = require('./errors');
const { NOOP_LOG } = require('./applog');

const MB = 1024 * 1024;
const MS_PER_MINUTE = 60 * 1000;
const round = (value) => Math.round(value * 10) / 10;

/** Owns the migrations running inside this process. */
class JobManager {
  constructor({ store, config, clientFactory, appLog = NOOP_LOG }) {
    this.store = store;
    this.config = config;
    this.clientFactory = clientFactory;
    this.appLog = appLog;
    this.live = new Map();
    this.isProtected = () => false; // set by the scheduler: jobs with a pending schedule must keep their credentials
  }

  isLive(id) {
    return this.live.has(id);
  }

  /** `trigger` says who started it (user, resume, auto) so the log can tell restarts from new work. */
  start(id, { trigger = 'user' } = {}) {
    if (this.live.has(id)) throw new HttpError(409, 'Este job já está em execução');
    if (this.live.size >= this.config.maxConcurrentJobs) {
      // the scheduler retries every tick: only a person's own attempt is worth a log line
      if (trigger !== 'schedule') this.appLog.warn('job.rejected', { jobId: id, reason: 'concurrency_limit', live: this.live.size });
      throw new HttpError(429, 'Limite de migrações simultâneas atingido; aguarde uma terminar');
    }
    const job = this.store.loadJob(id);
    this.appLog.info('job.started', {
      jobId: id, trigger, accounts: job.accounts.length, srcHost: job.src.host, dstHost: job.dst.host,
      dryRun: Boolean(job.options.dryRun), keepCredentials: Boolean(job.options.keepCredentials),
    });
    const reporter = this.store.reporter(id, job);
    const controller = new AbortController();
    const entry = { controller, promise: null, userStopped: false };
    // a failure while recording the outcome (full disk, permissions) must not become an unhandled rejection that kills every live job
    entry.promise = this.execute(id, job, reporter, controller.signal, entry)
      .catch((err) => this.appLog.error('job.execute_failed', { jobId: id, err }))
      .finally(() => this.live.delete(id));
    this.live.set(id, entry);
    return entry.promise;
  }

  async execute(id, job, reporter, signal, entry) {
    let final;
    try {
      final = await runMigration({ job, reporter, signal, clientFactory: this.clientFactory, appLog: this.appLog, jobId: id });
    } catch (err) {
      final = 'error';
      reporter.status.message = `${err.name}: ${err.message}`;
      reporter.log(`FATAL ${reporter.status.message}`);
      this.appLog.error('job.crashed', { jobId: id, err });
    }
    // A stop that did not come from the user (process shutdown) is resumed automatically on the next start.
    if (final === 'stopped') reporter.status.interrupted = !entry.userStopped;
    reporter.finish(final);
    this.logFinished(id, reporter.status, final);
    // Passwords are kept while the job can still be resumed, or when the user asked to keep them for
    // "sync again"; the retention period (see scrubExpired) bounds both cases.
    if (final !== 'stopped' && !job.options.keepCredentials) this.store.scrub(id);
  }

  /** Outcome and throughput of one run: the numbers the production analysis is built on. */
  logFinished(id, status, final) {
    const durationMs = (status.finished || Date.now()) - status.started;
    const minutes = durationMs / MS_PER_MINUTE;
    const { copied, bytes } = status.totals;
    this.appLog[final === 'error' ? 'error' : 'info']('job.finished', {
      jobId: id,
      state: final,
      interrupted: Boolean(status.interrupted),
      durationMs,
      totals: status.totals,
      msgsPerMin: minutes > 0 ? round(copied / minutes) : 0,
      mbPerMin: minutes > 0 ? round(bytes / MB / minutes) : 0,
    });
  }

  stop(id) {
    const entry = this.live.get(id);
    if (!entry) return false;
    entry.userStopped = true;
    entry.controller.abort();
    return true;
  }

  /** Continues jobs that were cut off by a restart; stops at the concurrency limit. */
  resumeInterrupted() {
    const started = [];
    for (const id of this.store.autoResumeCandidates((jobId) => this.isLive(jobId))) {
      try {
        this.store.appendLog(id, 'Retoma automática após reinício da aplicação');
        this.start(id, { trigger: 'auto' }).catch(() => {});
        started.push(id);
      } catch (err) {
        if (err.status === 429) break; // the remaining ones wait for a manual resume or the next pass
      }
    }
    return started;
  }

  sweepCredentials() {
    const scrubbed = this.store.scrubExpired((id) => this.isLive(id), (id) => this.isProtected(id));
    if (scrubbed.length > 0) this.appLog.info('credentials.swept', { count: scrubbed.length });
    return scrubbed;
  }

  async stopAll() {
    const entries = [...this.live.values()];
    entries.forEach((e) => e.controller.abort());
    await Promise.allSettled(entries.map((e) => e.promise));
  }
}

module.exports = { JobManager };
