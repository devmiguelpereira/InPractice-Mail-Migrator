'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AppLog, errorClass, maskIp, hashId } = require('../src/applog');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mm-log-'));
const readLines = (dir) => fs.readdirSync(dir).sort()
  .flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));

test('secrets are redacted, e-mails masked and server paths hidden', () => {
  const dir = tmp();
  const log = new AppLog({ dir });
  const err = new Error('boom for ana.silva@cliente.ao');
  err.stack = `Error: boom\n    at run (${process.cwd()}/src/a.js:1:1)`;
  log.info('test', { password: 'p4ss', src_pass: 'q', cookie: 'c', nested: { token: 't', ok: 1 }, note: 'write to ana.silva@cliente.ao', err });
  const [rec] = readLines(dir);
  assert.equal(rec.password, '[redacted]');
  assert.equal(rec.src_pass, '[redacted]');
  assert.equal(rec.cookie, '[redacted]');
  assert.deepEqual(rec.nested, { token: '[redacted]', ok: 1 });
  assert.equal(rec.note, 'write to a***@cliente.ao');
  assert.equal(rec.err.message, 'boom for a***@cliente.ao');
  assert.equal(rec.err.stack.includes(process.cwd()), false);
  assert.ok(rec.err.stack.includes('<app>'));
  assert.deepEqual([rec.type, rec.event, rec.level], ['log', 'test', 'info']);
});

test('records below the configured level are dropped', () => {
  const dir = tmp();
  const log = new AppLog({ dir, level: 'warn' });
  log.info('quiet');
  log.warn('loud');
  assert.deepEqual(readLines(dir).map((r) => r.event), ['loud']);
});

test('a new day starts a new file and old files are pruned after the retention period', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'app-2020-01-01.jsonl'), '{}\n');
  fs.writeFileSync(path.join(dir, 'unrelated.txt'), 'keep');
  let now = Date.parse('2026-03-10T12:00:00Z');
  const log = new AppLog({ dir, retentionDays: 14, now: () => now });
  log.info('day one');
  now += 24 * 3600 * 1000;
  log.info('day two');
  const files = fs.readdirSync(dir).sort();
  assert.deepEqual(files, ['app-2026-03-10.jsonl', 'app-2026-03-11.jsonl', 'unrelated.txt']);
});

test('the daily size cap stops ordinary lines but still lets errors through, with one marker', () => {
  const dir = tmp();
  const log = new AppLog({ dir, maxBytesPerDay: 600 });
  for (let i = 0; i < 30; i += 1) log.info('noise', { i, pad: 'x'.repeat(40) });
  log.error('important', { detail: 'kept' });
  const events = readLines(dir).map((r) => r.event);
  assert.equal(events.filter((e) => e === 'log.truncated').length, 1);
  assert.ok(events.filter((e) => e === 'noise').length < 30);
  assert.ok(events.includes('important'));
});

test('readRecent returns the newest lines, oldest first, always cut at a line boundary', () => {
  const dir = tmp();
  const log = new AppLog({ dir });
  for (let i = 0; i < 5; i += 1) log.info('n', { i, pad: 'y'.repeat(60) });
  const all = log.readRecent({ days: 7 }).split('\n').filter(Boolean).map((l) => JSON.parse(l).i);
  assert.deepEqual(all, [0, 1, 2, 3, 4]);
  const cut = log.readRecent({ days: 7, maxBytes: 300 }).split('\n').filter(Boolean).map((l) => JSON.parse(l).i);
  assert.ok(cut.length >= 1 && cut.length < 5);
  assert.equal(cut[cut.length - 1], 4);
});

test('helpers: ip masking, folder hashing and error classes', () => {
  assert.equal(maskIp('203.0.113.77'), '203.0.113.x');
  assert.equal(maskIp('::ffff:10.1.2.3'), '10.1.2.x');
  assert.equal(maskIp('2001:db8:abcd:1::5'), '2001:db8:abcd::');
  assert.equal(maskIp(undefined), '?');
  assert.match(hashId('Clientes/ACME'), /^[0-9a-f]{8}$/);
  assert.equal(hashId('a'), hashId('a'));
  assert.equal(errorClass({ authenticationFailed: true }), 'auth');
  assert.equal(errorClass({ code: 'ECONNRESET' }), 'network');
  assert.equal(errorClass({ code: 'ETIMEDOUT' }), 'timeout');
  assert.equal(errorClass({ code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }), 'certificate');
  assert.equal(errorClass({ responseStatus: 'NO' }), 'server_refusal');
  assert.equal(errorClass(new Error('x')), 'other');
});

test('tail with "after" keeps entries that share the last timestamp, so polling never skips one', () => {
  const dir = tmp();
  const fixed = Date.parse('2026-03-10T12:00:00.000Z');
  const log = new AppLog({ dir, now: () => fixed });
  log.info('first');
  const after = new Date(fixed).toISOString();
  log.info('second'); // written in the same millisecond
  assert.deepEqual(log.tail({ after }).map((e) => e.event), ['first', 'second']);
});

test('authentication events may exceed the daily cap, ordinary lines may not', () => {
  const dir = tmp();
  const log = new AppLog({ dir, maxBytesPerDay: 400 });
  for (let i = 0; i < 20; i += 1) log.info('noise', { i, pad: 'x'.repeat(40) });
  log.warn('auth.failed', { ip: '1.2.3.x' });
  const events = readLines(dir).map((r) => r.event);
  assert.ok(events.includes('auth.failed'));
  assert.ok(events.filter((e) => e === 'noise').length < 20);
});
