'use strict';

// Reads a diagnostic file (Diagnóstico button, NDJSON) and reports what happened in production plus the
// improvements the evidence points to.   Usage: npm run analyze -- diagnostico-XXXX.jsonl

const fs = require('node:fs');

const MB_LIMIT_RSS = 400;
const LAG_P95_LIMIT_MS = 200;
const LAG_MAX_LIMIT_MS = 2000;
const RETRY_RATE_LIMIT = 0.1;
const SLOW_MSGS_PER_MIN = 60;
const FAILED_LOGINS_LIMIT = 10;
const SLOW_REQUEST_MS = 1000;
const LONG_FOLDER_MS = 10 * 60 * 1000;
const TOP = 5;

const count = (map, key, n = 1) => map.set(key, (map.get(key) || 0) + n);
const top = (map, n = TOP) => [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
const sum = (values) => values.reduce((a, b) => a + b, 0);
const round = (n) => Math.round(n * 10) / 10;

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

function parse(text) {
  const out = { meta: null, jobs: [], logs: [], invalid: 0 };
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      out.invalid += 1;
      continue;
    }
    if (rec.type === 'meta') out.meta = rec;
    else if (rec.type === 'job') out.jobs.push(rec);
    else if (rec.type === 'log') out.logs.push(rec);
  }
  return out;
}

const ofEvent = (logs, event) => logs.filter((l) => l.event === event);

function processStats(logs) {
  const metrics = ofEvent(logs, 'metrics');
  const rss = metrics.map((m) => m.rssMb);
  const third = Math.max(1, Math.floor(rss.length / 3));
  const early = rss.slice(0, third);
  const late = rss.slice(-third);
  return {
    starts: ofEvent(logs, 'app.start').length,
    shutdowns: ofEvent(logs, 'app.shutdown').length,
    crashes: logs.filter((l) => l.event === 'process.uncaught' || l.event === 'process.unhandled_rejection'),
    samples: metrics.length,
    rssMax: Math.max(0, ...rss),
    rssGrowth: early.length && late.length ? sum(late) / late.length - sum(early) / early.length : 0,
    lagP95: percentile(metrics.map((m) => m.lagP95Ms), 95),
    lagMax: Math.max(0, ...metrics.map((m) => m.lagMaxMs)),
    loadMax: Math.max(0, ...metrics.map((m) => m.load1)),
  };
}

function migrationStats(logs, jobs) {
  const finished = ofEvent(logs, 'job.finished');
  const folders = ofEvent(logs, 'folder.synced');
  const retries = ofEvent(logs, 'folder.retry');
  const retryClasses = new Map();
  const retryHosts = new Map();
  retries.forEach((r) => { count(retryClasses, r.errorClass); count(retryHosts, `${r.srcHost} -> ${r.dstHost}`); });
  const reasons = new Map();
  jobs.forEach((j) => (j.failureReasons || []).forEach((r) => count(reasons, r.reason, r.count)));
  const failedFolders = new Map();
  ofEvent(logs, 'folder.failed').forEach((f) => count(failedFolders, f.err ? f.err.class : 'unknown'));
  const accountErrors = new Map();
  ofEvent(logs, 'account.error').forEach((a) => count(accountErrors, a.err ? a.err.class : 'unknown'));
  const states = new Map();
  finished.forEach((f) => count(states, f.state));
  const real = finished.filter((f) => f.totals && f.totals.copied > 200);
  return {
    finished: finished.length,
    states,
    msgsPerMinMedian: percentile(real.map((f) => f.msgsPerMin), 50),
    mbPerMinMedian: percentile(real.map((f) => f.mbPerMin), 50),
    folders: folders.length,
    folderMsMax: Math.max(0, ...folders.map((f) => f.durationMs)),
    folderMsP95: percentile(folders.map((f) => f.durationMs), 95),
    retries: retries.length,
    retryClasses,
    retryHosts,
    reasons,
    failedFolders,
    accountErrors,
    unexplained: sum(jobs.map((j) => (j.verification ? j.verification.unexplainedMissing : 0))),
    autoResumes: ofEvent(logs, 'job.started').filter((s) => s.trigger === 'auto').length,
    rejected: ofEvent(logs, 'job.rejected').length,
  };
}

function httpStats(logs) {
  const requests = ofEvent(logs, 'http.request');
  const classes = new Map();
  const slow = new Map();
  const bad = new Map();
  requests.forEach((r) => {
    count(classes, `${Math.floor(r.status / 100)}xx`);
    if (r.ms >= SLOW_REQUEST_MS) count(slow, `${r.method} ${r.route}`);
    if (r.status >= 400) count(bad, `${r.status} ${r.method} ${r.route}`);
  });
  const ips = new Map();
  [...ofEvent(logs, 'auth.failed'), ...ofEvent(logs, 'auth.locked')].forEach((l) => count(ips, l.ip));
  const clientErrors = new Map();
  ofEvent(logs, 'client.error').forEach((c) => count(clientErrors, String(c.message).slice(0, 100)));
  return {
    total: requests.length,
    classes,
    slow,
    bad,
    serverErrors: requests.filter((r) => r.status >= 500).length,
    logins: ofEvent(logs, 'auth.login').length,
    failedLogins: ofEvent(logs, 'auth.failed').length,
    locked: ofEvent(logs, 'auth.locked').length,
    unconfigured: ofEvent(logs, 'auth.unconfigured').length,
    ips,
    clientErrors,
    truncated: ofEvent(logs, 'log.truncated').length,
  };
}

const finding = (severity, title, evidence, suggestion) => ({ severity, title, evidence, suggestion });

function processFindings(p) {
  const out = [];
  if (p.crashes.length > 0) {
    out.push(finding('alta', 'A aplicação caiu por erro não tratado', `${p.crashes.length} ocorrência(s) (process.uncaught / unhandled_rejection)`, 'Ver a stack no log (evento process.uncaught) e corrigir a causa; o host reinicia o processo, mas os jobs são interrompidos.'));
  }
  if (p.starts - p.shutdowns >= 2) {
    out.push(finding('alta', 'Reinícios sem encerramento limpo', `${p.starts} arranques para ${p.shutdowns} encerramentos limpos`, 'O processo está a ser terminado pelo host (limites de memória/processos do CloudLinux) ou a falhar. Rever os limites da conta e a memória (metrics.rssMb).'));
  }
  if (p.rssMax > MB_LIMIT_RSS) {
    out.push(finding('média', 'Memória elevada', `pico de ${p.rssMax} MB de RSS`, 'Reduzir MAX_JOBS ou o limite do prefetch (PREFETCH_MAX_BYTES) e confirmar o limite de memória da conta.'));
  }
  if (p.rssGrowth > 50) {
    out.push(finding('média', 'Memória a crescer ao longo do tempo', `+${round(p.rssGrowth)} MB entre o início e o fim do período`, 'Possível fuga: procurar estruturas em memória que nunca são limpas (sessões, bloqueios de login) e reiniciar periodicamente até corrigir.'));
  }
  if (p.lagP95 > LAG_P95_LIMIT_MS || p.lagMax > LAG_MAX_LIMIT_MS) {
    out.push(finding(p.lagMax > LAG_MAX_LIMIT_MS ? 'alta' : 'média', 'Event loop lento', `atraso p95 ${p.lagP95} ms, máximo ${p.lagMax} ms`, 'O processo está sem CPU (limitação do host) ou há trabalho síncrono pesado. Confirmar os limites de CPU do CloudLinux; reduzir a concorrência.'));
  }
  return out;
}

function retryFinding(m) {
  if (m.folders === 0 || m.retries / m.folders <= RETRY_RATE_LIMIT) return null;
  const [dominant] = top(m.retryClasses, 1)[0] || ['?'];
  const hosts = top(m.retryHosts, 3).map(([h, n]) => `${h}: ${n}`).join(', ');
  const advice = dominant === 'timeout'
    ? 'Aumentar socketTimeout/connectionTimeout ou reduzir a carga sobre esse servidor.'
    : 'Instabilidade de rede ou do servidor indicado; confirmar limites de ligações simultâneas por conta nesse fornecedor.';
  return finding('média', 'Muitas reconexões', `${m.retries} reconexões em ${m.folders} pastas (causa dominante: ${dominant}; ${hosts})`, advice);
}

function reasonFinding(m) {
  const [reason, reasonCount] = top(m.reasons, 1)[0] || [];
  if (!reason || reasonCount < 5) return null;
  const hint = /quota|over ?quota/i.test(reason)
    ? 'Quota do destino cheia: aumentar a quota ou migrar menos dados.'
    : 'Rever o motivo no Detalhe (CSV); considerar tratar esta recusa de forma específica.';
  return finding('média', 'Recusas repetidas do servidor', `"${reason}" (${reasonCount}x)`, hint);
}

function migrationFindings(m, p) {
  const out = [retryFinding(m), reasonFinding(m)];
  if (m.failedFolders.size > 0) {
    out.push(finding('alta', 'Pastas que falharam depois das tentativas', top(m.failedFolders).map(([c, n]) => `${c}: ${n}`).join(', '), 'Ver os eventos folder.failed (classe e mensagem) e o Detalhe (CSV) do job afetado.'));
  }
  if (m.accountErrors.size > 0) {
    out.push(finding('alta', 'Contas que falharam por inteiro', top(m.accountErrors).map(([c, n]) => `${c}: ${n}`).join(', '), 'Classe "auth": credenciais erradas ou IMAP desativado; usar "Validar todas as contas" antes de lançar.'));
  }
  if (m.unexplained > 0) {
    out.push(finding('alta', 'Verificação encontrou mensagens em falta sem erro', `${m.unexplained} mensagem(ns)`, 'O destino aceitou mas não guardou, ou reescreve cabeçalhos (Message-ID/Data) e a chave de deduplicação não coincide. Ver o Detalhe (CSV) e comparar com o servidor.'));
  }
  if (m.msgsPerMinMedian > 0 && m.msgsPerMinMedian < SLOW_MSGS_PER_MIN) {
    out.push(finding('baixa', 'Débito baixo', `mediana de ${m.msgsPerMinMedian} mensagens/min (${m.mbPerMinMedian} MB/min)`, 'Se o servidor aguentar, avaliar migrar várias contas em paralelo; verificar a latência entre a hospedagem e os servidores de mail.'));
  }
  if (m.folderMsMax > LONG_FOLDER_MS) {
    out.push(finding('baixa', 'Pastas muito demoradas', `a mais longa demorou ${round(m.folderMsMax / 60000)} min`, 'Ver folder.synced (listed/pending) para perceber se é volume ou lentidão; o filtro por data permite dividir a migração.'));
  }
  if (m.rejected > 0) {
    out.push(finding('baixa', 'Jobs recusados por limite de concorrência', `${m.rejected} vez(es)`, 'Aumentar MAX_JOBS se houver capacidade, ou pôr os jobs em fila.'));
  }
  if (m.autoResumes > 0 && p.starts > 0) {
    out.push(finding('baixa', 'Jobs retomados automaticamente', `${m.autoResumes} retoma(s) após reinício`, 'Normal depois de um deploy; se repetido, ver "Reinícios sem encerramento limpo".'));
  }
  return out.filter(Boolean);
}

const PRIVATE_IP = /^(10|127|192\.168|172\.(1[6-9]|2\d|3[01]))\./;

function loginFindings(h) {
  const out = [];
  if (h.unconfigured > 0) out.push(finding('alta', 'Login sem APP_PASSWORD_HASH', `${h.unconfigured} tentativa(s)`, 'Definir APP_PASSWORD_HASH no Node.js Selector.'));
  if (h.failedLogins + h.locked >= FAILED_LOGINS_LIMIT || h.locked > 0) {
    out.push(finding('média', 'Muitas falhas de login', `${h.failedLogins} falhadas, ${h.locked} bloqueadas, ${h.ips.size} origem(ns) distinta(s)`, 'Possível ataque de força bruta: restringir o acesso (Privacidade de Diretório / lista de IPs).'));
  }
  const [ip, n] = top(h.ips, 1)[0] || [];
  if (ip && h.ips.size === 1 && n >= 5 && PRIVATE_IP.test(ip)) {
    out.push(finding('média', 'Todos os logins parecem vir do mesmo IP interno', `origem ${ip}`, 'Provavelmente é o proxy: confirmar TRUST_PROXY=1 e o que o Passenger envia em X-Forwarded-For; senão todos os utilizadores partilham o mesmo bloqueio.'));
  }
  return out;
}

function httpFindings(h) {
  const out = loginFindings(h);
  if (h.serverErrors > 0) out.push(finding('alta', 'Erros 5xx no servidor', `${h.serverErrors} pedido(s)`, 'Ver os eventos http.unhandled (stack) e corrigir.'));
  if (h.slow.size > 0) out.push(finding('média', 'Pedidos lentos', top(h.slow).map(([r, n]) => `${r}: ${n}`).join(', '), 'Pedidos acima de 1 s: ver se o trabalho (diagnóstico, listagens) pode ser feito em segundo plano ou paginado.'));
  const tests429 = [...h.bad.entries()].filter(([k]) => k.startsWith('429') && k.includes('test-connection')).reduce((a, [, n]) => a + n, 0);
  if (tests429 > 0) out.push(finding('baixa', 'Limite de testes simultâneos atingido', `${tests429} vez(es)`, 'Aumentar MAX_CONCURRENT_TESTS ou reduzir o paralelismo de "Validar todas as contas".'));
  if (h.clientErrors.size > 0) out.push(finding('média', 'Erros no navegador', top(h.clientErrors).map(([m, c]) => `"${m}" (${c}x)`).join('; '), 'Bugs no cliente: reproduzir com a stack do evento client.error.'));
  if (h.truncated > 0) out.push(finding('baixa', 'O log atingiu o limite diário', `${h.truncated} dia(s)`, 'Aumentar LOG_MAX_MB_PER_DAY ou reduzir LOG_LEVEL para warn.'));
  return out;
}

function periodOf(logs) {
  const stamps = logs.map((l) => l.ts).filter(Boolean).sort();
  return stamps.length ? { from: stamps[0], to: stamps[stamps.length - 1] } : null;
}

function analyze(text) {
  const { meta, jobs, logs, invalid } = parse(text);
  const proc = processStats(logs);
  const migration = migrationStats(logs, jobs);
  const http = httpStats(logs);
  const order = { alta: 0, média: 1, baixa: 2 };
  const findings = [...processFindings(proc), ...migrationFindings(migration, proc), ...httpFindings(http)]
    .sort((a, b) => order[a.severity] - order[b.severity]);
  return { meta, jobs, logCount: logs.length, invalid, process: proc, migration, http, findings, period: periodOf(logs) };
}

const section = (title, rows) => [`\n## ${title}`, ...rows];
const fmtMap = (map) => (map.size ? top(map).map(([k, v]) => `${k}: ${v}`).join(', ') : '—');

function render(result) {
  const { meta, process: p, migration: m, http: h, findings, period } = result;
  const out = ['# Análise do diagnóstico'];
  if (meta) out.push(`App ${meta.app.name} ${meta.app.version}, Node ${meta.app.node}, gerado em ${meta.generatedAt}`);
  const invalid = result.invalid ? `, ${result.invalid} linhas inválidas` : '';
  out.push(period ? `Período do log: ${period.from} → ${period.to} (${result.logCount} eventos${invalid})` : 'Sem eventos de log no período.');
  out.push(...section('Processo', [
    `Arranques: ${p.starts}, encerramentos limpos: ${p.shutdowns}, quedas: ${p.crashes.length}`,
    `Memória (pico RSS): ${p.rssMax} MB; atraso do event loop p95/máx: ${p.lagP95}/${p.lagMax} ms; carga máx.: ${p.loadMax}`,
  ]));
  out.push(...section('Migrações', [
    `Jobs concluídos no log: ${m.finished} (${fmtMap(m.states)}); jobs no resumo: ${result.jobs.length}`,
    `Débito mediano (jobs com mais de 200 msgs): ${m.msgsPerMinMedian} msgs/min, ${m.mbPerMinMedian} MB/min`,
    `Pastas sincronizadas: ${m.folders}; duração p95/máx.: ${round(m.folderMsP95 / 1000)}/${round(m.folderMsMax / 1000)} s`,
    `Reconexões: ${m.retries} (${fmtMap(m.retryClasses)}); por servidor: ${fmtMap(m.retryHosts)}`,
    `Recusas mais comuns: ${fmtMap(m.reasons)}`,
    `Faltas sem erro na verificação: ${m.unexplained}`,
  ]));
  out.push(...section('HTTP e segurança', [
    `Pedidos registados: ${h.total} (${fmtMap(h.classes)})`,
    `Logins: ${h.logins} ok, ${h.failedLogins} falhados, ${h.locked} bloqueados`,
    `Erros distintos no navegador: ${h.clientErrors.size}`,
  ]));
  out.push('\n## Melhorias sugeridas');
  if (findings.length === 0) out.push('Nada a assinalar com a evidência deste período.');
  findings.forEach((f, i) => out.push(`${i + 1}. [${f.severity}] ${f.title}\n   Evidência: ${f.evidence}\n   Sugestão: ${f.suggestion}`));
  return `${out.join('\n')}\n`;
}

if (require.main === module) {
  const file = process.argv[2];
  if (!file) {
    process.stderr.write('Uso: npm run analyze -- diagnostico-XXXX.jsonl\n');
    process.exit(2);
  }
  process.stdout.write(render(analyze(fs.readFileSync(file, 'utf8'))));
}

module.exports = { analyze, render, parse };
