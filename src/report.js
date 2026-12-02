'use strict';

// Semicolon-separated with a BOM: this is what Excel in a Portuguese locale opens correctly.
const DELIMITER = ';';
const BOM = '﻿';
const HEADER = ['conta', 'estado', 'copiados', 'ignorados', 'falhas', 'em falta', 'bytes', 'erro'];
const DETAIL_HEADER = ['tipo', 'conta', 'pasta', 'uid', 'origem', 'destino', 'correspondem', 'ignoradas por tamanho', 'em falta', 'motivo'];

/** Quotes a cell and neutralises spreadsheet formulas (a user name could start with = + - @). */
function cell(value) {
  const text = String(value === undefined || value === null ? '' : value);
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /["\n\r;]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

const line = (values) => values.map(cell).join(DELIMITER);

/** CSV report of one job: a row per account plus a totals row. */
function buildReport(status) {
  const accounts = status.accounts || [];
  const totals = status.totals || {};
  const rows = [HEADER];
  accounts.forEach((a) => rows.push([a.label, a.state, a.copied, a.skipped, a.failed, a.missing || 0, a.bytes, a.error]));
  rows.push(['TOTAL', status.state, totals.copied, totals.skipped, totals.failed, totals.missing || 0, totals.bytes, status.message]);
  return `${BOM}${rows.map(line).join('\r\n')}\r\n`;
}

function verificationNote(entry, failedKeys) {
  if (entry.unexplained > 0) {
    // uids that already have a failure row are explained; list only the silent gaps
    const silent = (entry.missingUids || []).filter((uid) => !failedKeys.has(`${entry.account}|${entry.folder}|${uid}`));
    return `${entry.unexplained} sem erro registado; uids: ${silent.join(' ')}`;
  }
  return entry.missing > 0 ? 'em falta por falha já registada' : 'OK';
}

/** CSV with one row per verified folder and one per failed message/folder. */
function buildDetailReport({ verification = [], failures = [] }) {
  const rows = [DETAIL_HEADER];
  const failedKeys = new Set(failures.map((f) => `${f.account}|${f.folder}|${f.uid}`));
  verification.forEach((v) => rows.push([
    'verificação', v.account, v.folder, '', v.source, v.destination, v.matched, v.tooLarge, v.missing, verificationNote(v, failedKeys),
  ]));
  failures.forEach((f) => rows.push(['falha', f.account, f.folder, f.uid, '', '', '', '', '', f.reason]));
  return `${BOM}${rows.map(line).join('\r\n')}\r\n`;
}

module.exports = { buildReport, buildDetailReport };
