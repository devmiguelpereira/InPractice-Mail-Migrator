'use strict';

// Shared by every page: DOM helpers, API calls, formatting, icons, toasts, polling, preferences and
// reporting of browser errors to the server log.

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const el = (tag, props = {}, ...kids) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...kids);
  return node;
};

let csrf = null; // set by main.js after the session check

// Each page registers { show(param), hide() } here; main.js's router calls them.
const Views = {};

// ---------------------------------------------------------------- browser errors
const reportedErrors = new Set();
function reportClientError(payload) {
  const key = `${payload.message}|${payload.line || ''}`;
  if (!csrf || reportedErrors.has(key)) return;
  reportedErrors.add(key);
  api('POST', 'api/client-log', payload).catch(() => {});
}
window.addEventListener('error', (event) => reportClientError({
  message: event.message, source: event.filename, line: event.lineno, col: event.colno, stack: event.error && event.error.stack,
}));
window.addEventListener('unhandledrejection', (event) => {
  const reason = event.reason || {};
  reportClientError({ message: String(reason.message || reason), stack: reason.stack });
});

// ---------------------------------------------------------------- API
// Relative URLs keep the app working when it is served from a sub-path (e.g. /migrar/).
async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    credentials: 'same-origin',
    headers: method === 'GET' ? {} : { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf || '' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({ ok: false, error: 'Resposta inválida do servidor' }));
  if (!json.ok) {
    const error = new Error(json.error || 'Erro');
    error.status = res.status;
    throw error;
  }
  return json;
}

// ---------------------------------------------------------------- preferences (this browser only)
const PREFS_KEY = 'mm.prefs';
const prefs = { refreshMs: 4000, theme: 'auto' };
try {
  Object.assign(prefs, JSON.parse(window.localStorage.getItem(PREFS_KEY) || '{}'));
} catch {
  // unreadable storage: keep the defaults
}

function applyTheme() {
  if (prefs.theme === 'auto') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = prefs.theme;
}

function savePrefs(patch) {
  Object.assign(prefs, patch);
  try {
    window.localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // private mode: the change still applies for this page view
  }
  applyTheme();
}
applyTheme();

// ---------------------------------------------------------------- formatting
const numberFormat = new Intl.NumberFormat('pt-PT');
const KB = 1024;
const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];
const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;

const fmt = {
  num: (n) => numberFormat.format(Math.round(n || 0)),
  bytes(n) {
    let value = Number(n) || 0;
    let unit = 0;
    while (value >= KB && unit < BYTE_UNITS.length - 1) {
      value /= KB;
      unit += 1;
    }
    return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${BYTE_UNITS[unit]}`;
  },
  duration(ms) {
    if (!ms || ms < 0) return '—';
    const pad = (n) => String(n).padStart(2, '0');
    if (ms < HOUR_MS) {
      const seconds = Math.round(ms / SECOND_MS); // round the total first, so 59.6 s is never "0 min 60 s"
      return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${pad(seconds % 60)} s`;
    }
    const minutes = Math.round(ms / MINUTE_MS);
    return `${Math.floor(minutes / 60)} h ${pad(minutes % 60)} min`;
  },
  time: (ms) => (ms ? new Date(ms).toLocaleString('pt-PT', { dateStyle: 'short', timeStyle: 'short' }) : '—'),
  clock: (ms) => (ms ? new Date(ms).toLocaleTimeString('pt-PT') : '—'),
  ago(ms) {
    if (!ms) return '—';
    const diff = Date.now() - ms;
    if (diff < 0) return `daqui a ${fmt.duration(-diff)}`;
    return diff < MINUTE_MS ? 'agora mesmo' : `há ${fmt.duration(diff)}`;
  },
};

const STATES = {
  queued: 'na fila',
  running: 'em execução',
  scheduled: 'agendada',
  done: 'concluída',
  done_with_errors: 'com erros',
  stalled: 'interrompida',
  stopped: 'parada',
  error: 'erro',
};
const FINISHED = ['done', 'done_with_errors', 'error'];
const ACTIVE = ['running', 'queued'];

const stateBadge = (state) => el('span', { className: `badge ${state}`, textContent: STATES[state] || state });

/** Overall progress of a job in percent: finished accounts plus the share of the current account. */
function progressPercent(job) {
  if (FINISHED.includes(job.state)) return 100;
  const accounts = job.accountTotal || 0;
  if (!accounts) return 0;
  const folders = job.folderTotal || 0;
  const inFolder = job.msgsTotal ? job.msgsDone / job.msgsTotal : 0;
  // an account is its folders in sequence: finished folders plus the share of the current one
  const inAccount = folders ? (((job.folderIndex || 1) - 1) + inFolder) / folders : inFolder;
  return Math.max(0, Math.min(100, Math.round((((job.accountIndex || 1) - 1) + inAccount) / accounts * 100)));
}

function progressBar(percent) {
  return el('div', { className: 'bar' }, el('i', { style: `width:${percent}%` }));
}

// ---------------------------------------------------------------- icons (feather-style, 24x24, stroke)
const SVG_NS = 'http://www.w3.org/2000/svg';
const ICONS = {
  grid: 'M3 3h7v7H3z M14 3h7v7h-7z M14 14h7v7h-7z M3 14h7v7H3z',
  plus: 'M12 5v14 M5 12h14',
  activity: 'M22 12h-4l-3 9L9 3l-3 9H2',
  list: 'M8 6h13 M8 12h13 M8 18h13 M3 6h.01 M3 12h.01 M3 18h.01',
  calendar: 'M3 4h18v18H3z M16 2v4 M8 2v4 M3 10h18',
  terminal: 'M4 17l6-6-6-6 M12 19h8',
  sliders: 'M4 21v-7 M4 10V3 M12 21v-9 M12 8V3 M20 21v-5 M20 12V3 M1 14h6 M9 8h6 M17 16h6',
  menu: 'M3 12h18 M3 6h18 M3 18h18',
  download: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4 M7 10l5 5 5-5 M12 15V3',
  logout: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4 M16 17l5-5-5-5 M21 12H9',
  play: 'M5 3l14 9-14 9z',
  stop: 'M6 6h12v12H6z',
  refresh: 'M23 4v6h-6 M1 20v-6h6 M3.5 9a9 9 0 0 1 14.9-3.4L23 10 M1 14l4.6 4.4A9 9 0 0 0 20.5 15',
  trash: 'M3 6h18 M8 6V4h8v2 M19 6l-1 14H6L5 6',
  check: 'M20 6L9 17l-5-5',
  alert: 'M12 9v4 M12 17h.01 M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z',
  clock: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20z M12 6v6l4 2',
  eye: 'M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
  pause: 'M6 4h4v16H6z M14 4h4v16h-4z',
  cloud: 'M18 10h-1.3A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z',
};

function icon(name, size = 18) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  ['viewBox:0 0 24 24', 'fill:none', 'stroke:currentColor', 'stroke-width:2', 'stroke-linecap:round', 'stroke-linejoin:round',
    `width:${size}`, `height:${size}`, 'aria-hidden:true'].forEach((pair) => {
    const [key, value] = pair.split(':');
    svg.setAttribute(key, value);
  });
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', ICONS[name] || '');
  svg.append(path);
  return svg;
}

function mountIcons(root = document) {
  $$('[data-icon]', root).forEach((node) => node.replaceChildren(icon(node.dataset.icon)));
}

/** Button with an icon and a label. */
function iconButton(name, label, props = {}) {
  return el('button', { type: 'button', ...props }, icon(name, 15), el('span', { textContent: label }));
}

// ---------------------------------------------------------------- toasts
const TOAST_MS = 4500;
function toast(message, kind = 'info') {
  const box = $('#toasts');
  if (!box) return;
  const node = el('div', { className: `toast ${kind}`, textContent: message, role: 'status' });
  box.append(node);
  setTimeout(() => node.remove(), TOAST_MS);
}

// ---------------------------------------------------------------- polling
/**
 * Repeats `task` every `interval()` ms while started. Pauses while the tab is hidden and never overlaps itself.
 * A 401 means the session ended, so the page reloads to the login screen.
 */
function createPoller(task, interval = () => prefs.refreshMs) {
  let timer = null;
  let running = false;
  let busy = false;
  async function tick() {
    if (!running || busy) return;
    busy = true;
    if (!document.hidden) {
      try {
        await task();
      } catch (err) {
        if (err.status === 401) window.location.reload();
      }
    }
    busy = false;
    if (running) timer = setTimeout(tick, interval());
  }
  return {
    start() {
      if (running) return;
      running = true;
      tick();
    },
    stop() {
      running = false;
      clearTimeout(timer);
    },
    refresh() {
      clearTimeout(timer);
      tick();
    },
  };
}

// ---------------------------------------------------------------- small shared widgets
const downloadLink = (id, action, label) => el('a', {
  className: 'button', href: `api/jobs/${id}/${action}`, download: '', textContent: label,
});

function emptyState(title, text, action) {
  return el('div', { className: 'empty' }, el('strong', { textContent: title }), el('p', { className: 'mute', textContent: text }), ...(action ? [action] : []));
}

function kpi(label, value, hint = '', tone = '') {
  return el('div', { className: `kpi ${tone}` },
    el('span', { className: 'kpi-label', textContent: label }),
    el('strong', { className: 'kpi-value', textContent: value }),
    el('span', { className: 'kpi-hint', textContent: hint }));
}
