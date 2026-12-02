'use strict';

/** In-memory stand-in for ImapFlow, covering only what src/migrator.js calls. */

function buildSource({ id, subject, date = new Date('2024-03-15T10:30:00Z'), body = 'hello' }) {
  const lines = [`Subject: ${subject}`, `Date: ${date.toUTCString()}`, 'From: a@test'];
  if (id) lines.unshift(`Message-ID: ${id}`);
  return Buffer.from(`${lines.join('\r\n')}\r\n\r\n${body}\r\n`);
}

/** Derive the IMAP envelope from real headers, so appended copies keep their identity. */
function parseEnvelope(source) {
  const head = source.toString().split('\r\n\r\n')[0];
  const field = (name) => {
    const m = new RegExp(`^${name}: (.*)$`, 'im').exec(head);
    return m ? m[1].trim() : '';
  };
  return {
    messageId: field('Message-ID') || undefined,
    subject: field('Subject'),
    date: new Date(field('Date')),
    from: [{ address: field('From') }],
  };
}

class FakeServer {
  constructor({ user, pass, prefix = '', delimiter = '.' }) {
    Object.assign(this, { user, pass, prefix, delimiter });
    this.folders = new Map();
    this.faults = { fetchOneConnectionDrops: 0 };
  }

  addFolder(path, specialUse) {
    if (!this.folders.has(path)) this.folders.set(path, { specialUse, flags: new Set(), msgs: [] });
    return this;
  }

  addRaw(path, source, flags = [], internalDate = new Date('2024-03-15T10:30:00Z')) {
    const folder = this.folders.get(path);
    folder.msgs.push({
      uid: folder.msgs.length + 1, source, flags: new Set(flags), internalDate, envelope: parseEnvelope(source),
    });
    return this;
  }

  addMessage(path, spec, flags = []) {
    return this.addRaw(path, buildSource(spec), flags, spec.date);
  }

  subjects(path) {
    return this.folders.get(path).msgs.map((m) => m.envelope.subject).sort();
  }
}

class FakeClient {
  constructor(server, auth) {
    this.server = server;
    this.auth = auth;
    this.mailbox = false;
    this.lockedPath = null;
    this.namespace = { prefix: server.prefix, delimiter: server.delimiter };
  }

  async connect() {
    if (this.auth.user !== this.server.user || this.auth.pass !== this.server.pass) {
      throw Object.assign(new Error('Command failed'), { authenticationFailed: true, responseText: 'Invalid credentials' });
    }
  }

  async logout() {}

  close() {}

  async list() {
    return [...this.server.folders].map(([path, f]) => ({
      path, delimiter: this.server.delimiter, flags: f.flags, specialUse: f.specialUse, listed: true,
    }));
  }

  async getMailboxLock(path) {
    const folder = this.server.folders.get(path);
    if (!folder) throw Object.assign(new Error('no such mailbox'), { responseStatus: 'NO', serverResponseCode: 'NONEXISTENT' });
    this.lockedPath = path;
    this.mailbox = { exists: folder.msgs.length };
    return { release: () => {} };
  }

  async* fetch() {
    for (const m of this.server.folders.get(this.lockedPath).msgs) {
      yield { uid: m.uid, envelope: m.envelope, size: m.source.length, internalDate: m.internalDate };
    }
  }

  async fetchOne(uid) {
    if (this.server.faults.fetchOneConnectionDrops > 0) {
      this.server.faults.fetchOneConnectionDrops -= 1;
      throw Object.assign(new Error('Connection reset'), { code: 'ECONNRESET' });
    }
    const m = this.server.folders.get(this.lockedPath).msgs.find((x) => x.uid === Number(uid));
    return m ? { source: m.source, flags: m.flags, internalDate: m.internalDate } : false;
  }

  async append(path, source, flags, internalDate) {
    if (!this.server.folders.has(path)) {
      throw Object.assign(new Error('no such mailbox'), { responseStatus: 'NO', serverResponseCode: 'TRYCREATE' });
    }
    this.server.addRaw(path, source, flags, internalDate);
    return { destination: path };
  }

  async mailboxCreate(path) {
    if (this.server.folders.has(path)) {
      throw Object.assign(new Error('exists'), { responseStatus: 'NO', serverResponseCode: 'ALREADYEXISTS' });
    }
    this.server.addFolder(path);
    return { path, created: true };
  }

  async mailboxSubscribe() {
    return true;
  }
}

/** clientFactory keyed by endpoint host: factoryFor({ 'src.test': srcServer, 'dst.test': dstServer }). */
function factoryFor(servers) {
  return (endpoint, auth) => new FakeClient(servers[endpoint.host], auth);
}

module.exports = { FakeServer, FakeClient, factoryFor, buildSource };
