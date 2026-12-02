'use strict';

const { ImapFlow } = require('imapflow');
const { detectPrefix, planFolders, messageKey } = require('./folders');
const { compareFolder } = require('./verify');
const { NOOP_LOG, errorClass, hashId } = require('./applog');

const MAX_RETRIES = 3;
const MAX_LOGGED_REASONS = 5;
const REASON_KEY_LENGTH = 100;
const MB = 1024 * 1024;
const PREFETCH_MAX_BYTES = 25 * MB; // larger messages are fetched on demand to keep memory bounded

class StopRequested extends Error {
  constructor() {
    super('stopped');
    this.name = 'StopRequested';
  }
}

function defaultClientFactory(endpoint, auth, options) {
  const client = new ImapFlow({
    host: endpoint.ip || endpoint.host,
    port: endpoint.port,
    secure: endpoint.security === 'ssl',
    doSTARTTLS: { starttls: true, none: false }[endpoint.security],
    auth: { user: auth.user, pass: auth.pass },
    logger: false,
    tls: { servername: endpoint.host, rejectUnauthorized: options.verifyCert },
    connectionTimeout: 30000,
    greetingTimeout: 30000,
    socketTimeout: 300000,
  });
  client.on('error', () => {}); // failures surface through the rejected command
  return client;
}

/** True when the server answered NO/BAD (message-level problem) instead of the link failing. */
function isServerRefusal(err) {
  return Boolean(err && (err.responseStatus === 'NO' || err.responseStatus === 'BAD' || err.serverResponseCode));
}

function describeError(err) {
  return `${err.name || 'Error'}: ${err.responseText || err.message}`;
}

class Migration {
  constructor({ job, reporter, signal, clientFactory = defaultClientFactory, appLog = NOOP_LOG, jobId = '' }) {
    this.job = job;
    this.rep = reporter;
    this.signal = signal;
    this.clientFactory = clientFactory;
    this.appLog = appLog;
    this.jobId = jobId;
    this.reasons = new Map(); // why messages were refused in the current account: reason -> count
    this.opts = job.options;
    this.src = null;
    this.dst = null;
    this.acc = null;
    this.folderFailed = 0; // server-refused messages of the folder being synced
    this.carryCopied = 0; // copies made by an earlier attempt of the same folder (they match the destination on the retry)
    const DAY_MS = 24 * 3600 * 1000;
    this.dateWindow = {
      since: this.opts.since ? Date.parse(`${this.opts.since}T00:00:00Z`) : null,
      until: this.opts.until ? Date.parse(`${this.opts.until}T00:00:00Z`) + DAY_MS : null, // end of that day, exclusive
    };
  }

  throwIfStopped() {
    if (this.signal.aborted) throw new StopRequested();
  }

  async open(account) {
    await this.close();
    this.src = this.clientFactory(this.job.src, { user: account.src_user, pass: account.src_pass }, this.opts);
    this.dst = this.clientFactory(this.job.dst, { user: account.dst_user, pass: account.dst_pass }, this.opts);
    await this.src.connect();
    await this.dst.connect();
  }

  async close() {
    const clients = [this.src, this.dst].filter(Boolean);
    this.src = this.dst = null;
    await Promise.all(clients.map((c) => c.logout().catch(() => c.close())));
  }

  async runAccount(index) {
    const account = this.job.accounts[index];
    this.acc = this.rep.status.accounts[index];
    this.acc.state = 'running';
    this.rep.status.accountIndex = index + 1;
    this.rep.log(`== Conta ${index + 1}/${this.job.accounts.length}: ${this.acc.label}`);
    const startedAt = Date.now();
    this.reasons = new Map();
    try {
      await this.open(account);
      await this.syncAll(account);
      this.acc.state = this.acc.failed === 0 && this.acc.missing === 0 ? 'done' : 'done_with_errors';
    } catch (err) {
      if (err instanceof StopRequested) {
        this.acc.state = 'stopped';
        throw err;
      }
      this.acc.state = 'error';
      this.acc.error = describeError(err);
      this.rep.log(`ERRO conta: ${this.acc.error}`);
      this.appLog.error('account.error', { jobId: this.jobId, index: index + 1, err });
    } finally {
      await this.close();
      this.rep.flush(true);
      this.logAccount(index, startedAt);
    }
  }

  /** Per-account outcome with the top refusal reasons, so recurring causes show up without reading the job log. */
  logAccount(index, startedAt) {
    const reasons = [...this.reasons.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_LOGGED_REASONS)
      .map(([reason, count]) => ({ reason, count }));
    const { state, copied, skipped, failed, missing, bytes } = this.acc;
    this.appLog.info('account.finished', {
      jobId: this.jobId, index: index + 1, state, durationMs: Date.now() - startedAt, copied, skipped, failed, missing, bytes, reasons,
    });
  }

  async syncAll(account) {
    const srcList = await this.src.list();
    const dstList = await this.dst.list();
    const srcPrefix = detectPrefix(srcList, this.src.namespace && this.src.namespace.prefix);
    const dstPrefix = detectPrefix(dstList, this.dst.namespace && this.dst.namespace.prefix);
    const plan = planFolders(srcList, dstList, { srcPrefix, dstPrefix, exclude: this.opts.exclude, folderMap: this.opts.folderMap || [] });
    const dstPaths = new Set(dstList.map((f) => f.path));
    this.rep.status.folderTotal = plan.length;
    for (const [n, folder] of plan.entries()) {
      this.throwIfStopped();
      this.rep.status.folderIndex = n + 1;
      this.rep.status.folder = folder.src;
      await this.syncFolderIsolated(account, folder, dstPaths);
      this.rep.status.totals.folders += 1;
    }
  }

  /** A folder that keeps failing is logged and counted; the remaining folders still run. */
  async syncFolderIsolated(account, folder, dstPaths) {
    try {
      await this.syncWithRetry(account, folder, dstPaths);
    } catch (err) {
      if (err instanceof StopRequested) throw err;
      this.acc.failed += 1;
      this.rep.status.totals.failed += 1;
      this.rep.log(`ERRO pasta ${folder.src}: ${describeError(err)} (continuando com as restantes)`);
      this.rep.fail({ account: this.acc.label, folder: folder.src, reason: describeError(err) });
      this.appLog.error('folder.failed', { jobId: this.jobId, folderId: hashId(folder.src), err });
      await this.open(account); // the link may be dead after the last attempt
    }
  }

  /** Counters a failed attempt must hand back before the folder is tried again. */
  snapshot() {
    const { acc } = this;
    const { totals } = this.rep.status;
    return {
      acc: { skipped: acc.skipped, failed: acc.failed, missing: acc.missing, copied: acc.copied },
      totals: { skipped: totals.skipped, failed: totals.failed, missing: totals.missing },
      mark: this.rep.mark(),
    };
  }

  restore(before) {
    Object.assign(this.acc, { skipped: before.acc.skipped, failed: before.acc.failed, missing: before.acc.missing });
    Object.assign(this.rep.status.totals, before.totals);
    this.rep.rollback(before.mark);
  }

  async syncWithRetry(account, folder, dstPaths) {
    let carry = 0;
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt += 1) {
      const before = this.snapshot();
      this.carryCopied = carry;
      try {
        await this.syncFolder(folder, dstPaths);
        return;
      } catch (err) {
        if (err instanceof StopRequested || attempt === MAX_RETRIES) throw err;
        carry += this.acc.copied - before.acc.copied; // written before the link dropped; counted as copied once
        this.restore(before); // skipped, failed and missing are recomputed by the next pass
        this.rep.log(`Problema de ligação (${describeError(err)}), tentativa ${attempt}/${MAX_RETRIES}`);
        this.appLog.warn('folder.retry', {
          jobId: this.jobId, folderId: hashId(folder.src), attempt, errorClass: errorClass(err), code: err.code, srcHost: this.job.src.host, dstHost: this.job.dst.host,
        });
        await new Promise((resolve) => setTimeout(resolve, 2000 * attempt * (this.opts.retryDelayScale ?? 1)));
        await this.open(account); // messages already copied are skipped on the next pass
      }
    }
  }

  /** Arrival date (or, failing that, the Date header) against the optional since/until days (UTC, inclusive). */
  withinDateWindow(msg) {
    const { since, until } = this.dateWindow;
    if (since === null && until === null) return true;
    const when = msg.internalDate || (msg.envelope && msg.envelope.date);
    const time = when ? new Date(when).getTime() : Number.NaN;
    if (Number.isNaN(time)) return true; // an unknown date is never a reason to leave a message behind
    return (since === null || time >= since) && (until === null || time < until);
  }

  async listSource(path) {
    const lock = await this.src.getMailboxLock(path, { readOnly: true });
    try {
      const messages = [];
      if (this.src.mailbox.exists > 0) {
        let seen = 0;
        for await (const msg of this.src.fetch('1:*', { uid: true, envelope: true, size: true, internalDate: true })) {
          seen += 1;
          if (this.withinDateWindow(msg)) messages.push({ uid: msg.uid, key: messageKey(msg.envelope), size: msg.size || 0 });
        }
        if (this.dateWindow.since !== null || this.dateWindow.until !== null) {
          this.rep.log(`${path}: filtro de datas aplicado (${messages.length} de ${seen} mensagens)`);
        }
      }
      return messages;
    } finally {
      lock.release();
    }
  }

  async listDestinationKeys(path) {
    const lock = await this.dst.getMailboxLock(path, { readOnly: true });
    try {
      const keys = new Map(); // key -> how many copies the destination already holds
      if (this.dst.mailbox.exists > 0) {
        for await (const msg of this.dst.fetch('1:*', { envelope: true })) {
          const key = messageKey(msg.envelope);
          keys.set(key, (keys.get(key) || 0) + 1);
        }
      }
      return keys;
    } finally {
      lock.release();
    }
  }

  async ensureFolder(path, dstPaths) {
    if (dstPaths.has(path) || this.opts.dryRun) return;
    try {
      await this.dst.mailboxCreate(path);
    } catch (err) {
      if (err.serverResponseCode !== 'ALREADYEXISTS') this.rep.log(`Aviso: CREATE ${path} falhou (${describeError(err)})`);
    }
    await this.dst.mailboxSubscribe(path).catch(() => {});
    dstPaths.add(path);
  }

  selectPending(messages, dstKeys, folderName) {
    const maxBytes = (this.opts.maxSizeMb || 0) * MB;
    const totals = this.rep.status.totals;
    const pending = [];
    const remaining = new Map(dstKeys); // consume one destination copy per source message
    let matched = 0;
    for (const m of messages) {
      if ((remaining.get(m.key) || 0) > 0) {
        matched += 1;
        remaining.set(m.key, remaining.get(m.key) - 1);
        this.acc.skipped += 1;
        totals.skipped += 1;
      } else if (maxBytes && m.size > maxBytes) {
        this.acc.skipped += 1;
        totals.skipped += 1;
        this.rep.log(`${folderName}: uid ${m.uid} ignorado (demasiado grande: ${m.size} bytes)`);
      } else {
        pending.push(m);
      }
    }
    // messages copied by an earlier attempt of this folder match the destination now: they were copied, not skipped
    const credit = Math.min(this.carryCopied, matched);
    this.acc.skipped -= credit;
    totals.skipped -= credit;
    return pending;
  }

  async syncFolder({ src, dst }, dstPaths) {
    this.folderFailed = 0;
    const startedAt = Date.now();
    const messages = await this.listSource(src);
    this.rep.status.msgsDone = 0;
    this.rep.status.msgsTotal = messages.length;
    if (messages.length === 0) {
      this.rep.log(`${src}: vazia`);
      return;
    }
    await this.ensureFolder(dst, dstPaths);
    const dstKeys = dstPaths.has(dst) ? await this.listDestinationKeys(dst) : new Map();
    const pending = this.selectPending(messages, dstKeys, src);
    this.rep.log(`${src} -> ${dst}: ${messages.length} no total, ${pending.length} a copiar`);
    this.rep.status.msgsTotal = pending.length;
    await this.copyAll(src, dst, pending);
    const verification = this.opts.dryRun ? null : await this.verifyFolder(src, dst, messages);
    this.appLog.info('folder.synced', {
      jobId: this.jobId,
      folderId: hashId(src), // the name itself stays out of the application log
      listed: messages.length,
      pending: pending.length,
      durationMs: Date.now() - startedAt,
      refused: this.folderFailed,
      unexplained: verification ? verification.unexplained : null,
      tooLarge: verification ? verification.tooLarge : null,
    });
  }

  /** Re-reads the destination and checks that every source message of the folder is there. */
  async verifyFolder(srcPath, dstPath, messages) {
    const destinationKeys = await this.listDestinationKeys(dstPath);
    const maxBytes = (this.opts.maxSizeMb || 0) * MB;
    const result = compareFolder(messages, destinationKeys, maxBytes);
    // Messages the server refused are already counted as failures; only the rest are silent gaps.
    const unexplained = Math.max(0, result.missing - this.folderFailed);
    this.rep.verify({ account: this.acc.label, folder: srcPath, destinationFolder: dstPath, ...result, unexplained });
    this.acc.missing += unexplained;
    this.rep.status.totals.missing += unexplained;
    this.rep.log(`Verificação ${srcPath}: origem ${result.source}, destino ${result.destination}, `
      + `correspondem ${result.matched}, ignoradas por tamanho ${result.tooLarge}, `
      + `em falta ${result.missing} (${unexplained} sem erro registado)`);
    return { ...result, unexplained };
  }

  async copyAll(srcPath, dstPath, pending) {
    const lock = await this.src.getMailboxLock(srcPath, { readOnly: true });
    let upcoming = this.prefetch(pending[0]);
    try {
      for (let i = 0; i < pending.length; i += 1) {
        this.throwIfStopped();
        const fetched = upcoming;
        upcoming = this.prefetch(pending[i + 1]); // download the next one while this one is being appended
        await this.copyMessage(pending[i], srcPath, dstPath, fetched);
        this.rep.status.msgsDone += 1;
        this.rep.flush();
      }
    } finally {
      // never release the mailbox lock with a download still in flight on it
      if (upcoming) await upcoming.catch(() => {});
      lock.release();
    }
  }

  fetchFull(msg) {
    return this.src.fetchOne(String(msg.uid), { source: true, flags: true, internalDate: true }, { uid: true });
  }

  /** Starts the download early. Source and destination are separate connections, so the two overlap. */
  prefetch(msg) {
    if (!msg || this.opts.dryRun || msg.size > PREFETCH_MAX_BYTES) return null;
    const promise = this.fetchFull(msg);
    promise.catch(() => {}); // a failure surfaces when the message is actually processed
    return promise;
  }

  countCopied(bytes) {
    const totals = this.rep.status.totals;
    this.acc.copied += 1;
    this.acc.bytes += bytes;
    totals.copied += 1;
    totals.bytes += bytes;
  }

  async copyMessage(msg, srcPath, dstPath, fetched = null) {
    if (this.opts.dryRun) {
      this.countCopied(msg.size); // the listing already gave the size: a dry run downloads nothing
      return;
    }
    try {
      const full = await (fetched || this.fetchFull(msg));
      if (!full || !full.source) throw Object.assign(new Error('mensagem não encontrada na origem'), { serverResponseCode: 'NONEXISTENT' });
      const flags = [...(full.flags || [])].filter((f) => f !== '\\Recent');
      const result = await this.dst.append(dstPath, full.source, flags, full.internalDate);
      if (!result) throw Object.assign(new Error('APPEND recusado'), { serverResponseCode: 'REFUSED' });
      this.countCopied(full.source.length);
    } catch (err) {
      if (!isServerRefusal(err)) throw err;
      this.acc.failed += 1;
      this.rep.status.totals.failed += 1;
      this.rep.log(`${srcPath}: uid ${msg.uid} falhou: ${describeError(err)}`);
      const reason = describeError(err).slice(0, REASON_KEY_LENGTH);
      this.reasons.set(reason, (this.reasons.get(reason) || 0) + 1);
      this.rep.fail({ account: this.acc.label, folder: srcPath, uid: msg.uid, reason: describeError(err) });
      this.folderFailed += 1;
    }
  }
}

/** Runs every account of the job; resolves to the final job state. */
async function runMigration({ job, reporter, signal, clientFactory, appLog, jobId }) {
  const migration = new Migration({ job, reporter, signal, clientFactory, appLog, jobId });
  reporter.log(`Job iniciado${job.options.dryRun ? ' (SIMULAÇÃO)' : ''}`);
  try {
    for (let i = 0; i < job.accounts.length; i += 1) {
      migration.throwIfStopped();
      await migration.runAccount(i);
    }
  } catch (err) {
    if (err instanceof StopRequested) {
      reporter.log('Parado pelo utilizador');
      return 'stopped';
    }
    throw err;
  }
  const problem = reporter.status.accounts.some((a) => ['error', 'done_with_errors'].includes(a.state));
  return problem ? 'done_with_errors' : 'done';
}

module.exports = { runMigration, defaultClientFactory, StopRequested };
