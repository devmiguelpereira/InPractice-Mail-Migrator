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

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/client.js': ['client.js', 'text/javascript; charset=utf-8'],
  '/csv.js': ['csv.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/logo-blue.svg': ['logo-blue.svg', 'image/svg+xml'],
  '/logo-green.svg': ['logo-green.svg', 'image/svg+xml'],
  '/fonts/sora-latin.woff2': ['fonts/sora-latin.woff2', 'font/woff2'],
  '/fonts/sora-latin-ext.woff2': ['fonts/sora-latin-ext.woff2', 'font/woff2'],
};
const BODY_LIMIT = 2 * 1024 * 1024;
const LOGIN_MAX_FAILS = 5;
const LOGIN_LOCK_MS = 15 * 60 * 1000;
const LOGIN_DELAY_MS = 700;
const MAX_CONCURRENT_TESTS = 4;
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

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > BODY_LIMIT) throw new HttpError(413, 'Pedido demasiado grande');
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'JSON inválido');
  }
}

function parseCookies(header) {
  return Object.fromEntries(String(header || '').split(';').map((p) => p.trim().split(/=(.*)/s)).filter((p) => p[0]));
}

function createServer({ config, store, manager }) {
  const sessions = new Map();
  const loginFails = new Map();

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
    if (session.expires < Date.now()) {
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
    const body = await readJsonBody(req);
    if (!config.passwordHash) throw new HttpError(503, 'Acesso não configurado no servidor (APP_PASSWORD_HASH em falta)');
    const locked = isLocked(ip);
    const ok = !locked && verifyPassword(body.password, config.passwordHash);
    recordLogin(ip, ok);
    if (!ok) {
      await new Promise((resolve) => setTimeout(resolve, LOGIN_DELAY_MS));
      throw new HttpError(locked ? 429 : 401, locked ? 'Demasiadas tentativas; acesso temporariamente bloqueado' : 'Palavra-passe incorreta');
    }
    const token = randomToken();
    const csrf = randomToken();
    sessions.set(token, { csrf, expires: Date.now() + config.sessionTtlMs });
    const cookie = `mmsid=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${config.sessionTtlMs / 1000}${isHttps(req) ? '; Secure' : ''}`;
    res.setHeader('Set-Cookie', cookie);
    sendJson(res, 200, { ok: true, csrf });
  }

  function assertSameOrigin(req) {
    const origin = req.headers.origin;
    if (origin && new URL(origin).host !== req.headers.host) throw new HttpError(403, 'Origem não permitida');
  }

  async function createJob(req, res) {
    const input = await validateJobInput(await readJsonBody(req), config);
    const id = store.create(input);
    try {
      manager.start(id);
    } catch (err) {
      store.delete(id);
      throw err;
    }
    sendJson(res, 200, { ok: true, id });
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
      return sendJson(res, 200, { ok: true, status, log: store.tailLog(id) });
    }
    if (req.method === 'DELETE') {
      if (manager.isLive(id)) throw new HttpError(409, 'Pare o job antes de apagar');
      store.delete(id);
    } else if (action === 'stop') {
      manager.stop(id);
    } else if (action === 'resume') {
      manager.start(id);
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
      return sendJson(res, 200, { ok: true, jobs: store.list((id) => manager.isLive(id)) });
    }
    if (pathname === '/api/jobs' && req.method === 'POST') return createJob(req, res);
    if (pathname === '/api/test-connection' && req.method === 'POST') return testConnectionRoute(req, res);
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
    if (req.method === 'GET' && STATIC[pathname]) return sendStatic(res, STATIC[pathname]);
    if (pathname.startsWith('/api/')) return api(req, res, pathname);
    throw new HttpError(404, 'Não encontrado');
  }

  return http.createServer((req, res) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
    route(req, res).catch((err) => {
      const known = err instanceof HttpError;
      if (!known) process.stderr.write(`mailmigrate: ${err.stack || err}\n`);
      if (res.headersSent) return res.end();
      return sendJson(res, known ? err.status : 500, { ok: false, error: known ? err.message : 'Erro interno' });
    });
  });
}

module.exports = { createServer };
