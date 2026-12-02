'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { analyze, render } = require('../scripts/analyze-log');

let tick = 0;
const log = (event, data = {}, level = 'info') => JSON.stringify({
  type: 'log', ts: new Date(Date.UTC(2026, 2, 10, 12, 0, tick++)).toISOString(), level, event, ...data,
});
const metaLine = JSON.stringify({ type: 'meta', generatedAt: '2026-03-10T13:00:00Z', app: { name: 'mailmigrate-node', version: '1.0.0', node: 'v24' } });
const titles = (text) => analyze(text).findings.map((f) => f.title);

const healthy = () => [
  metaLine,
  log('app.start'),
  ...Array.from({ length: 6 }, () => log('metrics', { rssMb: 90, lagP95Ms: 4, lagMaxMs: 20, load1: 0.3 })),
  log('job.started', { trigger: 'user' }),
  log('folder.synced', { durationMs: 4000, listed: 100, pending: 100 }),
  log('job.finished', { state: 'done', msgsPerMin: 400, mbPerMin: 25, totals: { copied: 900 } }),
  log('http.request', { method: 'POST', route: '/api/jobs', status: 200, ms: 40 }),
  log('app.shutdown'),
].join('\n');

test('a healthy period produces no findings', () => {
  const result = analyze(healthy());
  assert.deepEqual(result.findings, []);
  assert.match(render(result), /Nada a assinalar/);
});

test('crashes, unclean restarts, memory growth and a stalled event loop are reported as high or medium findings', () => {
  const lines = [
    metaLine,
    log('app.start'), log('app.start'), log('app.start'),
    log('process.uncaught', { err: { name: 'TypeError', class: 'other' } }, 'error'),
    ...[100, 110, 200, 210, 330, 480].map((rssMb) => log('metrics', { rssMb, lagP95Ms: 350, lagMaxMs: 3500, load1: 4 })),
  ].join('\n');
  const found = titles(lines);
  for (const expected of ['A aplicação caiu por erro não tratado', 'Reinícios sem encerramento limpo', 'Memória elevada', 'Memória a crescer ao longo do tempo', 'Event loop lento']) {
    assert.ok(found.includes(expected), expected);
  }
  assert.equal(analyze(lines).findings[0].severity, 'alta'); // most severe first
});

test('retries, failed folders, silent gaps and refusal reasons point at the migration itself', () => {
  const lines = [
    metaLine,
    ...Array.from({ length: 10 }, () => log('folder.synced', { durationMs: 1000 })),
    ...Array.from({ length: 3 }, () => log('folder.retry', { errorClass: 'timeout', srcHost: 'imap.a.com', dstHost: 'mail.b.com' }, 'warn')),
    log('folder.failed', { err: { class: 'network' } }, 'error'),
    JSON.stringify({ type: 'job', id: 'j1', verification: { unexplainedMissing: 4 }, failureReasons: [{ reason: 'NO: Quota exceeded', count: 7 }] }),
  ].join('\n');
  const result = analyze(lines);
  const found = result.findings.map((f) => f.title);
  assert.ok(found.includes('Muitas reconexões'));
  assert.ok(found.includes('Pastas que falharam depois das tentativas'));
  assert.ok(found.includes('Verificação encontrou mensagens em falta sem erro'));
  const refusals = result.findings.find((f) => f.title === 'Recusas repetidas do servidor');
  assert.match(refusals.suggestion, /Quota do destino/);
  assert.match(result.findings.find((f) => f.title === 'Muitas reconexões').suggestion, /socketTimeout/);
});

test('login failures from a single private IP suggest a proxy misconfiguration; browser errors and 5xx are reported', () => {
  const lines = [
    metaLine,
    ...Array.from({ length: 6 }, () => log('auth.failed', { ip: '10.1.2.x' }, 'warn')),
    log('http.request', { method: 'GET', route: '/api/jobs/:id', status: 500, ms: 30 }, 'error'),
    log('http.request', { method: 'GET', route: '/api/diagnostics', status: 200, ms: 2500 }, 'warn'),
    log('client.error', { message: 'TypeError: x is undefined' }, 'error'),
  ].join('\n');
  const found = titles(lines);
  for (const expected of ['Todos os logins parecem vir do mesmo IP interno', 'Erros 5xx no servidor', 'Pedidos lentos', 'Erros no navegador']) {
    assert.ok(found.includes(expected), expected);
  }
});

test('invalid lines are counted and never stop the analysis', () => {
  const result = analyze(`${healthy()}\nnot json at all\n{broken`);
  assert.equal(result.invalid, 2);
  assert.match(render(result), /2 linhas inválidas/);
});
