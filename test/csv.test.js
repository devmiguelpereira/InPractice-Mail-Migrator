'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseAccountsCsv } = require('../public/csv');

test('parses a headerless CSV in column order', () => {
  const { accounts, errors } = parseAccountsCsv('a@old,p1,a@new,p2\nb@old,p3,b@new,p4\n');
  assert.deepEqual(errors, []);
  assert.deepEqual(accounts[1], { src_user: 'b@old', src_pass: 'p3', dst_user: 'b@new', dst_pass: 'p4' });
});

test('uses the header to map columns in any order, with semicolons and a BOM', () => {
  const csv = '\uFEFFdst_user;dst_pass;src_user;src_pass\r\nnew@x;np;old@x;op\r\n';
  const { accounts, errors } = parseAccountsCsv(csv);
  assert.deepEqual(errors, []);
  assert.deepEqual(accounts, [{ src_user: 'old@x', src_pass: 'op', dst_user: 'new@x', dst_pass: 'np' }]);
});

test('quoted passwords keep delimiters, quotes and spaces', () => {
  const { accounts } = parseAccountsCsv('a@old,"p,1;""x"" ",a@new,"q\n2"\n');
  assert.equal(accounts[0].src_pass, 'p,1;"x" ');
  assert.equal(accounts[0].dst_pass, 'q\n2');
});

test('reports lines with missing values and still returns the valid ones', () => {
  const { accounts, errors } = parseAccountsCsv('src_user,src_pass,dst_user,dst_pass\na,b,c,d\na,b,c\n');
  assert.equal(accounts.length, 1);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /Linha 3/);
});

test('an empty file is an error', () => {
  assert.deepEqual(parseAccountsCsv(''), { accounts: [], errors: ['O ficheiro está vazio'] });
});
