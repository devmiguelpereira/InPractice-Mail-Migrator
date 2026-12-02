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
const { Settings } = require('../src/settings');
const { Scheduler } = require('../src/scheduler');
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
  const settings = new Settings({ file: path.join(dataDir, 'settings.json'), config, onChange: (k, c) => appLog.configure({ level: c.logLevel }) });
  const scheduler = new Scheduler({ file: path.join(dataDir, 'schedules.json'), store, manager, appLog });
  manager.isProtected = (id) => scheduler.protects(id);
  const server = createServer({ config, store, manager, appLog, scheduler, settings });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base_ = `http://127.0.0.1:${server.address().port}`;
  return { base: base_, server, manager, src, dst, appLog, scheduler, settings, store, config, close: () => new Promise((r) => server.close(r)) };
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

const future = (hours) => new Date(Date.now() + hours * 3600 * 1000).toISOString();

test('the overview summarises jobs, capacity and recent activity, and needs a session', async () => {
  const app = await startApp();
  assert.equal((await call(app, 'GET', '/api/overview')).res.status, 401);
  const session = await login(app);
  const { json } = await call(app, 'POST', '/api/jobs', { ...session, body: jobBody() });
  await app.manager.live.get(json.id)?.promise;
  const { res, json: body } = await call(app, 'GET', '/api/overview', session);
  assert.equal(res.status, 200);
  const o = body.overview;
  assert.deepEqual([o.counts.total, o.counts.done, o.totals.copied, o.successRate], [1, 1, 1, 100]);
  assert.equal(o.recent[0].id, json.id);
  assert.deepEqual([o.capacity.max, o.daily.length], [2, 14]);
  assert.ok(o.process.uptimeS >= 0 && o.alerts.error >= 0);
  await app.close();
});

test('a job created with a schedule waits for its time, keeps its credentials and is managed from the schedules API', async () => {
  const app = await startApp();
  assert.equal((await call(app, 'GET', '/api/schedules')).res.status, 401);
  const session = await login(app);
  const created = await call(app, 'POST', '/api/jobs', { ...session, body: { ...jobBody(), schedule: { runAt: future(2), repeatHours: 24 } } });
  assert.equal(created.res.status, 200);
  const { id, scheduleId } = created.json;
  assert.ok(scheduleId);
  assert.equal(app.store.hasCredentials(id), true); // keepCredentials is forced for scheduled jobs
  assert.equal(app.manager.isLive(id), false);
  const listed = (await call(app, 'GET', '/api/schedules', session)).json.schedules;
  assert.deepEqual([listed[0].state, listed[0].jobState, listed[0].repeatHours], ['waiting', 'scheduled', 24]);
  assert.equal((await call(app, 'GET', '/api/jobs', session)).json.jobs[0].state, 'scheduled');

  const paused = await call(app, 'PATCH', `/api/schedules/${scheduleId}`, { ...session, body: { enabled: false } });
  assert.equal(paused.json.schedule.state, 'paused');
  const ran = await call(app, 'POST', `/api/schedules/${scheduleId}/run`, { ...session, body: {} });
  assert.equal(ran.res.status, 200);
  await app.manager.live.get(id)?.promise;
  assert.equal(app.store.status(id, false).state, 'done');

  assert.equal((await call(app, 'DELETE', `/api/jobs/${id}`, { ...session, body: {} })).res.status, 200);
  assert.equal((await call(app, 'GET', '/api/schedules', session)).json.schedules.length, 0); // removed with its job
  await app.close();
});

test('a schedule whose time has already come starts the job at once; an invalid one leaves nothing behind', async () => {
  const app = await startApp();
  const session = await login(app);
  const now = await call(app, 'POST', '/api/jobs', { ...session, body: { ...jobBody(), schedule: { runAt: new Date(Date.now() - 1000).toISOString() } } });
  assert.equal(now.res.status, 200);
  await app.manager.live.get(now.json.id)?.promise;
  assert.equal(app.store.status(now.json.id, false).state, 'done');
  assert.equal(app.scheduler.list()[0].state, 'finished');

  const bad = await call(app, 'POST', '/api/jobs', { ...session, body: { ...jobBody(), schedule: { runAt: 'amanhã' } } });
  assert.equal(bad.res.status, 422);
  assert.equal(app.store.list(() => false).length, 1); // only the first job exists
  await app.close();
});

test('the server log API filters by level and text, clamps the limit and needs a session', async () => {
  const app = await startApp();
  assert.equal((await call(app, 'GET', '/api/logs')).res.status, 401);
  await call(app, 'POST', '/api/login', { body: { password: 'wrong' } });
  const session = await login(app);
  const warn = (await call(app, 'GET', '/api/logs?level=warn', session)).json.entries;
  assert.ok(warn.length > 0 && warn.every((e) => e.level === 'warn' || e.level === 'error'));
  assert.ok(warn.some((e) => e.event === 'auth.failed'));
  const text = (await call(app, 'GET', '/api/logs?q=auth.login', session)).json.entries;
  assert.ok(text.length > 0 && text.every((e) => e.event === 'auth.login'));
  assert.ok((await call(app, 'GET', '/api/logs?limit=1', session)).json.entries.length <= 1);
  assert.equal((await call(app, 'GET', '/api/logs?level=loud', session)).res.status, 422);
  await app.close();
});

test('settings can be read and changed at runtime, are validated and need the CSRF token', async () => {
  const app = await startApp();
  assert.equal((await call(app, 'GET', '/api/settings')).res.status, 401);
  const session = await login(app);
  const before = (await call(app, 'GET', '/api/settings', session)).json;
  assert.equal(before.values.maxConcurrentJobs, 2);
  assert.ok(before.rules.maxConcurrentJobs.max >= 2);

  assert.equal((await call(app, 'PUT', '/api/settings', { cookie: session.cookie, body: { maxConcurrentJobs: 3 } })).res.status, 403);
  const saved = await call(app, 'PUT', '/api/settings', { ...session, body: { maxConcurrentJobs: 3, logLevel: 'warn' } });
  assert.equal(saved.res.status, 200);
  assert.deepEqual(saved.json.changed.sort(), ['logLevel', 'maxConcurrentJobs']);
  assert.equal(app.config.maxConcurrentJobs, 3); // the running manager reads the same object
  assert.equal(app.appLog.threshold, 30); // warn
  assert.equal((await call(app, 'PUT', '/api/settings', { ...session, body: { maxConcurrentJobs: 99 } })).res.status, 422);
  await app.close();
});

test('/health answers without a session and reveals nothing beyond liveness', async () => {
  const app = await startApp();
  const res = await fetch(`${app.base}/health`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(Object.keys(body).sort(), ['ok', 'uptimeS']);
  await app.close();
});

test('the job list can be limited to active jobs and the job detail carries verification and failures', async () => {
  const app = await startApp();
  const session = await login(app);
  const { json } = await call(app, 'POST', '/api/jobs', { ...session, body: jobBody() });
  await app.manager.live.get(json.id)?.promise;
  assert.deepEqual((await call(app, 'GET', '/api/jobs?active=1', session)).json.jobs, []);
  assert.equal((await call(app, 'GET', '/api/jobs', session)).json.jobs.length, 1);
  const detail = (await call(app, 'GET', `/api/jobs/${json.id}?detail=1`, session)).json;
  assert.ok(Array.isArray(detail.verification) && detail.verification.length >= 1);
  assert.deepEqual(detail.failures, []);
  assert.equal((await call(app, 'GET', `/api/jobs/${json.id}`, session)).json.verification, undefined);
  await app.close();
});

test('every script, stylesheet and image the page references is served, the old monolith is gone', async () => {
  const app = await startApp();
  const html = await (await fetch(`${app.base}/`)).text();
  const assets = [...html.matchAll(/(?:src|href|srcset)="([^"#]+\.(?:js|css|svg))"/g)].map((m) => m[1]);
  for (const expected of ['csv.js', 'js/core.js', 'js/main.js', 'js/jobs.js', 'js/scheduler.js', 'js/logs.js', 'js/settings.js', 'js/dashboard.js', 'js/new.js', 'style.css']) {
    assert.ok(assets.includes(expected), `index.html must load ${expected}`);
  }
  for (const asset of new Set(assets)) {
    const res = await fetch(`${app.base}/${asset}`);
    assert.equal(res.status, 200, asset);
  }
  assert.equal((await fetch(`${app.base}/client.js`)).status, 404);
  await app.close();
});

test('the browser code has no syntax errors and every page registers itself with the router', () => {
  const vm = require('node:vm');
  const dir = path.join(__dirname, '..', 'public', 'js');
  const names = fs.readdirSync(dir).filter((f) => f.endsWith('.js'));
  assert.ok(names.length >= 8);
  names.forEach((name) => assert.doesNotThrow(() => new vm.Script(fs.readFileSync(path.join(dir, name), 'utf8'), { filename: name }), name));
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const main = fs.readFileSync(path.join(dir, 'main.js'), 'utf8');
  const views = [...html.matchAll(/data-view="([a-z]+)"/g)].map((m) => m[1]);
  const registered = names.flatMap((name) => [...fs.readFileSync(path.join(dir, name), 'utf8').matchAll(/Views\.([a-z]+) = /g)].map((m) => m[1]));
  // every routed page except the static form must have a module behind it
  views.filter((v) => v !== 'nova').forEach((view) => assert.ok(registered.includes(view), `no module registers Views.${view}`));
  views.forEach((view) => assert.ok(main.includes(`view: '${view}'`), `main.js has no route for ${view}`));
});

test('a login body that is not an object is a 400, never an unhandled 500', async () => {
  const app = await startApp();
  for (const raw of ['null', '5', '"x"', '[]']) {
    const res = await fetch(`${app.base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: raw });
    assert.equal(res.status, 400, raw);
  }
  const noPassword = await fetch(`${app.base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(noPassword.status, 400);
  const logged = app.appLog.readRecent().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(logged.some((e) => e.event === 'http.unhandled'), false);
  await app.close();
});

test('the unauthenticated login accepts only a tiny body', async () => {
  const app = await startApp();
  const big = JSON.stringify({ password: 'x'.repeat(5000) });
  const res = await fetch(`${app.base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: big });
  assert.equal(res.status, 413);
  await app.close();
});

test('probing unknown paths cannot flood the log: the excess is counted, not written', async () => {
  const app = await startApp();
  for (let i = 0; i < 45; i += 1) await fetch(`${app.base}/nope-${i}`);
  const logged = app.appLog.readRecent().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(logged.filter((e) => e.event === 'http.request' && e.status === 404).length, 30);
  await app.close();
});

test('HSTS is sent on HTTPS responses behind a trusted proxy and not on plain HTTP', async () => {
  const secure = await startApp({ trustProxy: true });
  const https = await fetch(`${secure.base}/health`, { headers: { 'X-Forwarded-Proto': 'https' } });
  assert.match(https.headers.get('strict-transport-security'), /max-age=\d+/);
  assert.equal((await fetch(`${secure.base}/health`)).headers.get('strict-transport-security'), null);
  await secure.close();
});

test('scheduling an existing job through the API keeps its credentials for later runs', async () => {
  const app = await startApp();
  const session = await login(app);
  const id = app.store.create({ ...jobBody(), options: { verifyCert: false, dryRun: false, exclude: [], maxSizeMb: 0, keepCredentials: false } });
  const created = await call(app, 'POST', '/api/schedules', { ...session, body: { jobId: id, runAt: future(5), repeatHours: 12 } });
  assert.equal(created.res.status, 200);
  assert.equal(app.store.loadJob(id).options.keepCredentials, true);
  await app.close();
});

test('settings cannot be pushed past the safe maxima', async () => {
  const app = await startApp();
  const session = await login(app);
  for (const patch of [{ maxConcurrentJobs: 6 }, { logRetentionDays: 31 }, { logMaxMbPerDay: 101 }, { sessionTtlHours: 25 }, { credentialsTtlHours: 169 }]) {
    assert.equal((await call(app, 'PUT', '/api/settings', { ...session, body: patch })).res.status, 422, JSON.stringify(patch));
  }
  await app.close();
});
