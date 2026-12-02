'use strict';

const crypto = require('node:crypto');

const SKIP_FLAGS = ['\\noselect', '\\nonexistent'];

// Gmail exposes system folders under "[Gmail]/" (or "[Google Mail]/"). "All Mail", "Starred" and
// "Important" are views over mail that already lives in other folders: copying them would duplicate it.
const GMAIL_CONTAINER = /^\[(gmail|google mail)\]/i;
const GMAIL_VIRTUAL_ROLES = ['\\All', '\\Flagged', '\\Important'];

function stripGmailContainer(path, delimiter) {
  const delim = delimiter || '/';
  const parts = path.split(delim);
  return GMAIL_CONTAINER.test(parts[0]) && parts.length > 1 ? parts.slice(1).join(delim) : path;
}

/**
 * Personal-namespace prefix of a server, e.g. "INBOX." on cPanel/Dovecot, "" on Gmail.
 * Uses the NAMESPACE answer when available, otherwise infers it from the folder list.
 */
function detectPrefix(list, namespacePrefix) {
  if (typeof namespacePrefix === 'string') return namespacePrefix;
  const others = list.filter((f) => f.path.toUpperCase() !== 'INBOX');
  if (others.length === 0) return '';
  const delim = others[0].delimiter || '/';
  const inboxPrefix = `INBOX${delim}`;
  return others.every((f) => f.path.startsWith(inboxPrefix)) ? inboxPrefix : '';
}

function stripPrefix(path, prefix) {
  return prefix && path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

/** Translate a source folder path into the destination's naming scheme. */
function mapFolder(path, srcDelim, dstDelim, srcPrefix, dstPrefix) {
  if (path.toUpperCase() === 'INBOX') return 'INBOX';
  const rel = stripPrefix(path, srcPrefix);
  const parts = srcDelim ? rel.split(srcDelim) : [rel];
  const out = parts.map((p) => p.split(dstDelim).join('_')).join(dstDelim);
  const alreadyUnderInbox = out.toUpperCase().startsWith(`INBOX${dstDelim}`);
  if (dstPrefix && !alreadyUnderInbox && !out.startsWith(dstPrefix)) return dstPrefix + out;
  return out;
}

function globToRegExp(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

function isExcluded(path, patterns) {
  return patterns.some((p) => globToRegExp(p).test(path));
}

function isSelectable(folder) {
  const flags = [...(folder.flags || [])].map((f) => f.toLowerCase());
  return !SKIP_FLAGS.some((f) => flags.includes(f));
}

/**
 * Build [{src, dst}] pairs. Special-use folders (\Sent, \Trash...) are matched to the
 * destination's folder with the same role, so "Sent Items" lands in "INBOX.Sent".
 */
function planFolders(srcList, dstList, options = {}) {
  const { srcPrefix = '', dstPrefix = '', exclude = [] } = options;
  const dstDelim = (dstList[0] && dstList[0].delimiter) || '/';
  const dstByRole = new Map();
  for (const f of dstList) {
    const rel = stripPrefix(f.path, dstPrefix);
    if (f.specialUse && !rel.includes(f.delimiter) && !dstByRole.has(f.specialUse)) {
      dstByRole.set(f.specialUse, f.path);
    }
  }
  const gmail = srcList.some((f) => GMAIL_CONTAINER.test(f.path));
  const plan = [];
  for (const f of srcList) {
    if (!isSelectable(f) || isExcluded(f.path, exclude)) continue;
    if (gmail && GMAIL_VIRTUAL_ROLES.includes(f.specialUse)) continue;
    // Gmail nests its system folders under "[Gmail]/": treat them as top-level so roles still match.
    const path = gmail ? stripGmailContainer(f.path, f.delimiter) : f.path;
    const rel = stripPrefix(path, srcPrefix);
    const topLevel = !rel.includes(f.delimiter || '/');
    const roleTarget = topLevel && path.toUpperCase() !== 'INBOX' && f.specialUse
      ? dstByRole.get(f.specialUse)
      : undefined;
    plan.push({
      src: f.path,
      dst: roleTarget || mapFolder(path, f.delimiter, dstDelim, srcPrefix, dstPrefix),
    });
  }
  return plan;
}

/** Identity used to recognise a message that already exists at the destination. */
function messageKey(envelope = {}) {
  const id = (envelope.messageId || '').trim();
  if (id) return `id:${id}`;
  const parsed = envelope.date ? new Date(envelope.date) : null;
  const date = parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : ''; // invalid Date headers must not throw
  const from = (envelope.from && envelope.from[0] && envelope.from[0].address) || '';
  const raw = [date, envelope.subject || '', from].join('|').toLowerCase();
  return `h:${crypto.createHash('sha1').update(raw).digest('hex')}`;
}

module.exports = { detectPrefix, mapFolder, planFolders, messageKey, globToRegExp, isExcluded, isSelectable };
