'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { encryptJson, decryptJson } = require('./secure');
const { HttpError } = require('./errors');

const ID_RE = /^[a-f0-9]{16}$/;
const FLUSH_INTERVAL_MS = 1000;
const LOG_TAIL_BYTES = 16384;

const emptyTotals = () => ({ copied: 0, skipped: 0, failed: 0, missing: 0, bytes: 0, folders: 0 });
const MAX_DETAIL_ROWS = 20000; // bounds what a detail report reads back from disk

function readJsonLines(file, limit = MAX_DETAIL_ROWS) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const rows = [];
  for (const line of text.split('\n')) {
    if (rows.length >= limit) break;
    if (!line) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      // a torn last line after a crash is ignored
    }
  }
  return rows;
}

function writeAtomic(file, text) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Progress state of a running job, persisted to status.json and log.txt. */
class Reporter {
  constructor(dir, accounts) {
    this.statusFile = path.join(dir, 'status.json');
    this.logFile = path.join(dir, 'log.txt');
    this.failuresFile = path.join(dir, 'failures.jsonl');
    this.verificationFile = path.join(dir, 'verification.jsonl');
    this.lastWrite = 0;
    // A (re)started run reports from scratch, like status.json, so old entries never contradict the new totals.
    fs.writeFileSync(this.failuresFile, '', { mode: 0o600 });
    fs.writeFileSync(this.verificationFile, '', { mode: 0o600 });
    this.status = {
      state: 'running', started: Date.now(), updated: Date.now(), finished: null, message: '',
      accountIndex: 0, accountTotal: accounts.length,
      folder: '', folderIndex: 0, folderTotal: 0, msgsDone: 0, msgsTotal: 0,
      totals: emptyTotals(),
      accounts: accounts.map((a) => ({
        label: `${a.src_user} -> ${a.dst_user}`, state: 'pending',
        copied: 0, skipped: 0, failed: 0, missing: 0, bytes: 0, error: '',
      })),
    };
    this.flush(true);
  }

  /** Sizes of the detail files, so a retried folder can drop what its failed attempt appended. */
  mark() {
    const size = (file) => {
      try {
        return fs.statSync(file).size;
      } catch {
        return 0;
      }
    };
    return { failures: size(this.failuresFile), verification: size(this.verificationFile) };
  }

  rollback(mark) {
    fs.truncateSync(this.failuresFile, mark.failures);
    fs.truncateSync(this.verificationFile, mark.verification);
  }

  /** One message (or folder, when uid is empty) that could not be copied. */
  fail({ account, folder, uid = '', reason }) {
    fs.appendFileSync(this.failuresFile, `${JSON.stringify({ account, folder, uid, reason })}\n`, { mode: 0o600 });
  }

  /** Result of the post-copy check of one folder. */
  verify(entry) {
    fs.appendFileSync(this.verificationFile, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  }

  log(text) {
    const stamp = new Date().toISOString().replace('T', ' ').slice(0, 19);
    fs.appendFileSync(this.logFile, `${stamp} ${text}\n`, { mode: 0o600 });
  }

  flush(force = false) {
    const now = Date.now();
    if (!force && now - this.lastWrite < FLUSH_INTERVAL_MS) return;
    this.lastWrite = now;
    this.status.updated = now;
    writeAtomic(this.statusFile, JSON.stringify(this.status));
  }

  finish(state) {
    this.status.state = state;
    this.status.finished = Date.now();
    this.flush(true);
    this.log(`Job finished: ${state}`);
  }
}

class JobStore {
  constructor(config) {
    const { dataDir, secret, staleSeconds } = config;
    this.config = config; // read live: the Settings page can change the retention period
    this.jobsDir = path.join(dataDir, 'jobs');
    this.secret = secret;
    this.staleMs = (staleSeconds || 90) * 1000;
    fs.mkdirSync(this.jobsDir, { recursive: true, mode: 0o700 });
  }

  get credentialsTtlMs() {
    return (this.config.credentialsTtlHours || 24) * 3600 * 1000;
  }

  dir(id) {
    if (!ID_RE.test(String(id))) throw new HttpError(400, 'Job inválido');
    return path.join(this.jobsDir, id);
  }

  exists(id) {
    return fs.existsSync(path.join(this.dir(id), 'job.json'));
  }

  /** `scheduled` marks a job that waits for the scheduler: it is "scheduled", not "stalled", until it first runs. */
  create({ src, dst, options, accounts }, { scheduled = false } = {}) {
    const id = crypto.randomBytes(8).toString('hex');
    const dir = this.dir(id);
    fs.mkdirSync(dir, { mode: 0o700 });
    const job = {
      created: Date.now(), src, dst, options, ...(scheduled ? { scheduled: true } : {}),
      accounts: accounts.map((a) => ({ src_user: a.src_user, dst_user: a.dst_user })),
      secrets: encryptJson(accounts.map((a) => ({ src_pass: a.src_pass, dst_pass: a.dst_pass })), this.secret),
    };
    writeAtomic(path.join(dir, 'job.json'), JSON.stringify(job));
    return id;
  }

  hasCredentials(id) {
    const job = readJson(path.join(this.dir(id), 'job.json'));
    return Boolean(job && job.secrets);
  }

  /** Job definition including decrypted passwords. Throws 409 if they were already scrubbed. */
  loadJob(id) {
    const job = readJson(path.join(this.dir(id), 'job.json'));
    if (!job) throw new HttpError(404, 'Job não encontrado');
    if (!job.secrets) throw new HttpError(409, 'Credenciais já removidas; crie uma nova migração');
    const secrets = decryptJson(job.secrets, this.secret);
    return { ...job, accounts: job.accounts.map((a, i) => ({ ...a, ...secrets[i] })) };
  }

  /** A job that a schedule will run again must keep its encrypted passwords after each run. */
  setKeepCredentials(id) {
    const file = path.join(this.dir(id), 'job.json');
    const job = readJson(file);
    if (job && job.secrets && !(job.options && job.options.keepCredentials)) {
      writeAtomic(file, JSON.stringify({ ...job, options: { ...job.options, keepCredentials: true } }));
    }
  }

  scrub(id) {
    const file = path.join(this.dir(id), 'job.json');
    const job = readJson(file);
    if (job && job.secrets) writeAtomic(file, JSON.stringify({ ...job, secrets: null }));
  }

  reporter(id, job) {
    return new Reporter(this.dir(id), job.accounts);
  }

  status(id, isLive) {
    const dir = this.dir(id);
    const job = readJson(path.join(dir, 'job.json')) || {};
    let status = readJson(path.join(dir, 'status.json'));
    if (!status) {
      const fresh = Date.now() - (job.created || 0) < 30000;
      let state = fresh ? 'queued' : 'stalled';
      if (job.scheduled) state = 'scheduled';
      status = { state, totals: emptyTotals(), accounts: [], accountTotal: (job.accounts || []).length };
    } else if (status.state === 'running' && !isLive) {
      status = { ...status, state: 'stalled' };
    }
    const hasSecrets = Boolean(job.secrets);
    return {
      ...status,
      id,
      created: job.created || 0,
      dryRun: Boolean(job.options && job.options.dryRun),
      srcHost: job.src ? job.src.host : '',
      dstHost: job.dst ? job.dst.host : '',
      interrupted: Boolean(status.interrupted),
      canResume: ['stalled', 'stopped'].includes(status.state) && hasSecrets,
      canSync: ['done', 'done_with_errors', 'error'].includes(status.state) && hasSecrets,
      credentialsUntil: hasSecrets ? this.credentialsReference(status, job) + this.credentialsTtlMs : null,
    };
  }

  /** Moment the credential retention clock started: when the job last finished or showed life. */
  credentialsReference(status, job) {
    return status.finished || status.updated || job.created || 0;
  }

  /** Jobs that died with the process (or were stopped by a shutdown) and should continue by themselves. */
  autoResumeCandidates(isLive) {
    const now = Date.now();
    return this.list(isLive)
      .filter((s) => s.canResume && (s.interrupted || (s.state === 'stalled' && now - (s.updated || 0) > this.staleMs)))
      .map((s) => s.id);
  }

  /** Wipes stored passwords of idle jobs older than the retention period; returns the affected ids. */
  scrubExpired(isLive, isProtected = () => false) {
    const now = Date.now();
    const expired = fs.readdirSync(this.jobsDir)
      .filter((id) => ID_RE.test(id) && !isLive(id) && !isProtected(id)) // a job with a pending schedule keeps its credentials
      .filter((id) => {
        const job = readJson(path.join(this.dir(id), 'job.json'));
        if (!job || !job.secrets) return false;
        const status = readJson(path.join(this.dir(id), 'status.json')) || {};
        return now - this.credentialsReference(status, job) > this.credentialsTtlMs;
      });
    expired.forEach((id) => {
      this.scrub(id);
      this.appendLog(id, 'Credenciais removidas (prazo de retenção expirado)');
    });
    return expired;
  }

  appendLog(id, text) {
    const stamp = new Date().toISOString().replace('T', ' ').slice(0, 19);
    fs.appendFileSync(path.join(this.dir(id), 'log.txt'), `${stamp} ${text}\n`, { mode: 0o600 });
  }

  logPath(id) {
    return path.join(this.dir(id), 'log.txt');
  }

  /** Job settings safe to share for diagnostics: no user names, no passwords, no folder names. */
  describe(id) {
    const job = readJson(path.join(this.dir(id), 'job.json')) || {};
    const options = job.options || {};
    const endpoint = (e) => (e ? { host: e.host, port: e.port, security: e.security } : null);
    return {
      src: endpoint(job.src),
      dst: endpoint(job.dst),
      accountCount: (job.accounts || []).length,
      options: {
        verifyCert: options.verifyCert !== false,
        dryRun: Boolean(options.dryRun),
        keepCredentials: Boolean(options.keepCredentials),
        maxSizeMb: options.maxSizeMb || 0,
        excludeCount: (options.exclude || []).length,
        folderRules: (options.folderMap || []).length,
        since: options.since || null,
        until: options.until || null,
      },
    };
  }

  readFailures(id) {
    return readJsonLines(path.join(this.dir(id), 'failures.jsonl'));
  }

  readVerification(id) {
    return readJsonLines(path.join(this.dir(id), 'verification.jsonl'));
  }

  list(isLive) {
    return fs.readdirSync(this.jobsDir)
      .filter((name) => ID_RE.test(name))
      .map((id) => this.status(id, isLive(id)))
      .sort((a, b) => b.created - a.created);
  }

  tailLog(id, lines = 80) {
    const file = path.join(this.dir(id), 'log.txt');
    try {
      const size = fs.statSync(file).size;
      const fd = fs.openSync(file, 'r');
      const length = Math.min(size, LOG_TAIL_BYTES);
      const buf = Buffer.alloc(length);
      fs.readSync(fd, buf, 0, length, size - length);
      fs.closeSync(fd);
      return buf.toString('utf8').trim().split('\n').slice(-lines).join('\n');
    } catch {
      return '';
    }
  }

  delete(id) {
    fs.rmSync(this.dir(id), { recursive: true, force: true });
  }
}

module.exports = { JobStore, Reporter };
