'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadConfig } = require('../src/config');
const { JobStore } = require('../src/store');
const { JobManager } = require('../src/runner');
const { AppLog } = require('../src/applog');
const { buildDiagnostics } = require('../src/diagnostics');
const { FakeServer, factoryFor } = require('./helpers/fake-imap');

const SECRET = 'Zz9-very-secret';
const USER = 'ana.silva@old.example';

function makeEnv() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-diag-'));
  const config = loadConfig({ DATA_DIR: dataDir, APP_SECRET: 's' });
  const store = new JobStore(config);
  const appLog = new AppLog({ dir: path.join(dataDir, 'logs') });
  const src = new FakeServer({ user: USER, pass: SECRET }).addFolder('INBOX').addFolder('Clientes Confidenciais');
  src.addMessage('INBOX', { id: '<1@t>', subject: 'segredo comercial' });
  src.addMessage('Clientes Confidenciais', { id: '<2@t>', subject: 'contrato' });
  const dst = new FakeServer({ user: 'new@dst.example', pass: SECRET }).addFolder('INBOX');
  const manager = new JobManager({ store, config, appLog, clientFactory: factoryFor({ '127.0.0.1': src, '127.0.0.2': dst }) });
  return { config, store, manager, appLog };
}

const jobInput = () => ({
  src: { host: '127.0.0.1', port: 993, security: 'ssl' },
  dst: { host: '127.0.0.2', port: 993, security: 'ssl' },
  options: { verifyCert: false, dryRun: false, exclude: ['Spam'], maxSizeMb: 0, retryDelayScale: 0, folderMap: [], keepCredentials: true },
  accounts: [{ src_user: USER, src_pass: SECRET, dst_user: 'new@dst.example', dst_pass: SECRET }],
});

test('a migration leaves lifecycle, performance and verification events in the application log', async () => {
  const env = makeEnv();
  const id = env.store.create(jobInput());
  await env.manager.start(id);
  const events = env.appLog.readRecent().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const names = events.map((e) => e.event);
  for (const expected of ['job.started', 'folder.synced', 'account.finished', 'job.finished']) assert.ok(names.includes(expected), expected);
  const finished = events.find((e) => e.event === 'job.finished');
  assert.deepEqual([finished.state, finished.totals.copied, finished.jobId], ['done', 2, id]);
  assert.ok(finished.msgsPerMin >= 0 && finished.durationMs >= 0);
  const folders = events.filter((e) => e.event === 'folder.synced');
  assert.equal(folders.length, 2);
  assert.ok(folders.every((f) => /^[0-9a-f]{8}$/.test(f.folderId) && f.unexplained === 0));
});

test('the diagnostic file is NDJSON and never exposes passwords, e-mail addresses or folder names', async () => {
  const env = makeEnv();
  const id = env.store.create(jobInput());
  await env.manager.start(id);
  const text = buildDiagnostics({ config: env.config, store: env.store, manager: env.manager, appLog: env.appLog, days: 7 });
  const records = text.split('\n').filter(Boolean).map((l) => JSON.parse(l)); // every line must be valid JSON
  assert.equal(records[0].type, 'meta');
  assert.equal(records[0].config.credentialsTtlHours, 24);
  const job = records.find((r) => r.type === 'job');
  assert.equal(job.id, id);
  assert.equal(job.state, 'done');
  assert.deepEqual(job.options.keepCredentials, true);
  assert.equal(job.accountCount, 1);
  assert.match(job.accounts[0].label, /^a\*\*\*@old\.example -> n\*\*\*@dst\.example$/);
  assert.equal(text.includes(SECRET), false);
  assert.equal(text.includes('ana.silva'), false);
  assert.equal(text.includes('Clientes Confidenciais'), false);
  assert.equal(text.includes('segredo comercial'), false);
});

test('a failure while recording a job outcome is logged and never becomes an unhandled rejection', async () => {
  const env = makeEnv();
  const input = jobInput();
  input.options.keepCredentials = false; // so the finished job calls store.scrub
  const id = env.store.create(input);
  env.store.scrub = () => { throw new Error('disk full'); };
  await assert.doesNotReject(env.manager.start(id));
  const events = env.appLog.readRecent().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(events.some((e) => e.event === 'job.execute_failed' && e.jobId === id));
  assert.equal(env.manager.isLive(id), false);
});

test('login names that are not e-mail addresses are masked in the diagnostic file too', () => {
  const env = makeEnv();
  const id = env.store.create({ ...jobInput(), accounts: [{ src_user: 'jdoe', src_pass: 'x', dst_user: 'mary', dst_pass: 'y' }] });
  env.store.reporter(id, env.store.loadJob(id)); // writes status.json with the account label "jdoe -> mary"
  const text = buildDiagnostics({ config: env.config, store: env.store, manager: env.manager, appLog: env.appLog, days: 1 });
  const job = text.split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((r) => r.type === 'job');
  assert.equal(job.accounts[0].label, 'j*** -> m***');
  assert.equal(text.includes('jdoe'), false);
  assert.equal(text.includes('mary'), false);
});
