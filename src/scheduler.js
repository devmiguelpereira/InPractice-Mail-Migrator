'use strict';

// Starts jobs at a chosen time, once or repeating every N hours until a cut-off. Schedules live in
// DATA_DIR/schedules.json; the job itself (with its encrypted credentials) stays in DATA_DIR/jobs/<id>.
// The tick runs on a timer and whenever /health is hit, and a schedule that fell due while the process
// was down runs on the next tick (it never runs more than once for the missed interval).

const fs = require('node:fs');
const crypto = require('node:crypto');
const { HttpError } = require('./errors');
const { NOOP_LOG } = require('./applog');

const HOUR_MS = 3600 * 1000;
const MAX_SCHEDULES = 100;
const MAX_REPEAT_HOURS = 720;
const MIN_TIME = Date.UTC(2020, 0, 1);
const MAX_AHEAD_YEARS = 10;
const MAX_AHEAD_MS = MAX_AHEAD_YEARS * 365 * 24 * HOUR_MS;
const DAY_MS = 24 * HOUR_MS;
const DEFAULT_REPEAT_SPAN_DAYS = 90; // a repeating schedule without a cut-off still ends, so stored passwords do not live forever
const MAX_REPEAT_SPAN_DAYS = 365;

function readItems(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function parseTime(value, label) {
  const ms = Date.parse(String(value || ''));
  if (Number.isNaN(ms) || ms < MIN_TIME || ms > Date.now() + MAX_AHEAD_MS) {
    throw new HttpError(422, `${label}: data e hora inválidas (entre 2020 e ${MAX_AHEAD_YEARS} anos no futuro)`);
  }
  return ms;
}

function parseRepeat(value) {
  if (value === null || value === undefined || value === '') return null;
  const hours = Number(value);
  if (!Number.isInteger(hours) || hours < 1 || hours > MAX_REPEAT_HOURS) {
    throw new HttpError(422, `Repetição: use um número inteiro de horas entre 1 e ${MAX_REPEAT_HOURS}`);
  }
  return hours;
}

class Scheduler {
  constructor({ file, store, manager, appLog = NOOP_LOG, now = () => Date.now() }) {
    this.file = file;
    this.store = store;
    this.manager = manager;
    this.appLog = appLog;
    this.now = now;
    this.items = readItems(file);
    this.deferred = new Set(); // schedules already reported as waiting for a free slot (in memory only)
  }

  save() {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.items, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  find(id) {
    const item = this.items.find((s) => s.id === id);
    if (!item) throw new HttpError(404, 'Agendamento não encontrado');
    return item;
  }

  /** A job with an enabled, pending schedule must keep its credentials until it has run. */
  protects(jobId) {
    return this.items.some((s) => s.jobId === jobId && s.nextRun !== null); // paused schedules still need the credentials when resumed
  }

  create({ jobId, runAt, repeatHours = null, until = null }) {
    if (this.items.length >= MAX_SCHEDULES) throw new HttpError(422, `No máximo ${MAX_SCHEDULES} agendamentos`);
    if (!this.store.exists(jobId)) throw new HttpError(404, 'Job não encontrado');
    const start = parseTime(runAt, 'Início');
    const repeat = parseRepeat(repeatHours);
    let end = until ? parseTime(until, 'Repetir até') : null;
    if (end !== null && end < start) throw new HttpError(422, '"Repetir até" é anterior ao início');
    if (repeat && end === null) end = start + DEFAULT_REPEAT_SPAN_DAYS * DAY_MS;
    if (repeat && end > start + MAX_REPEAT_SPAN_DAYS * DAY_MS) throw new HttpError(422, `Repetição: no máximo ${MAX_REPEAT_SPAN_DAYS} dias`);
    const item = {
      id: crypto.randomBytes(8).toString('hex'),
      jobId,
      runAt: start,
      nextRun: start,
      repeatHours: repeat,
      until: end,
      enabled: true,
      runs: 0,
      lastRun: null,
      lastError: '',
      created: this.now(),
    };
    this.items.push(item);
    this.save();
    this.appLog.info('schedule.created', { scheduleId: item.id, jobId, runAt: new Date(start).toISOString(), repeatHours: item.repeatHours });
    return this.view(item);
  }

  /** Changes the start time, the repetition, the cut-off or pauses/resumes the schedule. */
  update(id, patch) {
    const item = this.find(id);
    const body = patch && typeof patch === 'object' ? patch : {};
    // validate on a copy, then assign: a rejected change must leave the live schedule untouched
    const next = { runAt: item.runAt, nextRun: item.nextRun, repeatHours: item.repeatHours, until: item.until, enabled: item.enabled };
    if ('runAt' in body) {
      next.runAt = parseTime(body.runAt, 'Início');
      next.nextRun = next.runAt;
      next.enabled = true;
    }
    if ('repeatHours' in body) next.repeatHours = parseRepeat(body.repeatHours);
    if ('until' in body) next.until = body.until ? parseTime(body.until, 'Repetir até') : null;
    if (next.until !== null && next.until < next.runAt) throw new HttpError(422, '"Repetir até" é anterior ao início');
    if (next.repeatHours && next.until === null) next.until = next.runAt + DEFAULT_REPEAT_SPAN_DAYS * DAY_MS;
    if ('enabled' in body) {
      if (body.enabled && next.nextRun === null) throw new HttpError(422, 'Defina uma nova data de início para voltar a ativar');
      next.enabled = Boolean(body.enabled);
    }
    Object.assign(item, next);
    this.save();
    return this.view(item);
  }

  remove(id) {
    this.find(id);
    this.items = this.items.filter((s) => s.id !== id);
    this.save();
    this.appLog.info('schedule.removed', { scheduleId: id });
  }

  removeForJob(jobId) {
    const before = this.items.length;
    this.items = this.items.filter((s) => s.jobId !== jobId);
    if (this.items.length !== before) this.save();
  }

  /** Starts the job now without touching the plan (the next scheduled run still happens). */
  runNow(id) {
    const item = this.find(id);
    if (this.manager.isLive(item.jobId)) throw new HttpError(409, 'Esta migração já está em execução');
    const outcome = this.launch(item, 'schedule_manual');
    if (outcome === 'busy') throw new HttpError(429, 'Limite de migrações simultâneas atingido; aguarde uma terminar');
    if (outcome === 'failed') {
      this.save();
      throw new HttpError(422, item.lastError);
    }
    item.lastRun = this.now();
    item.runs += 1;
    this.save();
    return this.view(item);
  }

  launch(item, trigger) {
    try {
      this.manager.start(item.jobId, { trigger });
      this.deferred.delete(item.id);
      return 'started';
    } catch (err) {
      if (err.status === 429) {
        if (!this.deferred.has(item.id)) this.appLog.warn('schedule.deferred', { scheduleId: item.id, reason: 'concurrency_limit' });
        this.deferred.add(item.id); // one line per wait, not one per tick
        return 'busy';
      }
      item.enabled = false;
      item.nextRun = null;
      item.lastError = err.message;
      this.appLog.error('schedule.failed', { scheduleId: item.id, jobId: item.jobId, err });
      return 'failed';
    }
  }

  /** Moves to the next run, skipping intervals that were missed while the process was down. */
  advance(item, now) {
    item.lastRun = now;
    item.runs += 1;
    item.lastError = '';
    let next = null;
    if (item.repeatHours) {
      const step = item.repeatHours * HOUR_MS;
      // jump over the missed intervals arithmetically (a loop could spin for years on an absurd start time)
      next = item.nextRun + (Math.floor(Math.max(0, now - item.nextRun) / step) + 1) * step;
      if (item.until !== null && next > item.until) next = null;
    }
    item.nextRun = next;
    if (next === null) item.enabled = false;
    this.appLog.info('schedule.fired', {
      scheduleId: item.id, jobId: item.jobId, runs: item.runs, nextRun: next === null ? null : new Date(next).toISOString(),
    });
  }

  /** Starts every due job; returns the job ids that were started. */
  tick() {
    const now = this.now();
    const started = [];
    try {
      for (const item of this.items) {
        const due = item.enabled && item.nextRun !== null && item.nextRun <= now;
        if (!due || this.manager.isLive(item.jobId)) continue; // a job that is still running is retried on the next tick
        const outcome = this.launch(item, 'schedule');
        if (outcome === 'busy') continue;
        if (outcome === 'started') {
          started.push(item.jobId);
          this.advance(item, now);
        }
        this.save(); // persist at once: a later failure must not make this run fire again
      }
    } catch (err) {
      this.appLog.error('schedule.tick_failed', { err }); // a timer callback must never take the process down
    }
    return started;
  }

  view(item) {
    const known = this.store.exists(item.jobId);
    const status = known ? this.store.status(item.jobId, this.manager.isLive(item.jobId)) : null;
    let state = 'waiting';
    if (!item.enabled) state = item.nextRun === null ? 'finished' : 'paused';
    if (status && status.state === 'running') state = 'running';
    return {
      id: item.id,
      jobId: item.jobId,
      state,
      runAt: item.runAt,
      nextRun: item.nextRun,
      repeatHours: item.repeatHours,
      until: item.until,
      enabled: item.enabled,
      runs: item.runs,
      lastRun: item.lastRun,
      lastError: item.lastError,
      srcHost: status ? status.srcHost : '',
      dstHost: status ? status.dstHost : '',
      accountTotal: status ? status.accountTotal : 0,
      jobState: status ? status.state : 'missing',
    };
  }

  list() {
    return this.items.map((item) => this.view(item))
      .sort((a, b) => (a.nextRun === null) - (b.nextRun === null) || (a.nextRun || 0) - (b.nextRun || 0));
  }
}

module.exports = { Scheduler, MAX_SCHEDULES };
