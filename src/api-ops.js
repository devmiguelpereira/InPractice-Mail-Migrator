'use strict';

// Routes behind the monitor pages: overview, schedules, server logs and settings. server.js owns the
// session, CSRF and error handling; this module only decides what each route returns.

const { HttpError } = require('./errors');
const { buildOverview } = require('./overview');

const SCHEDULE_PATH = /^\/api\/schedules(?:\/([a-f0-9]{16}))?(?:\/(run))?$/;
const LOG_LEVELS = ['debug', 'info', 'warn', 'error'];
const DEFAULT_LOG_LIMIT = 200;
const MAX_LOG_LIMIT = 500;
const MAX_QUERY_LENGTH = 100;

const unavailable = () => new HttpError(404, 'Funcionalidade indisponível');

function logQuery(searchParams) {
  const level = searchParams.get('level') || 'debug';
  if (!LOG_LEVELS.includes(level)) throw new HttpError(422, 'Nível de log inválido');
  const requested = Number(searchParams.get('limit'));
  const limit = Number.isFinite(requested) && requested >= 1 ? Math.min(Math.floor(requested), MAX_LOG_LIMIT) : DEFAULT_LOG_LIMIT;
  return {
    minLevel: level,
    limit,
    q: (searchParams.get('q') || '').slice(0, MAX_QUERY_LENGTH),
    after: (searchParams.get('after') || '').slice(0, 40),
  };
}

function createOpsRoutes({ config, store, manager, scheduler, settings, appLog, io }) {
  const { sendJson, readJsonBody } = io;

  async function schedules(req, res, match) {
    if (!scheduler) throw unavailable();
    const [, id, action] = match;
    if (!id && req.method === 'GET') return sendJson(res, 200, { ok: true, schedules: scheduler.list(), serverTime: Date.now() });
    if (!id && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!store.exists(String(body.jobId))) throw new HttpError(404, 'Job não encontrado');
      if (!store.hasCredentials(body.jobId)) throw new HttpError(409, 'Credenciais já removidas; crie uma nova migração');
      const schedule = scheduler.create(body);
      store.setKeepCredentials(body.jobId);
      return sendJson(res, 200, { ok: true, schedule });
    }
    if (id && action === 'run' && req.method === 'POST') return sendJson(res, 200, { ok: true, schedule: scheduler.runNow(id) });
    if (id && !action && req.method === 'PATCH') return sendJson(res, 200, { ok: true, schedule: scheduler.update(id, await readJsonBody(req)) });
    if (id && !action && req.method === 'DELETE') {
      scheduler.remove(id);
      return sendJson(res, 200, { ok: true });
    }
    throw new HttpError(405, 'Método não permitido');
  }

  function settingsRoute(req, res) {
    if (!settings) throw unavailable();
    if (req.method === 'GET') return sendJson(res, 200, { ok: true, ...settings.snapshot() });
    if (req.method === 'PUT') {
      return readJsonBody(req).then((body) => {
        const result = settings.update(body);
        appLog.info('settings.changed', { keys: result.changed });
        return sendJson(res, 200, { ok: true, ...result });
      });
    }
    throw new HttpError(405, 'Método não permitido');
  }

  /** Returns true when the path belongs to this module (the response has been sent or is being prepared). */
  async function handle(req, res, pathname) {
    const url = new URL(req.url, 'http://localhost');
    if (pathname === '/api/overview' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, overview: buildOverview({ store, manager, scheduler, appLog, config }) });
      return true;
    }
    if (pathname === '/api/logs' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, entries: appLog.tail(logQuery(url.searchParams)), serverTime: new Date().toISOString() });
      return true;
    }
    if (pathname === '/api/settings') {
      await settingsRoute(req, res);
      return true;
    }
    const match = SCHEDULE_PATH.exec(pathname);
    if (match) {
      await schedules(req, res, match);
      return true;
    }
    return false;
  }

  return { handle };
}

module.exports = { createOpsRoutes };
