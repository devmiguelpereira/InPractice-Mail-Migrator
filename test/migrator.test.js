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
  assert.match(log, /Problema de ligação/);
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
  assert.match(log, /demasiado grande/);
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

function withDestinationAppend(handler) {
  const client = factoryFor.apply(null, [handler.servers]);
  return (ep, auth, opts) => {
    const c = client(ep, auth, opts);
    if (ep.host === 'dst.test') {
      const original = c.append.bind(c);
      c.append = async (p, s, f, d) => handler.append(original, p, s, f, d);
    }
    return c;
  };
}

async function runWith(job, clientFactory) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-'));
  const reporter = new Reporter(dir, job.accounts);
  const final = await runMigration({ job, reporter, signal: new AbortController().signal, clientFactory });
  const lines = (name) => fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { final, status: reporter.status, log: fs.readFileSync(path.join(dir, 'log.txt'), 'utf8'), lines };
}

test('every copied folder is verified against the destination', async () => {
  const { final, status, log } = await run(makeJob(), buildServers());
  assert.equal(final, 'done');
  assert.equal(status.totals.missing, 0);
  assert.match(log, /Verificação INBOX: origem 3, destino 3, correspondem 3/);
});

test('a destination that accepts APPEND but loses the message is caught by the verification', async () => {
  const servers = buildServers();
  const factory = withDestinationAppend({
    servers: { 'src.test': servers.src, 'dst.test': servers.dst },
    append: async (original, p, s, f, d) => (s.toString().includes('Subject: work') ? { uid: 1 } : original(p, s, f, d)),
  });
  const { final, status, lines } = await runWith(makeJob(), factory);
  assert.equal(final, 'done_with_errors');
  assert.equal(status.totals.failed, 0);
  assert.equal(status.totals.missing, 1);
  assert.equal(status.accounts[0].state, 'done_with_errors');
  const work = lines('verification.jsonl').find((v) => v.folder === 'Work.2020');
  assert.deepEqual({ missing: work.missing, unexplained: work.unexplained, uids: work.missingUids.length }, { missing: 1, unexplained: 1, uids: 1 });
});

test('a refused message is listed with its reason and not counted a second time as missing', async () => {
  const servers = buildServers();
  const factory = withDestinationAppend({
    servers: { 'src.test': servers.src, 'dst.test': servers.dst },
    append: async (original, p, s, f, d) => {
      if (s.toString().includes('Subject: work')) throw Object.assign(new Error('Quota exceeded'), { responseStatus: 'NO', serverResponseCode: 'OVERQUOTA' });
      return original(p, s, f, d);
    },
  });
  const { final, status, lines } = await runWith(makeJob(), factory);
  assert.equal(final, 'done_with_errors');
  assert.equal(status.totals.failed, 1);
  assert.equal(status.totals.missing, 0);
  const [failure] = lines('failures.jsonl');
  assert.equal(failure.folder, 'Work.2020');
  assert.match(failure.reason, /Quota exceeded|OVERQUOTA/);
  assert.equal(failure.account.includes('old@src'), true);
});

test('a dry run does not verify anything', async () => {
  const { log, status } = await run(makeJob({ dryRun: true }), buildServers());
  assert.equal(log.includes('Verificação'), false);
  assert.equal(status.totals.missing, 0);
});

test('a dry run downloads no message bodies and still reports the volume', async () => {
  const servers = buildServers();
  const client = factoryFor({ 'src.test': servers.src, 'dst.test': servers.dst });
  const guarded = (ep, auth, opts) => {
    const c = client(ep, auth, opts);
    if (ep.host === 'src.test') c.fetchOne = async () => { throw new Error('a dry run must not download'); };
    return c;
  };
  const { final, status } = await runWith(makeJob({ dryRun: true }), guarded);
  assert.equal(final, 'done');
  assert.equal(status.totals.copied, 5);
  assert.equal(status.totals.failed, 0);
  assert.ok(status.totals.bytes > 0);
});

test('the next message is downloaded while the current one is still being appended', async () => {
  const servers = buildServers();
  const events = [];
  const client = factoryFor({ 'src.test': servers.src, 'dst.test': servers.dst });
  const traced = (ep, auth, opts) => {
    const c = client(ep, auth, opts);
    if (ep.host === 'src.test') {
      const original = c.fetchOne.bind(c);
      c.fetchOne = async (uid, ...rest) => { events.push(`fetch:${uid}`); return original(uid, ...rest); };
    } else {
      const original = c.append.bind(c);
      c.append = async (...args) => {
        events.push('append:start');
        await new Promise((resolve) => setTimeout(resolve, 30));
        const result = await original(...args);
        events.push('append:end');
        return result;
      };
    }
    return c;
  };
  const { final, status } = await runWith(makeJob(), traced);
  assert.equal(final, 'done');
  assert.equal(status.totals.copied, 5);
  assert.equal(servers.dst.subjects('INBOX').length, 3); // no duplicates, nothing lost
  // INBOX has two pending messages (uids 2 and 3): uid 3 must be requested before the first append ends
  assert.ok(events.indexOf('fetch:3') < events.indexOf('append:end'), events.join(','));
});

test('the date window copies only messages that arrived inside it, and verification agrees', async () => {
  const servers = buildServers();
  servers.src.addMessage('INBOX', { id: '<old@t>', subject: 'old', date: new Date('2020-01-10T12:00:00Z') });
  servers.src.addMessage('INBOX', { id: '<edge@t>', subject: 'edge', date: new Date('2024-12-31T23:30:00Z') });
  servers.src.addMessage('INBOX', { id: '<new@t>', subject: 'new', date: new Date('2025-01-01T00:00:00Z') });
  const { final, status, log } = await run(makeJob({ since: '2024-01-01', until: '2024-12-31' }), servers);
  assert.equal(final, 'done');
  const inbox = servers.dst.subjects('INBOX');
  assert.deepEqual(inbox, ['edge', 'no id', 'one', 'two']); // 'old' and 'new' are outside the window; 31 Dec is inclusive
  assert.equal(status.totals.missing, 0);
  assert.match(log, /filtro de datas aplicado \(4 de 6 mensagens\)/);
});

test('a manual folder rule sends the folder to the chosen destination, creating it', async () => {
  const servers = buildServers();
  const { final, status } = await run(makeJob({ folderMap: [{ from: 'Café', to: 'Cafes/Pequenos' }] }), servers);
  assert.equal(final, 'done');
  assert.deepEqual(servers.dst.subjects('INBOX.Cafes.Pequenos'), ['cafe']);
  assert.equal(servers.dst.folders.has('INBOX.Café'), false);
  assert.equal(status.totals.missing, 0); // verification follows the mapped destination
});

test('a connection that drops mid-folder is retried without counting the same mail twice', async () => {
  const servers = buildServers();
  const client = factoryFor({ 'src.test': servers.src, 'dst.test': servers.dst });
  let fetchCalls = 0;
  const flaky = (ep, auth, opts) => {
    const c = client(ep, auth, opts);
    if (ep.host === 'src.test') {
      const original = c.fetchOne.bind(c);
      c.fetchOne = async (...args) => {
        fetchCalls += 1;
        if (fetchCalls === 2) throw Object.assign(new Error('Connection reset'), { code: 'ECONNRESET' }); // after one message was copied
        return original(...args);
      };
    }
    return c;
  };
  const { final, status, log } = await runWith(makeJob(), flaky);
  assert.equal(final, 'done');
  assert.match(log, /Problema de ligação/);
  assert.equal(servers.dst.subjects('INBOX').length, 3); // nothing lost, nothing duplicated
  assert.deepEqual(
    { copied: status.totals.copied, skipped: status.totals.skipped, failed: status.totals.failed, missing: status.totals.missing },
    { copied: 5, skipped: 1, failed: 0, missing: 0 }, // the one message copied before the drop is not also "skipped"
  );
});
