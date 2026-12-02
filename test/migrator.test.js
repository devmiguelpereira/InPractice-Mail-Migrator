'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runMigration } = require('../src/migrator');
const { Reporter } = require('../src/store');
const { FakeServer, factoryFor } = require('./helpers/fake-imap');

function buildServers() {
  const src = new FakeServer({ user: 'old@src', pass: 'p@ss;word', prefix: '', delimiter: '.' });
  ['INBOX', 'Work.2020', 'Café'].forEach((p) => src.addFolder(p));
  src.addFolder('Sent Items', '\\Sent').addFolder('Spam', '\\Junk');
  src.addMessage('INBOX', { id: '<m1@test>', subject: 'one' }, ['\\Seen']);
  src.addMessage('INBOX', { id: '<m2@test>', subject: 'two' }, ['\\Answered', '\\Seen', '\\Recent']);
  src.addMessage('INBOX', { id: null, subject: 'no id' });
  src.addMessage('Sent Items', { id: '<s1@test>', subject: 'sent one' }, ['\\Seen']);
  src.addMessage('Work.2020', { id: '<w1@test>', subject: 'work' });
  src.addMessage('Café', { id: '<c1@test>', subject: 'cafe' });
  src.addMessage('Spam', { id: '<x1@test>', subject: 'spam' });

  const dst = new FakeServer({ user: 'new@dst', pass: 'secret', prefix: 'INBOX.', delimiter: '.' });
  dst.addFolder('INBOX').addFolder('INBOX.Sent', '\\Sent');
  dst.addMessage('INBOX', { id: '<m1@test>', subject: 'one' }); // already migrated
  return { src, dst };
}

const endpoint = (host) => ({ host, port: 993, security: 'ssl' });

function makeJob(options = {}, accountOverrides = {}) {
  return {
    src: endpoint('src.test'),
    dst: endpoint('dst.test'),
    options: { verifyCert: true, dryRun: false, exclude: ['Spam'], maxSizeMb: 0, retryDelayScale: 0, ...options },
    accounts: [{ src_user: 'old@src', src_pass: 'p@ss;word', dst_user: 'new@dst', dst_pass: 'secret', ...accountOverrides }],
  };
}

async function run(job, servers, signal = new AbortController().signal) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-'));
  const reporter = new Reporter(dir, job.accounts);
  const final = await runMigration({ job, reporter, signal, clientFactory: factoryFor({ 'src.test': servers.src, 'dst.test': servers.dst }) });
  reporter.finish(final);
  return { final, status: reporter.status, log: fs.readFileSync(path.join(dir, 'log.txt'), 'utf8') };
}

test('migrates mail, maps folders, preserves flags/date and skips duplicates', async () => {
  const servers = buildServers();
  const { final, status } = await run(makeJob(), servers);

  assert.equal(final, 'done');
  assert.deepEqual(
    { copied: status.totals.copied, skipped: status.totals.skipped, failed: status.totals.failed },
    { copied: 5, skipped: 1, failed: 0 },
  );
  assert.deepEqual(servers.dst.subjects('INBOX'), ['no id', 'one', 'two']);
  assert.deepEqual(servers.dst.subjects('INBOX.Sent'), ['sent one']);
  assert.deepEqual(servers.dst.subjects('INBOX.Work.2020'), ['work']);
  assert.deepEqual(servers.dst.subjects('INBOX.Café'), ['cafe']);
  assert.equal(servers.dst.folders.has('INBOX.Spam'), false);
  assert.equal(servers.dst.folders.has('Spam'), false);

  const two = servers.dst.folders.get('INBOX').msgs.find((m) => m.envelope.subject === 'two');
  assert.deepEqual([...two.flags].sort(), ['\\Answered', '\\Seen']); // \Recent is dropped
  assert.equal(two.internalDate.toISOString(), '2024-03-15T10:30:00.000Z');
});

test('running again copies nothing', async () => {
  const servers = buildServers();
  await run(makeJob(), servers);
  const { status } = await run(makeJob(), servers);

  assert.equal(status.totals.copied, 0);
  assert.equal(status.totals.failed, 0);
  assert.equal(servers.dst.folders.get('INBOX').msgs.length, 3);
});

test('dry run reports work but writes nothing', async () => {
  const servers = buildServers();
  const { final, status } = await run(makeJob({ dryRun: true }), servers);

  assert.equal(final, 'done');
  assert.equal(status.totals.copied, 5);
  assert.equal(servers.dst.folders.get('INBOX').msgs.length, 1);
  assert.equal(servers.dst.folders.has('INBOX.Work.2020'), false);
});

test('wrong destination password marks the account as error without leaking secrets', async () => {
  const servers = buildServers();
  const { final, status, log } = await run(makeJob({}, { dst_pass: 'wrong-password' }), servers);

  assert.equal(final, 'done_with_errors');
  assert.equal(status.accounts[0].state, 'error');
  assert.match(status.accounts[0].error, /Invalid credentials/);
  assert.equal(log.includes('wrong-password'), false);
  assert.equal(log.includes('p@ss;word'), false);
});

test('recovers from a dropped connection by reconnecting', async () => {
  const servers = buildServers();
  servers.src.faults.fetchOneConnectionDrops = 1;
  const { final, status, log } = await run(makeJob(), servers);

  assert.equal(final, 'done');
  assert.equal(status.totals.copied, 5);
  assert.equal(status.totals.failed, 0);
  assert.match(log, /Problema de conexão/);
  assert.equal(servers.dst.folders.get('INBOX').msgs.length, 3); // no duplicates after the retry
});

test('an abort signal stops the job and keeps it resumable', async () => {
  const servers = buildServers();
  const controller = new AbortController();
  controller.abort();
  const { final, status } = await run(makeJob(), servers, controller.signal);

  assert.equal(final, 'stopped');
  assert.equal(status.state, 'stopped');
  assert.equal(servers.dst.folders.get('INBOX').msgs.length, 1);
});

test('skips messages above the size limit', async () => {
  const servers = buildServers();
  servers.src.addMessage('INBOX', { id: '<big@test>', subject: 'big', body: 'y'.repeat(2 * 1024 * 1024) });
  const { status, log } = await run(makeJob({ maxSizeMb: 1 }), servers);

  assert.equal(servers.dst.subjects('INBOX').includes('big'), false);
  assert.match(log, /grande demais/);
  assert.equal(status.totals.copied, 5);
});

test('counts a server-refused APPEND as failed and continues', async () => {
  const servers = buildServers();
  const client = factoryFor({ 'src.test': servers.src, 'dst.test': servers.dst });
  const refusing = (ep, auth, opts) => {
    const c = client(ep, auth, opts);
    if (ep.host === 'dst.test') {
      const original = c.append.bind(c);
      c.append = async (p, s, f, d) => {
        if (s.toString().includes('Subject: work')) {
          throw Object.assign(new Error('Quota exceeded'), { responseStatus: 'NO', serverResponseCode: 'OVERQUOTA' });
        }
        return original(p, s, f, d);
      };
    }
    return c;
  };
  const job = makeJob();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-'));
  const reporter = new Reporter(dir, job.accounts);
  const final = await runMigration({ job, reporter, signal: new AbortController().signal, clientFactory: refusing });

  assert.equal(final, 'done_with_errors');
  assert.equal(reporter.status.totals.failed, 1);
  assert.equal(reporter.status.totals.copied, 4);
  assert.equal(reporter.status.accounts[0].state, 'done_with_errors');
});

test('two id-less messages with the same subject and date are both copied, and not re-copied on rerun', async () => {
  const servers = buildServers();
  servers.src.addMessage('INBOX', { id: null, subject: 'alert' });
  servers.src.addMessage('INBOX', { id: null, subject: 'alert' });
  await run(makeJob(), servers);
  assert.equal(servers.dst.subjects('INBOX').filter((s) => s === 'alert').length, 2);
  await run(makeJob(), servers);
  assert.equal(servers.dst.subjects('INBOX').filter((s) => s === 'alert').length, 2);
});

test('a folder that fails does not abort the remaining folders', async () => {
  const servers = buildServers();
  const client = factoryFor({ 'src.test': servers.src, 'dst.test': servers.dst });
  const broken = (ep, auth, opts) => {
    const c = client(ep, auth, opts);
    if (ep.host === 'src.test') {
      const original = c.getMailboxLock.bind(c);
      c.getMailboxLock = async (p, o) => {
        if (p === 'Work.2020') throw new Error('boom');
        return original(p, o);
      };
    }
    return c;
  };
  const job = makeJob();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-'));
  const reporter = new Reporter(dir, job.accounts);
  const final = await runMigration({ job, reporter, signal: new AbortController().signal, clientFactory: broken });
  assert.equal(final, 'done_with_errors');
  assert.equal(reporter.status.accounts[0].state, 'done_with_errors');
  assert.deepEqual(servers.dst.subjects('INBOX.Café'), ['cafe']);
});
