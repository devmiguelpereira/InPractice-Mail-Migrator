'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadConfig } = require('../src/config');
const { Settings } = require('../src/settings');

function make(extraEnv = {}, onChange = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-set-'));
  const config = loadConfig({ DATA_DIR: dir, APP_SECRET: 's', ...extraEnv });
  const file = path.join(dir, 'settings.json');
  return { dir, file, config, settings: new Settings({ file, config, onChange }) };
}

test('an update is validated, applied to the live config and persisted as an override', () => {
  const changes = [];
  const { settings, config, file } = make({}, (keys) => changes.push(keys));
  const result = settings.update({ maxConcurrentJobs: 4, logLevel: 'warn', sessionTtlHours: 2 });
  assert.deepEqual(result.changed.sort(), ['logLevel', 'maxConcurrentJobs', 'sessionTtlHours']);
  assert.deepEqual([config.maxConcurrentJobs, config.logLevel, config.sessionTtlMs], [4, 'warn', 2 * 3600 * 1000]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { maxConcurrentJobs: 4, logLevel: 'warn', sessionTtlHours: 2 });
  assert.equal(changes.length, 1);
});

test('values equal to the environment default are not kept as overrides', () => {
  const { settings, file } = make();
  settings.update({ maxConcurrentJobs: 5 });
  settings.update({ maxConcurrentJobs: 2 }); // 2 is the default
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {});
  assert.deepEqual(settings.snapshot().overridden, []);
});

test('out-of-range, unknown and malformed values are refused and nothing is half applied', () => {
  const { settings, config } = make();
  const bad = [{ maxConcurrentJobs: 0 }, { maxConcurrentJobs: 11 }, { maxConcurrentJobs: 1.5 }, { logLevel: 'verbose' }, { nope: 1 }, { credentialsTtlHours: 'abc' }];
  bad.forEach((patch) => assert.throws(() => settings.update(patch), { status: 422 }));
  assert.throws(() => settings.update({ maxConcurrentJobs: 6, logLevel: 'loud' }), { status: 422 });
  assert.equal(config.maxConcurrentJobs, 2); // the valid half of the last patch was not applied
});

test('saved overrides survive a restart; a corrupt or out-of-range file is ignored', () => {
  const first = make();
  first.settings.update({ credentialsTtlHours: 48, logRetentionDays: 30 });
  const config = loadConfig({ DATA_DIR: first.dir, APP_SECRET: 's' });
  new Settings({ file: first.file, config });
  assert.deepEqual([config.credentialsTtlHours, config.logRetentionDays], [48, 30]);

  fs.writeFileSync(first.file, JSON.stringify({ maxConcurrentJobs: 999, logLevel: 'info', unknown: 1 }));
  const again = loadConfig({ DATA_DIR: first.dir, APP_SECRET: 's' });
  new Settings({ file: first.file, config: again });
  assert.equal(again.maxConcurrentJobs, 2); // 999 is out of range, so the default stays

  fs.writeFileSync(first.file, 'not json');
  const corrupt = loadConfig({ DATA_DIR: first.dir, APP_SECRET: 's' });
  assert.doesNotThrow(() => new Settings({ file: first.file, config: corrupt }));
});
