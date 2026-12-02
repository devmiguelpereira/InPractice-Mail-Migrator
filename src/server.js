'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { verifyPassword, randomToken, safeEqual } = require('./secure');
const { validateJobInput, validateTestInput } = require('./validate');
const { testConnection } = require('./connection-test');
const { buildReport, buildDetailReport } = require('./report');
const { defaultClientFactory } = require('./migrator');
const { HttpError } = require('./errors');
const { NOOP_LOG, maskIp } = require('./applog');
const { buildDiagnostics, DEFAULT_DAYS } = require('./diagnostics');
const { createOpsRoutes } = require('./api-ops');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/csv.js': ['csv.js', 'text/javascript; charset=utf-8'],
  ...Object.fromEntries(['core', 'new', 'dashboard', 'jobs', 'scheduler', 'logs', 'settings', 'main']
    .map((name) => [`/js/${name}.js`, [`js/${name}.js`, 'text/javascript; charset=utf-8']])),
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/logo-blue.svg': ['logo-blue.svg', 'image/svg+xml'],
  '/logo-green.svg': ['logo-green.svg', 'image/svg+xml'],
  '/fonts/sora-latin.woff2': ['fonts/sora-latin.woff2', 'font/woff2'],
  '/fonts/sora-latin-ext.woff2': ['fonts/sora-latin-ext.woff2', 'font/woff2'],
};
const BODY_LIMIT = 2 * 1024 * 1024;
const LOGIN_BODY_LIMIT = 4 * 1024; // the only unauthenticated body: keep it tiny
const SESSION_ABSOLUTE_MS = 24 * 3600 * 1000; // sliding expiry never extends a session past this
const SWEEP_INTERVAL_MS = 10 * 60 * 1000;
const HSTS = 'max-age=15552000';
const NOISE_WINDOW_MS = 60 * 1000;
const NOISE_PER_WINDOW = 30;
const NOISE_STATUSES = [401, 404, 405];
const LOGIN_MAX_FAILS = 5;
const LOGIN_LOCK_MS = 15 * 60 * 1000;
const LOGIN_DELAY_MS = 700;
const MAX_CONCURRENT_TESTS = 4;
const SLOW_REQUEST_MS = 1000;
const CLIENT_LOG_MAX = 20; // browser error reports accepted per session per window
const CLIENT_LOG_WINDOW_MS = 10 * 60 * 1000;
const MAX_DIAGNOSTIC_DAYS = 30;
const JOB_ID_IN_PATH = /[a-f0-9]{16}/g;
const ACTIVE_STATES = ['running', 'queued'];
const MAX_DETAIL_FOLDERS = 300;
const MAX_DETAIL_FAILURES = 100;
// Polled by the pages every few seconds: logged only when slow or failing.
const ROUTINE_ROUTES = ['/api/jobs', '/api/session', '/api/overview', '/api/schedules', '/api/logs', '/health'];
const JOB_PATH = /^\/api\/jobs\/([a-f0-9]{16})(?:\/(stop|resume|report|detail|log))?$/;

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex, nofollow',
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function sendDownload(res, type, filename, text) {
  const body = Buffer.from(text, 'utf8');
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': body.length,
    'Content-Disposition': `attachment; filename="${filename}"`,
  });
  res.end(body);
}

function readTextOrEmpty(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/**
 * Reads a JSON object from the request. Past `limit` the rest of the upload is discarded (not destroyed), so the
 * 413 can still be delivered; the caller closes the connection afterwards.
 */
function readJsonBody(req, limit = BODY_LIMIT) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (chunk) => {
      if (tooBig) return;
      size += chunk.length;
      if (size > limit) {
        tooBig = true;
        chunks.length = 0;
        reject(new HttpError(413, 'Pedido demasiado grande'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', reject);
    req.on('end', () => {
      if (tooBig) return;
      if (size === 0) {
        resolve({});
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        reject(new HttpError(400, 'JSON inválido'));
        return;
      }
      // every route reads fields from the body, so anything but an object (null, 5, "x", [..]) is refused here
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) reject(new HttpError(400, 'JSON inválido'));
      else resolve(parsed);
    });
  });
}

function parseCookies(header) {
  return Object.fromEntries(String(header || '').split(';').map((p) => p.trim().split(/=(.*)/s)).filter((p) => p[0]));
}

function createServer({ config, store, manager, appLog = NOOP_LOG, scheduler = null, settings = null }) {
  const ops = createOpsRoutes({ config, store, manager, scheduler, settings, appLog, io: { sendJson, readJsonBody } });
  const sessions = new Map();
  const loginFails = new Map();

  // Expired sessions and old lock records are never revisited by their owners, so drop them periodically.
  setInterval(() => {
    const now = Date.now();
    for (const [token, s] of sessions) if (s.expires < now || now - s.created > SESSION_ABSOLUTE_MS) sessions.delete(token);
    for (const [ip, rec] of loginFails) if (now - rec.last > LOGIN_LOCK_MS) loginFails.delete(ip);
  }, SWEEP_INTERVAL_MS).unref();

  // Probing without a session (404/401/405) could fill the daily log and push real events out: cap it per minute.
  const noise = { windowStart: 0, count: 0, dropped: 0 };
  function allowNoise() {
    const now = Date.now();
    if (now - noise.windowStart > NOISE_WINDOW_MS) {
      if (noise.dropped > 0) appLog.warn('http.noise_dropped', { count: noise.dropped });
      Object.assign(noise, { windowStart: now, count: 0, dropped: 0 });
    }
    noise.count += 1;
    if (noise.count <= NOISE_PER_WINDOW) return true;
    noise.dropped += 1;
    return false;
  }

  // The proxy appends the real client IP to the END of X-Forwarded-For; earlier entries are client-supplied
  // and can be rotated freely to dodge the login lock, so only the last one is trusted.
  const clientIp = (req) => (config.trustProxy && req.headers['x-forwarded-for']
    ? String(req.headers['x-forwarded-for']).split(',').pop().trim()
    : req.socket.remoteAddress) || '?';

  const isHttps = (req) => Boolean(req.socket.encrypted) || (config.trustProxy && req.headers['x-forwarded-proto'] === 'https');

  function sessionOf(req) {
    const token = parseCookies(req.headers.cookie).mmsid;
    const session = token && sessions.get(token);
    if (!session) return null;
    if (session.expires < Date.now() || Date.now() - session.created > SESSION_ABSOLUTE_MS) {
      sessions.delete(token);
      return null;
    }
    session.expires = Date.now() + config.sessionTtlMs;
    return { token, ...session };
  }

  function isLocked(ip) {
    const rec = loginFails.get(ip);
    return Boolean(rec && rec.count >= LOGIN_MAX_FAILS && Date.now() - rec.last < LOGIN_LOCK_MS);
  }

  function recordLogin(ip, ok) {
    if (ok) {
      loginFails.delete(ip);
      return;
    }
    const rec = loginFails.get(ip);
    const fresh = rec && Date.now() - rec.last < LOGIN_LOCK_MS;
    loginFails.set(ip, { count: fresh ? rec.count + 1 : 1, last: Date.now() });
  }

  async function login(req, res) {
    const ip = clientIp(req);
    const body = await readJsonBody(req, LOGIN_BODY_LIMIT);
    if (typeof body.password !== 'string') throw new HttpError(400, 'Palavra-passe em falta');
    if (!config.passwordHash) {
      appLog.error('auth.unconfigured');
      throw new HttpError(503, 'Acesso não configurado no servidor (APP_PASSWORD_HASH em falta)');
    }
    const locked = isLocked(ip);
    const ok = !locked && verifyPassword(body.password, config.passwordHash);
    if (!locked) recordLogin(ip, ok); // attempts while locked must not extend the lock
    if (!ok) {
      appLog.warn(locked ? 'auth.locked' : 'auth.failed', { ip: maskIp(ip) });
      await new Promise((resolve) => setTimeout(resolve, LOGIN_DELAY_MS));
      throw new HttpError(locked ? 429 : 401, locked ? 'Demasiadas tentativas; acesso temporariamente bloqueado' : 'Palavra-passe incorreta');
    }
    const token = randomToken();
    const csrf = randomToken();
    sessions.set(token, { csrf, created: Date.now(), expires: Date.now() + config.sessionTtlMs });
    appLog.info('auth.login', { ip: maskIp(ip) });
    const cookie = `mmsid=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${config.sessionTtlMs / 1000}${isHttps(req) ? '; Secure' : ''}`;
    res.setHeader('Set-Cookie', cookie);
    sendJson(res, 200, { ok: true, csrf });
  }

  function assertSameOrigin(req) {
    const origin = req.headers.origin;
    if (origin && new URL(origin).host !== req.headers.host) throw new HttpError(403, 'Origem não permitida');
  }

  /** A job created with `schedule` waits for the scheduler; it keeps its credentials until it has run. */
  function scheduleJob(id, schedule) {
    try {
      const created = scheduler.create({ jobId: id, ...schedule });
      scheduler.tick(); // a start time that is already due begins immediately
      return created;
    } catch (err) {
      store.delete(id);
      throw err;
    }
  }

  async function createJob(req, res) {
    const body = await readJsonBody(req);
    const input = await validateJobInput(body, config);
    const raw = body.schedule && typeof body.schedule === 'object' ? body.schedule : null;
    if (raw && !scheduler) throw new HttpError(422, 'Agendamento indisponível');
    if (raw) input.options.keepCredentials = true; // the passwords are needed again when the schedule fires
    const id = store.create(input, { scheduled: Boolean(raw) });
    if (raw) {
      const created = scheduleJob(id, { runAt: raw.runAt, repeatHours: raw.repeatHours ?? null, until: raw.until || null });
      return sendJson(res, 200, { ok: true, id, scheduleId: created.id });
    }
    try {
      manager.start(id);
    } catch (err) {
      store.delete(id);
      throw err;
    }
    return sendJson(res, 200, { ok: true, id });
  }

  let activeTests = 0;

  async function testConnectionRoute(req, res) {
    const input = await validateTestInput(await readJsonBody(req), config);
    if (activeTests >= MAX_CONCURRENT_TESTS) throw new HttpError(429, 'Demasiados testes em simultâneo; aguarde um instante');
    activeTests += 1;
    try {
      const result = await testConnection({ ...input, clientFactory: manager.clientFactory || defaultClientFactory });
      sendJson(res, 200, { ok: true, ...result });
    } finally {
      activeTests -= 1;
    }
  }

  /** The whole diagnostic package (environment, recent jobs, application log) as one downloadable NDJSON file. */
  function diagnosticsRoute(req, res) {
    const requested = Number(new URL(req.url, 'http://localhost').searchParams.get('days'));
    const days = Number.isFinite(requested) && requested >= 1 ? Math.min(Math.floor(requested), MAX_DIAGNOSTIC_DAYS) : DEFAULT_DAYS;
    const text = buildDiagnostics({ config, store, manager, appLog, days });
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
    appLog.info('diagnostics.downloaded', { days, bytes: Buffer.byteLength(text) });
    return sendDownload(res, 'application/x-ndjson; charset=utf-8', `diagnostico-${stamp}.jsonl`, text);
  }

  function allowClientLog(token) {
    const session = sessions.get(token);
    const now = Date.now();
    if (!session.clientLog || now - session.clientLog.start > CLIENT_LOG_WINDOW_MS) session.clientLog = { start: now, count: 0 };
    session.clientLog.count += 1;
    return session.clientLog.count <= CLIENT_LOG_MAX;
  }

  /** Errors raised in the browser. Rate limited per session; over the limit they are dropped silently. */
  async function clientLogRoute(req, res, session) {
    const body = await readJsonBody(req);
    if (allowClientLog(session.token)) {
      appLog.error('client.error', {
        message: String(body.message || '').slice(0, 300),
        source: String(body.source || '').slice(0, 200),
        line: Number(body.line) || 0,
        col: Number(body.col) || 0,
        stack: String(body.stack || '').slice(0, 1000),
        userAgent: String(req.headers['user-agent'] || '').slice(0, 150),
      });
    }
    return sendJson(res, 200, { ok: true });
  }

  async function jobAction(req, res, id, action) {
    if (!store.exists(id)) throw new HttpError(404, 'Job não encontrado');
    if (req.method === 'GET') {
      const status = store.status(id, manager.isLive(id));
      if (action === 'report') return sendDownload(res, 'text/csv; charset=utf-8', `relatorio-${id}.csv`, buildReport(status));
      if (action === 'detail') {
        const detail = { verification: store.readVerification(id), failures: store.readFailures(id) };
        return sendDownload(res, 'text/csv; charset=utf-8', `detalhe-${id}.csv`, buildDetailReport(detail));
      }
      if (action === 'log') return sendDownload(res, 'text/plain; charset=utf-8', `log-${id}.txt`, readTextOrEmpty(store.logPath(id)));
      const payload = { ok: true, status, log: store.tailLog(id) };
      if (new URL(req.url, 'http://localhost').searchParams.get('detail') === '1') {
        payload.verification = store.readVerification(id).slice(-MAX_DETAIL_FOLDERS);
        payload.failures = store.readFailures(id).slice(0, MAX_DETAIL_FAILURES);
      }
      return sendJson(res, 200, payload);
    }
    if (req.method === 'DELETE') {
      if (manager.isLive(id)) throw new HttpError(409, 'Pare o job antes de apagar');
      if (scheduler) scheduler.removeForJob(id);
      store.delete(id);
    } else if (action === 'stop') {
      manager.stop(id);
    } else if (action === 'resume') {
      manager.start(id, { trigger: 'resume' });
    } else {
      throw new HttpError(405, 'Método não permitido');
    }
    return sendJson(res, 200, { ok: true });
  }

  async function api(req, res, pathname) {
    if (req.method === 'POST' && pathname === '/api/login') return login(req, res);
    const session = sessionOf(req);
    if (pathname === '/api/session') {
      return sendJson(res, 200, {
        ok: true, authenticated: Boolean(session), csrf: session ? session.csrf : null, credentialsTtlHours: config.credentialsTtlHours,
      });
    }
    if (!session) throw new HttpError(401, 'Não autenticado');
    if (req.method !== 'GET') {
      assertSameOrigin(req);
      if (!safeEqual(req.headers['x-csrf-token'] || '', session.csrf)) throw new HttpError(403, 'Token CSRF inválido; recarregue a página');
    }
    if (req.method === 'POST' && pathname === '/api/logout') {
      sessions.delete(session.token);
      res.setHeader('Set-Cookie', 'mmsid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/api/jobs' && req.method === 'GET') {
      const jobs = store.list((id) => manager.isLive(id));
      const activeOnly = new URL(req.url, 'http://localhost').searchParams.get('active') === '1';
      return sendJson(res, 200, { ok: true, jobs: activeOnly ? jobs.filter((j) => ACTIVE_STATES.includes(j.state)) : jobs });
    }
    if (await ops.handle(req, res, pathname)) return null;
    if (pathname === '/api/jobs' && req.method === 'POST') return createJob(req, res);
    if (pathname === '/api/test-connection' && req.method === 'POST') return testConnectionRoute(req, res);
    if (pathname === '/api/diagnostics' && req.method === 'GET') return diagnosticsRoute(req, res);
    if (pathname === '/api/client-log' && req.method === 'POST') return clientLogRoute(req, res, session);
    const match = JOB_PATH.exec(pathname);
    if (match) return jobAction(req, res, match[1], match[2]);
    throw new HttpError(404, 'Rota desconhecida');
  }

  function sendStatic(res, entry) {
    const [file, type] = entry;
    const body = fs.readFileSync(path.join(PUBLIC_DIR, file));
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': body.length });
    res.end(body);
  }

  async function route(req, res) {
    const { pathname: rawPath } = new URL(req.url, 'http://localhost');
    let pathname = rawPath;
    if (config.basePath) {
      if (rawPath === config.basePath) {
        res.writeHead(302, { Location: `${config.basePath}/` });
        return res.end();
      }
      if (rawPath.startsWith(`${config.basePath}/`)) pathname = rawPath.slice(config.basePath.length);
    }
    if (req.method === 'GET' && pathname === '/health') {
      // Unauthenticated on purpose: a cPanel cron can curl it to keep the app awake. It also runs the scheduler tick.
      if (scheduler) scheduler.tick();
      return sendJson(res, 200, { ok: true, uptimeS: Math.round(process.uptime()) });
    }
    if (req.method === 'GET' && STATIC[pathname]) return sendStatic(res, STATIC[pathname]);
    if (pathname.startsWith('/api/')) return api(req, res, pathname);
    throw new HttpError(404, 'Não encontrado');
  }

  /** Job ids and the base path are normalised so the same endpoint always groups together in the analysis. */
  function routeOf(req) {
    const { pathname } = new URL(req.url, 'http://localhost');
    const bare = config.basePath && pathname.startsWith(config.basePath) ? pathname.slice(config.basePath.length) || '/' : pathname;
    return bare.replace(JOB_ID_IN_PATH, ':id');
  }

  /** Mutations, errors and slow requests are logged; routine polling and static files are not. */
  function logRequest(req, res, ms, ip) {
    const route = routeOf(req);
    const routine = req.method === 'GET' && res.statusCode < 400 && ms < SLOW_REQUEST_MS
      && (STATIC[route] || ROUTINE_ROUTES.includes(route));
    if (routine) return;
    if (NOISE_STATUSES.includes(res.statusCode) && !allowNoise()) return;
    let level = 'info';
    if (res.statusCode >= 500) level = 'error';
    else if (res.statusCode >= 400 || ms >= SLOW_REQUEST_MS) level = 'warn';
    appLog[level]('http.request', { method: req.method, route, status: res.statusCode, ms, ip: maskIp(ip) });
  }

  return http.createServer((req, res) => {
    const startedAt = Date.now();
    const ip = clientIp(req); // taken now: after an aborted upload the socket is already gone when the response finishes
    res.on('finish', () => {
      try {
        logRequest(req, res, Date.now() - startedAt, ip);
      } catch {
        // logging must never take the server down
      }
    });
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
    if (isHttps(req)) res.setHeader('Strict-Transport-Security', HSTS);
    route(req, res).catch((err) => {
      const known = err instanceof HttpError;
      if (!known) {
        process.stderr.write(`mailmigrate: ${err.stack || err}\n`);
        appLog.error('http.unhandled', { method: req.method, route: routeOf(req), err });
      }
      if (known && err.status === 413) res.setHeader('Connection', 'close'); // the rest of the upload is not wanted
      if (res.headersSent) return res.end();
      return sendJson(res, known ? err.status : 500, { ok: false, error: known ? err.message : 'Erro interno' });
    });
  });
}

module.exports = { createServer };
