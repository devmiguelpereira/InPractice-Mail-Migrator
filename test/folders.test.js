'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { detectPrefix, mapFolder, planFolders, messageKey, isExcluded } = require('../src/folders');

const folder = (path, delimiter = '.', specialUse, flags = []) => ({ path, delimiter, specialUse, flags: new Set(flags) });

test('detectPrefix trusts NAMESPACE, else infers INBOX. prefix', () => {
  assert.equal(detectPrefix([], 'INBOX.'), 'INBOX.');
  assert.equal(detectPrefix([], ''), '');
  assert.equal(detectPrefix([folder('INBOX'), folder('INBOX.Sent'), folder('INBOX.Trash')]), 'INBOX.');
  assert.equal(detectPrefix([folder('INBOX'), folder('Sent'), folder('INBOX.Sub')]), '');
  assert.equal(detectPrefix([folder('INBOX')]), '');
});

test('mapFolder converts delimiters and adds/removes prefixes', () => {
  assert.equal(mapFolder('inbox', '/', '.', '', 'INBOX.'), 'INBOX');
  assert.equal(mapFolder('Work/2020', '/', '.', '', 'INBOX.'), 'INBOX.Work.2020');
  assert.equal(mapFolder('INBOX.Work', '.', '/', 'INBOX.', ''), 'Work');
  assert.equal(mapFolder('INBOX/Sub', '/', '.', '', 'INBOX.'), 'INBOX.Sub');
  assert.equal(mapFolder('v1.2/notes', '/', '.', '', ''), 'v1_2.notes');
});

test('isExcluded supports * and ? case-insensitively', () => {
  assert.equal(isExcluded('Spam', ['spam']), true);
  assert.equal(isExcluded('Archive/2019', ['archive/*']), true);
  assert.equal(isExcluded('Archive', ['archive/*']), false);
  assert.equal(isExcluded('a.b', ['a?b']), true);
  assert.equal(isExcluded('axb', ['a.b']), false); // dot is literal
});

test('messageKey prefers Message-ID and falls back to a stable hash', () => {
  assert.equal(messageKey({ messageId: ' <a@b> ' }), 'id:<a@b>');
  const a = messageKey({ subject: 'Hi', date: new Date('2024-01-01T00:00:00Z'), from: [{ address: 'X@Y' }] });
  const b = messageKey({ subject: 'hi', date: new Date('2024-01-01T00:00:00Z'), from: [{ address: 'x@y' }] });
  assert.equal(a, b);
  assert.match(a, /^h:[a-f0-9]{40}$/);
  assert.match(messageKey(undefined), /^h:/);
});

test('planFolders maps roles, skips \\Noselect and excluded folders', () => {
  const src = [
    folder('INBOX'), folder('Sent Items', '.', '\\Sent'), folder('Spam', '.', '\\Junk'),
    folder('Old', '.', undefined, ['\\Noselect']), folder('Skip.Me'), folder('Work.2020'),
  ];
  const dst = [folder('INBOX'), folder('INBOX.Sent', '.', '\\Sent'), folder('INBOX.Junk', '.', '\\Junk')];
  const plan = planFolders(src, dst, { srcPrefix: '', dstPrefix: 'INBOX.', exclude: ['skip.*'] });
  assert.deepEqual(plan, [
    { src: 'INBOX', dst: 'INBOX' },
    { src: 'Sent Items', dst: 'INBOX.Sent' },
    { src: 'Spam', dst: 'INBOX.Junk' },
    { src: 'Work.2020', dst: 'INBOX.Work.2020' },
  ]);
});

test('planFolders keeps the source name when the destination has no matching role', () => {
  const plan = planFolders([folder('Drafts', '/', '\\Drafts')], [folder('INBOX', '/')], {});
  assert.deepEqual(plan, [{ src: 'Drafts', dst: 'Drafts' }]);
});

test('messageKey tolerates an invalid Date header', () => {
  assert.match(messageKey({ subject: 'x', date: new Date('not a date') }), /^h:/);
});

test('planFolders maps Gmail system folders to roles and skips its virtual views', () => {
  const src = [
    folder('INBOX', '/'), folder('[Gmail]', '/', undefined, ['\\Noselect']),
    folder('[Gmail]/Sent Mail', '/', '\\Sent'), folder('[Gmail]/Drafts', '/', '\\Drafts'),
    folder('[Gmail]/All Mail', '/', '\\All'), folder('[Gmail]/Starred', '/', '\\Flagged'),
    folder('[Gmail]/Important', '/', '\\Important'), folder('[Gmail]/Chats', '/'),
    folder('Clients/Acme', '/'),
  ];
  const dst = [folder('INBOX', '.'), folder('INBOX.Sent', '.', '\\Sent'), folder('INBOX.Drafts', '.', '\\Drafts')];
  const plan = planFolders(src, dst, { srcPrefix: '', dstPrefix: 'INBOX.' });
  assert.deepEqual(plan, [
    { src: 'INBOX', dst: 'INBOX' },
    { src: '[Gmail]/Sent Mail', dst: 'INBOX.Sent' },
    { src: '[Gmail]/Drafts', dst: 'INBOX.Drafts' },
    { src: '[Gmail]/Chats', dst: 'INBOX.Chats' },
    { src: 'Clients/Acme', dst: 'INBOX.Clients.Acme' },
  ]);
});

test('manual folder rules win over roles, match case-insensitively, merge targets and use "/" for subfolders', () => {
  const sent = String.fromCharCode(92) + 'Sent';
  const src = [folder('INBOX'), folder('Clientes'), folder('Sent Items', '.', sent), folder('A'), folder('B')];
  const dst = [folder('INBOX'), folder('INBOX.Sent', '.', sent)];
  const folderMap = [
    { from: 'clientes', to: 'Arquivo/Clientes' },
    { from: 'Sent Items', to: 'Enviados' },
    { from: 'A', to: 'Junto' },
    { from: 'B', to: 'Junto' },
  ];
  const plan = planFolders(src, dst, { srcPrefix: '', dstPrefix: 'INBOX.', folderMap });
  assert.deepEqual(plan, [
    { src: 'INBOX', dst: 'INBOX' },
    { src: 'Clientes', dst: 'INBOX.Arquivo.Clientes' },
    { src: 'Sent Items', dst: 'INBOX.Enviados' }, // the manual rule beats the \Sent role match
    { src: 'A', dst: 'INBOX.Junto' },
    { src: 'B', dst: 'INBOX.Junto' },
  ]);
});

test('a manual rule can use the path without the source prefix, and can rescue a Gmail virtual folder', () => {
  const noselect = [String.fromCharCode(92) + 'Noselect'];
  const prefixed = planFolders([folder('INBOX.Work', '.')], [folder('INBOX', '.')], {
    srcPrefix: 'INBOX.', dstPrefix: 'INBOX.', folderMap: [{ from: 'Work', to: 'Trabalho' }],
  });
  assert.deepEqual(prefixed, [{ src: 'INBOX.Work', dst: 'INBOX.Trabalho' }]);
  const all = String.fromCharCode(92) + 'All';
  const gmail = planFolders(
    [folder('[Gmail]', '/', undefined, noselect), folder('[Gmail]/All Mail', '/', all)],
    [folder('INBOX', '.')],
    { srcPrefix: '', dstPrefix: 'INBOX.', folderMap: [{ from: '[Gmail]/All Mail', to: 'Arquivo/Tudo' }] },
  );
  assert.deepEqual(gmail, [{ src: '[Gmail]/All Mail', dst: 'INBOX.Arquivo.Tudo' }]);
});
