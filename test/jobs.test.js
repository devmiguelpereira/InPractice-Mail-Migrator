'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadConfig } = require('../src/config');
const { JobStore } = require('../src/store');
const { JobManager } = require('../src/runner');
const { buildReport, buildDetailReport } = require('../src/report');
const { FakeServer, factoryFor } = require('./helpers/fake-imap');

function makeEnv(storeOptions = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-jobs-'));
  const config = { ...loadConfig({ DATA_DIR: dataDir, APP_SECRET: 's' }), ...storeOptions };
  const store = new JobStore(config);
  const src = new FakeServer({ user: 'a', pass: 'b' }).addFolder('INBOX');
  src.addMessage('INBOX', { id: '<1@t>', subject: 'hello' });
  const dst = new FakeServer({ user: 'c', pass: 'd' }).addFolder('INBOX');
  const manager = new JobManager({ store, config, clientFactory: factoryFor({ '127.0.0.1': src, '127.0.0.2': dst }) });
  return { store, manager, dst };
}

const jobInput = (options = {}) => ({
  src: { host: '127.0.0.1', port: 993, security: 'ssl' },
  dst: { host: '127.0.0.2', port: 993, security: 'ssl' },
  options: { verifyCert: false, dryRun: false, exclude: [], maxSizeMb: 0, retryDelayScale: 0, ...options },
  accounts: [{ src_user: 'a', src_pass: 'b', dst_user: 'c', dst_pass: 'd' }],
});

const never = () => false;

test('credentials are wiped when a job finishes, unless the user asked to keep them for a later sync', async () => {
  const plain = makeEnv();
  const id = plain.store.create(jobInput());
  await plain.manager.start(id);
  assert.equal(plain.store.hasCredentials(id), false);
  assert.equal(plain.store.status(id, false).canSync, false);

  const kept = makeEnv();
  const keptId = kept.store.create(jobInput({ keepCredentials: true }));
  await kept.manager.start(keptId);
  assert.equal(kept.store.hasCredentials(keptId), true);
  const status = kept.store.status(keptId, false);
  assert.equal(status.canSync, true);
  assert.ok(status.credentialsUntil > Date.now());

  await kept.manager.start(keptId); // sync again: nothing new, and it must not duplicate
  assert.equal(kept.dst.subjects('INBOX').length, 1);
});

test('a shutdown stop is resumed automatically, a user stop is not', async () => {
  const env = makeEnv();
  const interruptedId = env.store.create(jobInput());
  const stoppedId = env.store.create(jobInput());

  const interrupted = env.manager.start(interruptedId);
  const stopped = env.manager.start(stoppedId);
  env.manager.stop(stoppedId); // the user pressed Stop
  await env.manager.stopAll(); // the process is shutting down
  await Promise.all([interrupted, stopped]);

  assert.equal(env.store.status(interruptedId, false).interrupted, true);
  assert.equal(env.store.status(stoppedId, false).interrupted, false);
  assert.deepEqual(env.store.autoResumeCandidates(never), [interruptedId]);

  assert.deepEqual(env.manager.resumeInterrupted(), [interruptedId]);
  await env.manager.live.get(interruptedId).promise;
  assert.equal(env.store.status(interruptedId, false).state, 'done');
  assert.equal(env.dst.subjects('INBOX').length, 1);
  assert.equal(env.store.status(stoppedId, false).state, 'stopped'); // still waiting for a manual resume
});

test('idle jobs lose their stored passwords after the retention period', async () => {
  const { store, manager } = makeEnv({ credentialsTtlHours: 0.0000001 });
  const id = store.create(jobInput());
  const run = manager.start(id);
  manager.stop(id);
  await run;
  assert.equal(store.hasCredentials(id), true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(store.scrubExpired(never), [id]);
  assert.equal(store.hasCredentials(id), false);
  assert.equal(store.status(id, false).canResume, false);
  assert.match(store.tailLog(id), /Credenciais removidas/);
});

test('the report is a safe CSV: totals row, quoted separators and neutralised formulas', () => {
  const csv = buildReport({
    state: 'done_with_errors',
    totals: { copied: 2, skipped: 1, failed: 1, missing: 3, bytes: 10 },
    accounts: [{ label: '=evil@x -> b@y', state: 'done', copied: 2, skipped: 1, failed: 0, bytes: 10, error: 'a;b' }],
  });
  assert.ok(csv.startsWith('\uFEFFconta;estado'));
  assert.ok(csv.includes("'=evil@x -> b@y"));
  assert.ok(csv.includes('"a;b"'));
  assert.match(csv, /TOTAL;done_with_errors;2;1;1;3;10/);
});

test('the detail report lists every verified folder and every failure, with formulas neutralised', () => {
  const csv = buildDetailReport({
    verification: [
      { account: 'a -> b', folder: 'INBOX', source: 3, destination: 3, matched: 3, tooLarge: 0, missing: 0, unexplained: 0, missingUids: [] },
      { account: 'a -> b', folder: 'Work', source: 4, destination: 2, matched: 2, tooLarge: 1, missing: 1, unexplained: 1, missingUids: [7] },
    ],
    failures: [{ account: 'a -> b', folder: 'Sent', uid: 9, reason: '=HYPERLINK("x")' }],
  });
  assert.ok(csv.startsWith('\uFEFFtipo;conta;pasta;uid'));
  assert.match(csv, /verificação;a -> b;INBOX;;3;3;3;0;0;OK/);
  assert.match(csv, /verificação;a -> b;Work;;4;2;2;1;1;"1 sem erro registado; uids: 7"/);
  assert.ok(csv.includes("falha;a -> b;Sent;9;;;;;;"));
  assert.ok(csv.includes("'=HYPERLINK"));
});

test('the detail report lists only silent gaps, not uids that already have a failure row', () => {
  const csv = buildDetailReport({
    verification: [{ account: 'a', folder: 'F', source: 5, destination: 2, matched: 2, tooLarge: 0, missing: 3, unexplained: 2, missingUids: [1, 2, 3] }],
    failures: [{ account: 'a', folder: 'F', uid: 3, reason: 'NO' }],
  });
  assert.match(csv, /"2 sem erro registado; uids: 1 2"/);
});
