'use strict';

const { runMigration } = require('./migrator');
const { HttpError } = require('./errors');

/** Owns the migrations running inside this process. */
class JobManager {
  constructor({ store, config, clientFactory }) {
    this.store = store;
    this.config = config;
    this.clientFactory = clientFactory;
    this.live = new Map();
  }

  isLive(id) {
    return this.live.has(id);
  }

  start(id) {
    if (this.live.has(id)) throw new HttpError(409, 'Este job já está em execução');
    if (this.live.size >= this.config.maxConcurrentJobs) {
      throw new HttpError(429, 'Limite de migrações simultâneas atingido; aguarde uma terminar');
    }
    const job = this.store.loadJob(id);
    const reporter = this.store.reporter(id, job);
    const controller = new AbortController();
    const entry = { controller, promise: null, userStopped: false };
    entry.promise = this.execute(id, job, reporter, controller.signal, entry).finally(() => this.live.delete(id));
    this.live.set(id, entry);
    return entry.promise;
  }

  async execute(id, job, reporter, signal, entry) {
    let final;
    try {
      final = await runMigration({ job, reporter, signal, clientFactory: this.clientFactory });
    } catch (err) {
      final = 'error';
      reporter.status.message = `${err.name}: ${err.message}`;
      reporter.log(`FATAL ${reporter.status.message}`);
    }
    // A stop that did not come from the user (process shutdown) is resumed automatically on the next start.
    if (final === 'stopped') reporter.status.interrupted = !entry.userStopped;
    reporter.finish(final);
    // Passwords are kept while the job can still be resumed, or when the user asked to keep them for
    // "sync again"; the retention period (see scrubExpired) bounds both cases.
    if (final !== 'stopped' && !job.options.keepCredentials) this.store.scrub(id);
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
        this.start(id).catch(() => {});
        started.push(id);
      } catch (err) {
        if (err.status === 429) break; // the remaining ones wait for a manual resume or the next pass
      }
    }
    return started;
  }

  sweepCredentials() {
    return this.store.scrubExpired((id) => this.isLive(id));
  }

  async stopAll() {
    const entries = [...this.live.values()];
    entries.forEach((e) => e.controller.abort());
    await Promise.allSettled(entries.map((e) => e.promise));
  }
}

module.exports = { JobManager };
