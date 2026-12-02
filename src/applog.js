'use strict';

// Application-level log: one JSON object per line in DATA_DIR/logs/app-YYYY-MM-DD.jsonl.
// Built to be downloaded and analysed, so it never records passwords, tokens or message content, masks
// e-mail addresses and IPs, and hides server paths. Writing must never break the app.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const MB = 1024 * 1024;
const DAY_MS = 24 * 3600 * 1000;
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const FILE_RE = /^app-(\d{4}-\d{2}-\d{2})\.jsonl$/;
const SECRET_KEY = /password|passwd|^pass$|_pass$|secret|token|cookie|authorization|^credentials?$/i;
const EMAIL_RE = /([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;
const MAX_STRING = 400;
const MAX_DEPTH = 4;
const MAX_KEYS = 40;
const MAX_ITEMS = 50;
const MAX_STACK_LINES = 8;
const ERROR_CAP_FACTOR = 1.5; // errors may exceed the daily cap a little so a bad day is never silent

const maskEmail = (text) => String(text).replace(EMAIL_RE, '$1***@$2');

/** IPv4 -> a.b.c.x, IPv6 -> first three groups; anything else -> '?'. */
function maskIp(ip) {
  const text = String(ip || '').replace(/^::ffff:/i, '');
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(text)) return `${text.split('.').slice(0, 3).join('.')}.x`;
  if (text.includes(':')) return `${text.split(':').slice(0, 3).join(':')}::`;
  return '?';
}

/** Short stable id for values that must not appear in clear text (folder names). */
const hashId = (value) => crypto.createHash('sha1').update(String(value)).digest('hex').slice(0, 8);

function scrubPaths(text) {
  return [process.cwd(), os.homedir()].filter((p) => p && p.length > 3)
    .reduce((acc, p) => acc.split(p).join('<app>'), text);
}

/** Masks a login name: e-mail addresses via maskEmail, any other identity keeps only its first character. */
const maskIdentity = (value) => {
  const text = String(value || '');
  return text.includes('@') ? maskEmail(text) : `${text.slice(0, 1)}***`;
};

const sanitizeString = (text) => scrubPaths(maskEmail(text)).slice(0, MAX_STRING);

/** Coarse, stable category of a failure, so the analysis can count causes instead of reading messages. */
function errorClass(err) {
  if (!err) return 'unknown';
  if (err.authenticationFailed) return 'auth';
  const text = `${err.code || ''} ${err.message || ''}`;
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|HOSTNAME_MISMATCH/i.test(text)) return 'certificate';
  if (/TIMEOUT|ETIMEDOUT/i.test(text)) return 'timeout';
  if (/ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EPIPE/i.test(text)) return 'network';
  if (err.responseStatus === 'NO' || err.responseStatus === 'BAD' || err.serverResponseCode) return 'server_refusal';
  if (err.name === 'HttpError') return 'http';
  return 'other';
}

function errorInfo(err) {
  const stack = String(err.stack || '').split('\n').slice(0, MAX_STACK_LINES).join('\n');
  return {
    name: err.name,
    message: sanitizeString(err.message || ''),
    class: errorClass(err),
    code: err.code,
    status: err.responseStatus,
    serverCode: err.serverResponseCode,
    stack: sanitizeString(stack),
  };
}

function sanitizeValue(value, depth = 0, key = '') {
  if (SECRET_KEY.test(key)) return '[redacted]';
  if (value === null || value === undefined || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') return sanitizeString(value);
  if (value instanceof Error) return errorInfo(value);
  if (depth >= MAX_DEPTH) return '[…]';
  if (Array.isArray(value)) return value.slice(0, MAX_ITEMS).map((item) => sanitizeValue(item, depth + 1));
  if (typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).slice(0, MAX_KEYS)
      .map(([k, v]) => [k, sanitizeValue(v, depth + 1, k)]));
  }
  return String(value);
}

const TAIL_MAX_BYTES = 2 * MB;
const COUNT_CACHE_MS = 30 * 1000;
const COUNT_SCAN_LIMIT = 5000;

function readTail(file, maxBytes) {
  try {
    const size = fs.statSync(file).size;
    const length = Math.min(size, maxBytes);
    const fd = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    fs.closeSync(fd);
    return { text: buffer.toString('utf8'), partial: size > length };
  } catch {
    return { text: '', partial: false };
  }
}

function parseLine(line) {
  if (!line) return null;
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

const fileSize = (file) => {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
};

class AppLog {
  constructor({ dir, level = 'info', retentionDays = 14, maxBytesPerDay = 20 * MB, now = () => Date.now() }) {
    this.dir = dir;
    this.threshold = LEVELS[level] || LEVELS.info;
    this.retentionMs = retentionDays * DAY_MS;
    this.maxBytes = maxBytesPerDay;
    this.now = now;
    this.day = null;
    this.file = null;
    this.bytes = 0;
    this.truncated = false;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.prune();
  }

  debug(event, data) { this.write('debug', event, data); }

  info(event, data) { this.write('info', event, data); }

  warn(event, data) { this.write('warn', event, data); }

  error(event, data) { this.write('error', event, data); }

  write(level, event, data = {}) {
    if (LEVELS[level] < this.threshold) return;
    try {
      const stamp = new Date(this.now());
      this.rollTo(stamp.toISOString().slice(0, 10));
      const record = { ...sanitizeValue(data), type: 'log', ts: stamp.toISOString(), level, event };
      const line = `${JSON.stringify(record)}\n`;
      // errors and authentication events may exceed the cap a little: a flooded day must never hide them
      const priority = level === 'error' || event.startsWith('auth.');
      const cap = priority ? this.maxBytes * ERROR_CAP_FACTOR : this.maxBytes;
      if (this.bytes + line.length > cap) {
        this.markTruncated(stamp);
        return;
      }
      this.append(line);
    } catch (err) {
      process.stderr.write(`mailmigrate: falha ao escrever o log (${err.message})\n`);
    }
  }

  append(line) {
    fs.appendFileSync(this.file, line, { mode: 0o600 });
    this.bytes += Buffer.byteLength(line);
  }

  markTruncated(stamp) {
    if (this.truncated) return;
    this.truncated = true;
    const marker = { type: 'log', ts: stamp.toISOString(), level: 'warn', event: 'log.truncated', maxMb: Math.round(this.maxBytes / MB) };
    this.append(`${JSON.stringify(marker)}\n`);
  }

  rollTo(day) {
    if (day === this.day) return;
    this.day = day;
    this.file = path.join(this.dir, `app-${day}.jsonl`);
    this.bytes = fileSize(this.file);
    this.truncated = false;
    this.prune();
  }

  logFiles() {
    try {
      return fs.readdirSync(this.dir).map((name) => ({ name, match: FILE_RE.exec(name) }))
        .filter((f) => f.match).map((f) => ({ name: f.name, day: f.match[1] })).sort((a, b) => (a.day < b.day ? 1 : -1));
    } catch {
      return [];
    }
  }

  prune() {
    const oldest = new Date(this.now() - this.retentionMs).toISOString().slice(0, 10);
    this.logFiles().filter((f) => f.day < oldest).forEach((f) => {
      try {
        fs.unlinkSync(path.join(this.dir, f.name));
      } catch {
        // a file that cannot be removed now is retried on the next day roll
      }
    });
  }

  /** Live reconfiguration from the Settings page. */
  configure({ level, retentionDays, maxBytesPerDay }) {
    if (level && LEVELS[level]) this.threshold = LEVELS[level];
    if (maxBytesPerDay) this.maxBytes = maxBytesPerDay;
    if (retentionDays) {
      this.retentionMs = retentionDays * DAY_MS;
      this.prune();
    }
  }

  /**
   * Most recent entries matching the filters, oldest first. Reads only the tail of the newest files
   * (at most `maxBytes`), so it stays cheap enough for the live log page to poll.
   */
  tail({ limit = 200, minLevel = 'debug', q = '', after = '', maxBytes = TAIL_MAX_BYTES } = {}) {
    const min = LEVELS[minLevel] || 0;
    const needle = String(q).toLowerCase();
    const found = [];
    let budget = maxBytes;
    for (const file of this.logFiles()) {
      if (budget <= 0 || found.length >= limit) break;
      if (after && file.day < after.slice(0, 10)) break; // nothing in older files can be newer than `after`
      const { text, partial } = readTail(path.join(this.dir, file.name), budget);
      budget -= text.length;
      const lines = text.split('\n');
      if (partial) lines.shift(); // the first line of a cut tail is incomplete
      for (let i = lines.length - 1; i >= 0 && found.length < limit; i -= 1) {
        const record = parseLine(lines[i]);
        const wanted = record && LEVELS[record.level] >= min && (!after || record.ts >= after)
          && (!needle || lines[i].toLowerCase().includes(needle));
        if (wanted) found.push(record);
      }
    }
    return found.reverse();
  }

  /** Warnings and errors in the last `sinceMs`, cached briefly because the dashboard polls it. */
  levelCounts(sinceMs = DAY_MS) {
    const now = this.now();
    if (this.counts && this.counts.sinceMs === sinceMs && now - this.counts.at < COUNT_CACHE_MS) return this.counts.value;
    const entries = this.tail({ limit: COUNT_SCAN_LIMIT, minLevel: 'warn', after: new Date(now - sinceMs).toISOString() });
    const value = { warn: entries.filter((e) => e.level === 'warn').length, error: entries.filter((e) => e.level === 'error').length };
    this.counts = { at: now, sinceMs, value };
    return value;
  }

  /** Newest log lines of the last `days` days, oldest first, capped at `maxBytes` (cut at a line boundary). */
  readRecent({ days = 7, maxBytes = 15 * MB } = {}) {
    const since = new Date(this.now() - days * DAY_MS).toISOString().slice(0, 10);
    const chunks = [];
    let total = 0;
    for (const file of this.logFiles().filter((f) => f.day >= since)) {
      let text;
      try {
        text = fs.readFileSync(path.join(this.dir, file.name), 'utf8');
      } catch {
        continue;
      }
      if (total + text.length > maxBytes) {
        const tail = text.slice(-(maxBytes - total));
        chunks.push(tail.slice(tail.indexOf('\n') + 1));
        break;
      }
      chunks.push(text);
      total += text.length;
    }
    return chunks.reverse().join('');
  }
}

/** Drop-in used by tests and when logging is not wired: same interface, writes nothing. */
const NOOP_LOG = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  configure() {},
  readRecent: () => '',
  tail: () => [],
  levelCounts: () => ({ warn: 0, error: 0 }),
};

module.exports = {
  AppLog, NOOP_LOG, errorClass, errorInfo, maskEmail, maskIdentity, maskIp, hashId, sanitizeValue, sanitizeString,
};
