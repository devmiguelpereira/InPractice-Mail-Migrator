'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadConfig } = require('../src/config');
const { JobStore } = require('../src/store');
const { Scheduler } = require('../src/scheduler');

const HOUR = 3600 * 1000;
const T0 = Date.parse('2026-06-01T10:00:00Z');
const iso = (ms) => new Date(ms).toISOString();

function make({ ttlHours } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-sch-'));
  const config = { ...loadConfig({ DATA_DIR: dir, APP_SECRET: 's' }), ...(ttlHours ? { credentialsTtlHours: ttlHours } : {}) };
  const store = new JobStore(config);
  const clock = { now: T0 };
  const live = new Set();
  const started = [];
  const behaviour = { fail: null };
  const manager = {
    isLive: (id) => live.has(id),
    start(id, opts) {
      if (behaviour.fail) throw behaviour.fail;
      started.push([id, opts.trigger]);
    },
  };
  const file = path.join(dir, 'schedules.json');
  const scheduler = new Scheduler({ file, store, manager, now: () => clock.now });
  const jobInput = () => ({
    src: { host: 'a.test', port: 993, security: 'ssl' },
    dst: { host: 'b.test', port: 993, security: 'ssl' },
    options: { keepCredentials: true },
    accounts: [{ src_user: 'u', src_pass: 'p', dst_user: 'v', dst_pass: 'q' }],
  });
  const newJob = () => store.create(jobInput(), { scheduled: true });
  return { store, scheduler, clock, live, started, behaviour, file, newJob, manager };
}

test('a one-off schedule fires once at its time and then finishes', () => {
  const env = make();
  const jobId = env.newJob();
  const item = env.scheduler.create({ jobId, runAt: iso(T0 + HOUR) });
  assert.equal(env.store.status(jobId, false).state, 'scheduled');
  env.scheduler.tick();
  assert.equal(env.started.length, 0);
  env.clock.now = T0 + HOUR + 1000;
  assert.deepEqual(env.scheduler.tick(), [jobId]);
  assert.deepEqual(env.started, [[jobId, 'schedule']]);
  env.scheduler.tick();
  assert.equal(env.started.length, 1);
  const after = env.scheduler.list().find((s) => s.id === item.id);
  assert.deepEqual([after.state, after.runs, after.nextRun], ['finished', 1, null]);
});

test('a repeating schedule keeps its rhythm, stops at the cut-off and skips intervals missed while down', () => {
  const env = make();
  const jobId = env.newJob();
  env.scheduler.create({ jobId, runAt: iso(T0 + HOUR), repeatHours: 6, until: iso(T0 + 20 * HOUR) });
  env.clock.now = T0 + HOUR;
  env.scheduler.tick();
  assert.equal(env.scheduler.list()[0].nextRun, T0 + 7 * HOUR);
  env.clock.now = T0 + 7 * HOUR;
  env.scheduler.tick();
  assert.equal(env.scheduler.list()[0].nextRun, T0 + 13 * HOUR);
  env.clock.now = T0 + 30 * HOUR; // the process was down across several intervals
  env.scheduler.tick();
  assert.equal(env.started.length, 3); // one catch-up run, not one per missed interval
  const last = env.scheduler.list()[0];
  assert.deepEqual([last.state, last.nextRun], ['finished', null]); // the next interval is past the cut-off
});

test('a busy server defers the run, a running job is skipped and a broken job disables the schedule', () => {
  const env = make();
  const jobId = env.newJob();
  env.scheduler.create({ jobId, runAt: iso(T0) });
  env.behaviour.fail = Object.assign(new Error('limit'), { status: 429 });
  env.scheduler.tick();
  assert.equal(env.scheduler.list()[0].nextRun, T0); // still due
  env.behaviour.fail = null;
  env.live.add(jobId);
  env.scheduler.tick();
  assert.equal(env.started.length, 0); // already running
  env.live.delete(jobId);
  env.scheduler.tick();
  assert.equal(env.started.length, 1);

  const other = env.newJob();
  env.scheduler.create({ jobId: other, runAt: iso(T0) });
  env.behaviour.fail = new Error('Credenciais já removidas');
  env.scheduler.tick();
  const broken = env.scheduler.list().find((s) => s.jobId === other);
  assert.deepEqual([broken.state, broken.lastError], ['finished', 'Credenciais já removidas']);
});

test('schedules persist, can be paused, rescheduled, run on demand and removed with their job', () => {
  const env = make();
  const jobId = env.newJob();
  const { id } = env.scheduler.create({ jobId, runAt: iso(T0 + 5 * HOUR), repeatHours: 12 });
  const reloaded = new Scheduler({ file: env.file, store: env.store, manager: env.manager, now: () => env.clock.now });
  assert.equal(reloaded.list().length, 1);
  assert.equal(env.scheduler.update(id, { enabled: false }).state, 'paused');
  env.clock.now = T0 + 6 * HOUR;
  env.scheduler.tick();
  assert.equal(env.started.length, 0); // paused schedules never fire
  assert.equal(env.scheduler.update(id, { runAt: iso(T0 + 8 * HOUR) }).state, 'waiting');
  env.scheduler.runNow(id);
  assert.deepEqual(env.started.map((s) => s[1]), ['schedule_manual']);
  assert.equal(env.scheduler.list()[0].nextRun, T0 + 8 * HOUR); // the plan is untouched
  env.scheduler.removeForJob(jobId);
  assert.equal(env.scheduler.list().length, 0);
});

test('invalid schedules are refused', () => {
  const env = make();
  const jobId = env.newJob();
  const cases = [
    { jobId, runAt: 'amanhã' },
    { jobId, runAt: iso(T0), repeatHours: 0 },
    { jobId, runAt: iso(T0), repeatHours: 5000 },
    { jobId, runAt: iso(T0 + HOUR), until: iso(T0) },
  ];
  cases.forEach((input) => assert.throws(() => env.scheduler.create(input), { status: 422 }));
  assert.throws(() => env.scheduler.create({ jobId: 'f'.repeat(16), runAt: iso(T0) }), { status: 404 });
});

test('a job with a pending schedule keeps its credentials past the retention period; without one it loses them', async () => {
  const env = make({ ttlHours: 0.0000001 });
  const jobId = env.newJob();
  env.scheduler.create({ jobId, runAt: iso(T0 + 100 * HOUR) });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(env.store.scrubExpired(() => false, (id) => env.scheduler.protects(id)), []);
  assert.equal(env.store.hasCredentials(jobId), true);
  env.scheduler.update(env.scheduler.list()[0].id, { enabled: false });
  // a paused schedule can be resumed later, so it still needs the passwords
  assert.deepEqual(env.store.scrubExpired(() => false, (id) => env.scheduler.protects(id)), []);
  env.scheduler.removeForJob(jobId);
  assert.deepEqual(env.store.scrubExpired(() => false, (id) => env.scheduler.protects(id)), [jobId]);
});

test('a scheduled job that has not run yet is never picked up as an interrupted job', () => {
  const env = make();
  const jobId = env.newJob();
  env.scheduler.create({ jobId, runAt: iso(T0 + HOUR) });
  assert.equal(env.store.status(jobId, false).canResume, false);
  assert.deepEqual(env.store.autoResumeCandidates(() => false), []);
});

test('a repeating schedule without a cut-off gets a default end, and an absurdly old start cannot hang the tick', () => {
  const env = make();
  const jobId = env.newJob();
  const item = env.scheduler.create({ jobId, runAt: iso(T0 + HOUR), repeatHours: 1 });
  assert.equal(item.until, T0 + HOUR + 90 * 24 * HOUR);

  const old = env.newJob();
  env.scheduler.create({ jobId: old, runAt: '2020-01-01T00:00:00Z', repeatHours: 1, until: '2020-06-01T00:00:00Z' });
  env.clock.now = Date.parse('2026-06-01T00:00:00Z');
  const startedAt = Date.now();
  env.scheduler.tick(); // ~55,000 missed intervals: must be computed, not looped
  assert.ok(Date.now() - startedAt < 1000);
  assert.ok(env.started.some(([id]) => id === old));
  assert.equal(env.scheduler.list().find((s) => s.jobId === old).state, 'finished');
});

test('start times outside a sane window and over-long repetitions are refused', () => {
  const env = make();
  const jobId = env.newJob();
  assert.throws(() => env.scheduler.create({ jobId, runAt: '1999-01-01T00:00:00Z' }), { status: 422 });
  assert.throws(() => env.scheduler.create({ jobId, runAt: '2999-01-01T00:00:00Z' }), { status: 422 });
  assert.throws(() => env.scheduler.create({ jobId, runAt: iso(T0), repeatHours: 1, until: iso(T0 + 400 * 24 * HOUR) }), { status: 422 });
});

test('a rejected update leaves the live schedule exactly as it was', () => {
  const env = make();
  const jobId = env.newJob();
  const { id } = env.scheduler.create({ jobId, runAt: iso(T0 + HOUR), repeatHours: 6, until: iso(T0 + 20 * HOUR) });
  const before = JSON.stringify(env.scheduler.list()[0]);
  assert.throws(() => env.scheduler.update(id, { runAt: iso(T0 + 30 * HOUR) }), { status: 422 }); // later than "until"
  assert.equal(JSON.stringify(env.scheduler.list()[0]), before); // runAt, nextRun and state are all unchanged
});

test('a failure while saving never escapes the timer callback', () => {
  const env = make();
  const jobId = env.newJob();
  env.scheduler.create({ jobId, runAt: iso(T0) });
  env.scheduler.save = () => { throw new Error('disk full'); };
  assert.doesNotThrow(() => env.scheduler.tick());
});
