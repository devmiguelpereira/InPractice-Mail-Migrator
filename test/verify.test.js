'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { compareFolder } = require('../src/verify');

const msg = (uid, key, size = 10) => ({ uid, key, size });

test('everything present: all messages match and nothing is missing', () => {
  const result = compareFolder([msg(1, 'a'), msg(2, 'b')], new Map([['a', 1], ['b', 1], ['extra', 1]]), 0);
  assert.deepEqual(result, { source: 2, destination: 3, matched: 2, tooLarge: 0, missing: 0, missingUids: [] });
});

test('identical keys consume one destination copy each, so a lost duplicate is found', () => {
  const result = compareFolder([msg(1, 'same'), msg(2, 'same')], new Map([['same', 1]]), 0);
  assert.equal(result.matched, 1);
  assert.equal(result.missing, 1);
  assert.deepEqual(result.missingUids, [2]);
});

test('messages above the size limit are reported apart from real gaps', () => {
  const result = compareFolder([msg(1, 'a', 5), msg(2, 'big', 5000), msg(3, 'gone', 5)], new Map([['a', 1]]), 1000);
  assert.deepEqual({ matched: result.matched, tooLarge: result.tooLarge, missing: result.missing }, { matched: 1, tooLarge: 1, missing: 1 });
  assert.deepEqual(result.missingUids, [3]);
});
