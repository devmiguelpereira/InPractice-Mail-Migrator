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
    const promise = this.execute(id, job, reporter, controller.signal).finally(() => this.live.delete(id));
    this.live.set(id, { controller, promise });
    return promise;
  }

  async execute(id, job, reporter, signal) {
    let final;
    try {
      final = await runMigration({ job, reporter, signal, clientFactory: this.clientFactory });
    } catch (err) {
      final = 'error';
      reporter.status.message = `${err.name}: ${err.message}`;
      reporter.log(`FATAL ${reporter.status.message}`);
    }
    reporter.finish(final);
    if (final !== 'stopped') this.store.scrub(id); // credentials stay only while the job can be resumed
  }

  stop(id) {
    const entry = this.live.get(id);
    if (!entry) return false;
    entry.controller.abort();
    return true;
  }

  async stopAll() {
    const entries = [...this.live.values()];
    entries.forEach((e) => e.controller.abort());
    await Promise.allSettled(entries.map((e) => e.promise));
  }
}

module.exports = { JobManager };
