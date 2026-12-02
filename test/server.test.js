'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadConfig } = require('../src/config');
const { hashPassword } = require('../src/secure');
const { JobStore } = require('../src/store');
const { JobManager } = require('../src/runner');
const { createServer } = require('../src/server');
const { isPrivateAddress } = require('../src/validate');
const { AppLog } = require('../src/applog');
const { FakeServer, factoryFor } = require('./helpers/fake-imap');

const PASSWORD = 'correct horse';

async function startApp({ allowPrivate = true, trustProxy = false } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-srv-'));
  const base = loadConfig({
    DATA_DIR: dataDir, APP_SECRET: 'test-secret', APP_PASSWORD_HASH: hashPassword(PASSWORD),
    ALLOW_PRIVATE_HOSTS: allowPrivate ? '1' : '0', TRUST_PROXY: trustProxy ? '1' : '0',
  });
  const config = { ...base, allowedPorts: [143, 993] };
  const src = new FakeServer({ user: 'a', pass: 'b' }).addFolder('INBOX');
  src.addMessage('INBOX', { id: '<1@t>', subject: 'hello' });
  const dst = new FakeServer({ user: 'c', pass: 'd' }).addFolder('INBOX');
  const store = new JobStore(config);
  const clientFactory = factoryFor({ '127.0.0.1': src, '127.0.0.2': dst });
  const appLog = new AppLog({ dir: path.join(dataDir, 'logs') });
  const manager = new JobManager({ store, config, clientFactory, appLog });
  const server = createServer({ config, store, manager, appLog });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base_ = `http://127.0.0.1:${server.address().port}`;
  return { base: base_, server, manager, src, dst, appLog, close: () => new Promise((r) => server.close(r)) };
}

async function call(app, method, url, { body, cookie, csrf } = {}) {
  const res = await fetch(app.base + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...(csrf ? { 'X-CSRF-Token': csrf } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { res, json: await res.json().catch(() => null) };
}

async function login(app) {
  const { res, json } = await call(app, 'POST', '/api/login', { body: { password: PASSWORD } });
  assert.equal(res.status, 200);
  return { cookie: res.headers.get('set-cookie').split(';')[0], csrf: json.csrf };
}

const jobBody = () => ({
  src: { host: '127.0.0.1', port: 993, security: 'ssl' },
  dst: { host: '127.0.0.2', port: 993, security: 'ssl' },
  accounts: [{ src_user: 'a', src_pass: 'b', dst_user: 'c', dst_pass: 'd' }],
  options: { verifyCert: false, dryRun: false, exclude: '', maxSizeMb: 0 },
});

test('serves the UI with strict security headers', async () => {
  const app = await startApp();
  const res = await fetch(`${app.base}/`);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /InPractice Mail Migrator/);
  assert.match(res.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal((await fetch(`${app.base}/package.json`)).status, 404);
  await app.close();
});

test('API requires authentication, rejects bad passwords and accepts the right one', async () => {
  const app = await startApp();
  assert.equal((await call(app, 'GET', '/api/jobs')).res.status, 401);
  assert.equal((await call(app, 'POST', '/api/login', { body: { password: 'nope' } })).res.status, 401);
  const session = await login(app);
  assert.equal((await call(app, 'GET', '/api/jobs', session)).res.status, 200);
  await app.close();
});

test('state-changing requests need the CSRF token', async () => {
  const app = await startApp();
  const { cookie } = await login(app);
  const { res } = await call(app, 'POST', '/api/jobs', { cookie, body: jobBody() });
  assert.equal(res.status, 403);
  await app.close();
});

test('creates a job, runs it to completion and scrubs credentials', async () => {
  const app = await startApp();
  const session = await login(app);
  const created = await call(app, 'POST', '/api/jobs', { ...session, body: jobBody() });
  assert.equal(created.res.status, 200);
  const { id } = created.json;

  await app.manager.live.get(id)?.promise;
  const { json } = await call(app, 'GET', `/api/jobs/${id}`, session);
  assert.equal(json.status.state, 'done');
  assert.equal(json.status.totals.copied, 1);
  assert.deepEqual(app.dst.subjects('INBOX'), ['hello']);
  assert.equal(json.status.canResume, false);

  const jobFile = fs.readFileSync(path.join(app.manager.store.dir(id), 'job.json'), 'utf8');
  assert.equal(jobFile.includes('"secrets":null'), true);
  assert.equal(jobFile.includes('"b"'), false);

  const listed = await call(app, 'GET', '/api/jobs', session);
  assert.equal(listed.json.jobs.length, 1);
  assert.equal((await call(app, 'DELETE', `/api/jobs/${id}`, session)).res.status, 200);
  assert.equal((await call(app, 'GET', `/api/jobs/${id}`, session)).res.status, 404);
  await app.close();
});

test('credentials are encrypted at rest while the job can still be resumed', async () => {
  const app = await startApp();
  const session = await login(app);
  const id = app.manager.store.create({
    src: { host: '127.0.0.1', port: 993, security: 'ssl' }, dst: { host: '127.0.0.2', port: 993, security: 'ssl' },
    options: { verifyCert: false, dryRun: false, exclude: [], maxSizeMb: 0 },
    accounts: [{ src_user: 'a', src_pass: 'super-secret-src', dst_user: 'c', dst_pass: 'super-secret-dst' }],
  });
  const raw = fs.readFileSync(path.join(app.manager.store.dir(id), 'job.json'), 'utf8');
  assert.equal(raw.includes('super-secret'), false);
  assert.equal(app.manager.store.loadJob(id).accounts[0].src_pass, 'super-secret-src');
  const { json } = await call(app, 'GET', `/api/jobs/${id}`, session);
  assert.equal(json.status.canResume, false); // not stalled yet: still fresh/queued
  await app.close();
});

test('rejects private hosts, bad ports and malformed input', async () => {
  const app = await startApp({ allowPrivate: false });
  const session = await login(app);
  const post = (body) => call(app, 'POST', '/api/jobs', { ...session, body });

  assert.equal((await post(jobBody())).res.status, 422); // 127.x is private
  const badPort = jobBody();
  badPort.src.host = '8.8.8.8';
  badPort.dst.host = '8.8.4.4';
  badPort.src.port = 22;
  assert.equal((await post(badPort)).res.status, 422);
  assert.equal((await post({})).res.status, 422);
  assert.equal((await post({ ...jobBody(), accounts: [] })).res.status, 422);
  await app.close();
});

test('isPrivateAddress covers loopback, RFC1918, link-local and mapped IPv6', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '::1', 'fe80::1', '::ffff:10.0.0.1']) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) assert.equal(isPrivateAddress(ip), false, ip);
});

const testBody = (over = {}) => ({
  endpoint: { host: '127.0.0.1', port: 993, security: 'ssl' }, user: 'a', pass: 'b', verifyCert: false, ...over,
});

test('test-connection logs in read-only and reports the folder count', async () => {
  const app = await startApp();
  const session = await login(app);
  const { res, json } = await call(app, 'POST', '/api/test-connection', { ...session, body: testBody() });
  assert.equal(res.status, 200);
  assert.deepEqual({ ok: json.ok, folders: json.folders, names: json.names }, { ok: true, folders: 1, names: ['INBOX'] });
  await app.close();
});

test('test-connection reports refused credentials without echoing them', async () => {
  const app = await startApp();
  const session = await login(app);
  const { res, json } = await call(app, 'POST', '/api/test-connection', { ...session, body: testBody({ pass: 'secret-wrong' }) });
  assert.equal(res.status, 422);
  assert.match(json.error, /recusados/);
  assert.equal(JSON.stringify(json).includes('secret-wrong'), false);
  await app.close();
});

test('test-connection needs a session, rejects private hosts and insecure mode without confirmation', async () => {
  const app = await startApp();
  assert.equal((await call(app, 'POST', '/api/test-connection', { body: testBody() })).res.status, 401);
  const session = await login(app);
  const insecure = testBody({ endpoint: { host: '127.0.0.1', port: 143, security: 'none' } });
  assert.equal((await call(app, 'POST', '/api/test-connection', { ...session, body: insecure })).res.status, 422);
  await app.close();

  const strict = await startApp({ allowPrivate: false });
  const strictSession = await login(strict);
  const blocked = await call(strict, 'POST', '/api/test-connection', { ...strictSession, body: testBody() });
  assert.equal(blocked.res.status, 422);
  assert.match(blocked.json.error, /rede privada/);
  await strict.close();
});

test('with TRUST_PROXY the login lock follows the last X-Forwarded-For entry, not a spoofed first one', async () => {
  const app = await startApp({ trustProxy: true });
  const attempt = async (spoof) => (await fetch(`${app.base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `${spoof}, 203.0.113.9` },
    body: JSON.stringify({ password: 'wrong' }),
  })).status;
  for (let i = 0; i < 5; i += 1) assert.equal(await attempt(`10.0.0.${i}`), 401);
  assert.equal(await attempt('10.0.0.99'), 429); // locked despite a brand-new spoofed first entry
  const ok = await fetch(`${app.base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.0.200, 203.0.113.9' },
    body: JSON.stringify({ password: PASSWORD }),
  });
  assert.equal(ok.status, 429);
  await app.close();
});

test('the report and the full log download as attachments and need a session', async () => {
  const app = await startApp();
  const session = await login(app);
  const { json } = await call(app, 'POST', '/api/jobs', { ...session, body: jobBody() });
  await app.manager.live.get(json.id)?.promise;
  for (const [action, type] of [['report', 'text/csv'], ['detail', 'text/csv'], ['log', 'text/plain']]) {
    const res = await fetch(`${app.base}/api/jobs/${json.id}/${action}`, { headers: { Cookie: session.cookie } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), new RegExp(type));
    assert.match(res.headers.get('content-disposition'), /attachment/);
  }
  assert.equal((await fetch(`${app.base}/api/jobs/${json.id}/report`)).status, 401);
  await app.close();
});

test('the diagnostics download needs a session and is a valid NDJSON attachment', async () => {
  const app = await startApp();
  assert.equal((await fetch(`${app.base}/api/diagnostics`)).status, 401);
  const session = await login(app);
  const res = await fetch(`${app.base}/api/diagnostics?days=3`, { headers: { Cookie: session.cookie } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition'), /attachment; filename="diagnostico-\d{8}-\d{4}\.jsonl"/);
  const records = (await res.text()).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(records[0].type, 'meta');
  assert.equal(records[0].windowDays, 3);
  await app.close();
});

test('failed logins and bad requests are logged with masked IPs and normalised routes', async () => {
  const app = await startApp();
  await call(app, 'POST', '/api/login', { body: { password: 'wrong' } });
  const session = await login(app);
  await call(app, 'GET', '/api/jobs/aaaaaaaaaaaaaaaa', session); // unknown job -> 404
  const logged = app.appLog.readRecent().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const failed = logged.find((e) => e.event === 'auth.failed');
  assert.equal(failed.ip, '127.0.0.x');
  assert.ok(logged.some((e) => e.event === 'auth.login'));
  const notFound = logged.find((e) => e.event === 'http.request' && e.status === 404);
  assert.equal(notFound.route, '/api/jobs/:id');
  assert.equal(JSON.stringify(logged).includes('wrong'), false); // the attempted password is never recorded
  await app.close();
});

test('browser errors are logged for a session and rate limited', async () => {
  const app = await startApp();
  const session = await login(app);
  assert.equal((await call(app, 'POST', '/api/client-log', { body: { message: 'x' } })).res.status, 401);
  for (let i = 0; i < 25; i += 1) {
    await call(app, 'POST', '/api/client-log', { ...session, body: { message: `TypeError ${i}`, source: 'client.js', line: i, stack: 'at f' } });
  }
  const errors = app.appLog.readRecent().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.event === 'client.error');
  assert.equal(errors.length, 20);
  assert.equal(errors[0].message, 'TypeError 0');
  await app.close();
});
