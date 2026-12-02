'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { validateJobInput } = require('../src/validate');

const config = { allowedPorts: [143, 993], maxAccounts: 200, allowPrivateHosts: true };
const lookup = async () => [{ address: '203.0.113.5' }];
const body = (options = {}) => ({
  src: { host: '127.0.0.1', port: 993, security: 'ssl' },
  dst: { host: '127.0.0.2', port: 993, security: 'ssl' },
  accounts: [{ src_user: 'a', src_pass: 'b', dst_user: 'c', dst_pass: 'd' }],
  options,
});

test('the date window is optional and accepts real calendar days', async () => {
  const none = await validateJobInput(body(), config, lookup);
  assert.deepEqual([none.options.since, none.options.until], [null, null]);
  const some = await validateJobInput(body({ since: '2024-02-29', until: '2024-12-31' }), config, lookup);
  assert.deepEqual([some.options.since, some.options.until], ['2024-02-29', '2024-12-31']);
});

test('impossible or malformed dates and inverted windows are refused', async () => {
  for (const options of [{ since: '2024-02-31' }, { until: '2023-02-29' }, { since: '2024-1-5' }, { since: 'ontem' }]) {
    await assert.rejects(validateJobInput(body(options), config, lookup), { status: 422 });
  }
  await assert.rejects(validateJobInput(body({ since: '2024-06-01', until: '2024-01-01' }), config, lookup), { status: 422 });
});

test('the folder exclusion list can hold a whole folder picker selection', async () => {
  const names = Array.from({ length: 300 }, (_, i) => `Pasta ${i}`).join('\n');
  const result = await validateJobInput(body({ exclude: names }), config, lookup);
  assert.equal(result.options.exclude.length, 300);
});

test('folder mapping rules are parsed, and a malformed line is an error rather than ignored', async () => {
  const ok = await validateJobInput(body({ folderMap: 'Clientes => Arquivo/Clientes\n\n  A=>B  ' }), config, lookup);
  assert.deepEqual(ok.options.folderMap, [{ from: 'Clientes', to: 'Arquivo/Clientes' }, { from: 'A', to: 'B' }]);
  assert.deepEqual((await validateJobInput(body(), config, lookup)).options.folderMap, []);
  for (const bad of ['sem seta', 'so origem =>', '=> so destino', 'a => b => c']) {
    await assert.rejects(validateJobInput(body({ folderMap: bad }), config, lookup), { status: 422 });
  }
});

test('IPv6 ranges that can reach internal addresses (NAT64, 6to4, IPv4-compatible) are treated as private', () => {
  const { isPrivateAddress } = require('../src/validate');
  assert.equal(isPrivateAddress('64:ff9b::7f00:1'), true);
  assert.equal(isPrivateAddress('2002:7f00:1::'), true);
  assert.equal(isPrivateAddress('::7f00:1'), true);
  assert.equal(isPrivateAddress('2001:4860:4860::8888'), false); // a public resolver stays allowed
});
