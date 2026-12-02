'use strict';

// CSV import for the accounts table. Loaded by the browser and by the unit tests.
(function csvModule(root) {
  const COLUMNS = ['src_user', 'src_pass', 'dst_user', 'dst_pass'];
  const DELIMITERS = [',', ';', '\t'];

  /** Picks the delimiter that appears most often outside quotes on the first line. */
  function detectDelimiter(text) {
    const firstLine = text.split(/\r?\n/, 1)[0];
    const counts = new Map(DELIMITERS.map((d) => [d, 0]));
    let quoted = false;
    for (const ch of firstLine) {
      if (ch === '"') quoted = !quoted;
      else if (!quoted && counts.has(ch)) counts.set(ch, counts.get(ch) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
  }

  /** RFC 4180 style parser: quoted fields may hold delimiters, line breaks and "" escapes. */
  function parseRows(text, delimiter) {
    const rows = [];
    let row = [];
    let field = '';
    let quoted = false;
    const endRow = () => {
      row.push(field);
      field = '';
      if (row.some((cell) => cell !== '')) rows.push(row);
      row = [];
    };
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (quoted) {
        if (ch === '"' && text[i + 1] === '"') { field += '"'; i += 1; } else if (ch === '"') quoted = false;
        else field += ch;
      } else if (ch === '"' && field === '') quoted = true;
      else if (ch === delimiter) { row.push(field); field = ''; } else if (ch === '\n') endRow();
      else if (ch !== '\r') field += ch;
    }
    endRow();
    return rows;
  }

  /** Header row (any column order) is optional; without one the order is the COLUMNS order. */
  function columnOrder(firstRow) {
    const names = firstRow.map((cell) => cell.trim().toLowerCase());
    return COLUMNS.every((c) => names.includes(c)) ? COLUMNS.map((c) => names.indexOf(c)) : null;
  }

  /** @returns {{accounts: Array<Object>, errors: string[]}} */
  function parseAccountsCsv(input) {
    const text = String(input || '').replace(/^﻿/, '');
    const rows = parseRows(text, detectDelimiter(text));
    if (rows.length === 0) return { accounts: [], errors: ['O ficheiro está vazio'] };
    const order = columnOrder(rows[0]);
    const dataRows = order ? rows.slice(1) : rows;
    const offset = order ? 2 : 1;
    const accounts = [];
    const errors = [];
    dataRows.forEach((cells, index) => {
      const picked = (order || [0, 1, 2, 3]).map((position) => cells[position]);
      if (picked.some((value) => value === undefined || value === '')) {
        errors.push(`Linha ${index + offset}: faltam valores (esperadas 4 colunas: ${COLUMNS.join(', ')})`);
        return;
      }
      accounts.push({
        src_user: picked[0].trim(), src_pass: picked[1], dst_user: picked[2].trim(), dst_pass: picked[3],
      });
    });
    return { accounts, errors };
  }

  const api = { parseAccountsCsv, COLUMNS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.csvImport = api;
}(typeof window !== 'undefined' ? window : globalThis));
