'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadConfig } = require('../src/config');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mm-cfg-'));

test('APP_SECRET wins and nothing is written next to the data', () => {
  const dir = tmp();
  const config = loadConfig({ DATA_DIR: dir, APP_SECRET: 'from-env' });
  assert.equal(config.secret, 'from-env');
  assert.equal(fs.existsSync(path.join(dir, '.secret')), false);
});

test('on a first run a key is created once with owner-only permissions and then reused', () => {
  const dir = tmp();
  const first = loadConfig({ DATA_DIR: dir }).secret;
  assert.ok(first.length >= 32);
  const file = path.join(dir, '.secret');
  assert.equal(fs.readFileSync(file, 'utf8'), first);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(loadConfig({ DATA_DIR: dir }).secret, first);
});

test('an empty or unreadable key file is an error, never a silently new key', () => {
  const emptyDir = tmp();
  fs.writeFileSync(path.join(emptyDir, '.secret'), '');
  assert.throws(() => loadConfig({ DATA_DIR: emptyDir }), /vazio/);

  const brokenDir = tmp();
  fs.mkdirSync(path.join(brokenDir, '.secret')); // reading a directory fails with EISDIR, not ENOENT
  assert.throws(() => loadConfig({ DATA_DIR: brokenDir }), /Não foi possível ler/);
});

test('the session length and the runtime settings are plain, mutable config values', () => {
  const config = loadConfig({ DATA_DIR: tmp(), APP_SECRET: 's', SESSION_TTL_HOURS: '3' });
  assert.equal(config.sessionTtlMs, 3 * 3600 * 1000);
  config.maxConcurrentJobs = 4;
  assert.equal(config.maxConcurrentJobs, 4);
});
