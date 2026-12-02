'use strict';

// Migration pages: the overview table (Migrações), live cards (Ativas) and the per-migration monitor.

const openJobPage = (id) => { window.location.hash = `#/migracao/${id}`; };

async function jobCommand(method, url, successMessage) {
  try {
    await api(method, url, method === 'GET' ? undefined : {});
    if (successMessage) toast(successMessage, 'ok');
    return true;
  } catch (err) {
    toast(err.message, 'err');
    return false;
  }
}

/** Action buttons valid for the job's state. `after(deleted)` runs once the command has finished. */
function jobButtons(job, after) {
  const run = (method, url, message) => async () => {
    if (await jobCommand(method, url, message)) after(false);
  };
  const buttons = [];
  if (ACTIVE.includes(job.state)) {
    buttons.push(iconButton('stop', 'Parar', { onclick: run('POST', `api/jobs/${job.id}/stop`, 'Pedido de paragem enviado') }));
  }
  if (job.canResume) {
    buttons.push(iconButton('play', 'Retomar', { className: 'primary', onclick: run('POST', `api/jobs/${job.id}/resume`, 'Migração retomada') }));
  }
  if (job.canSync) {
    buttons.push(iconButton('refresh', 'Sincronizar de novo', { className: 'primary', onclick: run('POST', `api/jobs/${job.id}/resume`, 'Sincronização iniciada') }));
  }
  if (!ACTIVE.includes(job.state)) {
    buttons.push(iconButton('trash', 'Apagar', {
      className: 'danger',
      onclick: async () => {
        if (!window.confirm('Apagar esta migração e os seus logs?')) return;
        if (await jobCommand('DELETE', `api/jobs/${job.id}`, 'Migração apagada')) after(true);
      },
    }));
  }
  return buttons;
}

const jobTitle = (job) => `${job.srcHost} → ${job.dstHost}`;
const elapsed = (job) => ((job.started || job.created) ? (job.finished || Date.now()) - (job.started || job.created) : 0);

// ================================================================ Migrações (overview table)
Views.migracoes = (() => {
  const root = $('#overviewBody');
  const PAGE_SIZE = 20;
  const FILTERS = [
    ['all', 'Todas', () => true],
    ['active', 'Ativas', (j) => ACTIVE.includes(j.state)],
    ['scheduled', 'Agendadas', (j) => j.state === 'scheduled'],
    ['done', 'Concluídas', (j) => j.state === 'done'],
    ['issues', 'Com erros', (j) => ['done_with_errors', 'error'].includes(j.state)],
    ['stopped', 'Paradas', (j) => ['stopped', 'stalled'].includes(j.state)],
  ];
  const refs = {};
  const view = { jobs: [], filter: 'all', query: '', page: 0 };
  let built = false;

  function build() {
    refs.chips = el('div', { className: 'chips' });
    refs.search = el('input', {
      type: 'search', placeholder: 'Procurar por servidor…', 'aria-label': 'Procurar migrações',
      oninput: (event) => { view.query = event.target.value.trim().toLowerCase(); view.page = 0; render(); },
    });
    refs.table = el('div', { className: 'card' });
    root.replaceChildren(
      el('div', { className: 'toolbar' }, refs.chips, refs.search, iconButton('plus', 'Nova migração', { className: 'primary', onclick: () => { window.location.hash = '#/nova'; } })),
      refs.table,
    );
    built = true;
  }

  function row(job) {
    const percent = progressPercent(job);
    const totals = job.totals || {};
    const tr = el('tr', { className: 'clickable', tabIndex: 0, onclick: () => openJobPage(job.id) },
      el('td', {}, stateBadge(job.state)),
      el('td', {}, el('strong', { textContent: jobTitle(job) }), el('div', { className: 'mute', textContent: `${job.accountTotal || 0} conta(s)${job.dryRun ? ' · simulação' : ''}` })),
      el('td', { className: 'progress-cell' }, progressBar(percent), el('span', { className: 'mute', textContent: `${percent}%` })),
      el('td', { className: 'num', textContent: fmt.num(totals.copied) }),
      el('td', { className: `num ${totals.failed || totals.missing ? 'err' : ''}`, textContent: `${fmt.num(totals.failed)} / ${fmt.num(totals.missing)}` }),
      el('td', { textContent: fmt.time(job.started || job.created) }),
      el('td', { textContent: job.state === 'scheduled' ? '—' : fmt.duration(elapsed(job)) }));
    tr.onkeydown = (event) => { if (event.key === 'Enter') openJobPage(job.id); };
    return tr;
  }

  function renderChips() {
    refs.chips.replaceChildren(...FILTERS.map(([key, label, test]) => {
      const total = view.jobs.filter(test).length;
      return el('button', {
        type: 'button', className: `chip${view.filter === key ? ' on' : ''}`, textContent: `${label} (${total})`,
        onclick: () => { view.filter = key; view.page = 0; render(); },
      });
    }));
  }

  function renderPager(total) {
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    return el('div', { className: 'pager' },
      el('button', { type: 'button', textContent: 'Anterior', disabled: view.page === 0, onclick: () => { view.page -= 1; render(); } }),
      el('span', { className: 'mute', textContent: `Página ${view.page + 1} de ${pages} · ${fmt.num(total)} migração(ões)` }),
      el('button', { type: 'button', textContent: 'Seguinte', disabled: view.page + 1 >= pages, onclick: () => { view.page += 1; render(); } }));
  }

  function render() {
    renderChips();
    const test = FILTERS.find(([key]) => key === view.filter)[2];
    const rows = view.jobs.filter(test).filter((j) => !view.query || jobTitle(j).toLowerCase().includes(view.query));
    view.page = Math.min(view.page, Math.max(0, Math.ceil(rows.length / PAGE_SIZE) - 1)); // deleting jobs can leave the page past the end
    if (rows.length === 0) {
      refs.table.replaceChildren(emptyState('Sem migrações a mostrar', view.jobs.length ? 'Nenhuma corresponde ao filtro.' : 'Crie a primeira migração para a ver aqui.'));
      return;
    }
    const heads = ['Estado', 'Migração', 'Progresso', 'Copiadas', 'Falhas / em falta', 'Início', 'Duração'];
    refs.table.replaceChildren(
      el('div', { className: 'table-wrap' }, el('table', { className: 'table' },
        el('thead', {}, el('tr', {}, ...heads.map((t) => el('th', { textContent: t })))),
        el('tbody', {}, ...rows.slice(view.page * PAGE_SIZE, (view.page + 1) * PAGE_SIZE).map(row)))),
      renderPager(rows.length),
    );
  }

  async function load() {
    const { jobs } = await api('GET', 'api/jobs');
    if (!built) build();
    view.jobs = jobs;
    render();
  }

  const poller = createPoller(load);
  return { show: () => poller.start(), hide: () => poller.stop() };
})();

// ================================================================ Ativas (live progress)
Views.ativas = (() => {
  const root = $('#activeBody');
  const ACTIVE_REFRESH_MS = 2000;
  const SPEED_WINDOW_MS = 60 * 1000;
  const samples = new Map(); // job id -> recent { at, copied, bytes } readings
  const PER_MINUTE = 60 * 1000;

  /** Messages and MB per minute over the last minute of readings. */
  function speedOf(job) {
    const now = Date.now();
    const list = (samples.get(job.id) || []).filter((s) => now - s.at <= SPEED_WINDOW_MS);
    list.push({ at: now, copied: job.totals.copied, bytes: job.totals.bytes });
    samples.set(job.id, list);
    const first = list[0];
    const last = list[list.length - 1];
    const span = last.at - first.at;
    if (list.length < 2 || span < 1000) return { msgs: 0, mb: 0 };
    // totals restart when a job is resumed, so the first readings can go backwards: never show a negative speed
    return { msgs: Math.max(0, ((last.copied - first.copied) / span) * PER_MINUTE), mb: Math.max(0, ((last.bytes - first.bytes) / span / 1048576) * PER_MINUTE) };
  }

  function metric(label, value) {
    return el('div', { className: 'metric' }, el('span', { className: 'mute', textContent: label }), el('strong', { textContent: value }));
  }

  function card(job) {
    const speed = speedOf(job);
    const totals = job.totals || {};
    const left = Math.max(0, (job.msgsTotal || 0) - (job.msgsDone || 0));
    const eta = speed.msgs > 0 && left > 0 ? fmt.duration((left / speed.msgs) * PER_MINUTE) : '—';
    const folderLine = job.state === 'queued' ? 'À espera de lugar…'
      : `Conta ${job.accountIndex || 0}/${job.accountTotal || 0}${job.folder ? ` · pasta ${job.folder} (${fmt.num(job.msgsDone)}/${fmt.num(job.msgsTotal)})` : ''}`;
    return el('article', { className: 'live-card' },
      el('div', { className: 'live-head' },
        el('div', {}, el('strong', { textContent: jobTitle(job) }), job.dryRun ? el('span', { className: 'mute', textContent: ' · simulação' }) : ''),
        stateBadge(job.state)),
      el('div', { className: 'progress-row' }, progressBar(progressPercent(job)), el('strong', { textContent: `${progressPercent(job)}%` })),
      el('p', { className: 'mute', textContent: folderLine }),
      job.msgsTotal ? progressBar(Math.round(((job.msgsDone || 0) / job.msgsTotal) * 100)) : '',
      el('div', { className: 'metrics' },
        metric('Velocidade', `${fmt.num(speed.msgs)} msg/min`),
        metric('Débito', `${speed.mb.toFixed(1)} MB/min`),
        metric('Pasta atual: restante', eta),
        metric('Copiadas', fmt.num(totals.copied)),
        metric('Ignoradas', fmt.num(totals.skipped)),
        metric('Falhas', fmt.num(totals.failed)),
        metric('Dados', fmt.bytes(totals.bytes)),
        metric('Decorrido', fmt.duration(elapsed(job)))),
      el('div', { className: 'actions' },
        ...jobButtons(job, () => poller.refresh()),
        iconButton('eye', 'Monitor', { onclick: () => openJobPage(job.id) })));
  }

  function render(jobs) {
    [...samples.keys()].filter((id) => !jobs.some((j) => j.id === id)).forEach((id) => samples.delete(id));
    root.replaceChildren(...(jobs.length
      ? jobs.map(card)
      : [emptyState('Sem migrações ativas', 'Quando iniciar uma migração, o progresso aparece aqui ao vivo.',
        iconButton('plus', 'Nova migração', { className: 'primary', onclick: () => { window.location.hash = '#/nova'; } }))]));
  }

  const poller = createPoller(async () => {
    const { jobs } = await api('GET', 'api/jobs?active=1');
    render(jobs);
  }, () => ACTIVE_REFRESH_MS);
  return { show: () => poller.start(), hide: () => poller.stop() };
})();

// ================================================================ Monitor (one migration)
Views.monitor = (() => {
  const root = $('#monitorBody');
  const FAST_MS = 2000;
  const SLOW_MS = 6000;
  const ERROR_LINE = /ERRO|FATAL|falhou|Problema de ligação/;
  const refs = {};
  let jobId = null;
  let current = null;
  let lastLog = '';

  function section(title, ...kids) {
    return el('div', { className: 'card' }, el('h2', { textContent: title }), ...kids);
  }

  function build() {
    refs.head = el('div', { className: 'monitor-head' });
    refs.progress = el('div', { className: 'card' });
    refs.kpis = el('div', { className: 'kpis' });
    refs.accounts = el('div', { className: 'table-wrap' });
    refs.folders = el('div', { className: 'table-wrap' });
    refs.failures = el('div', { className: 'card' });
    refs.log = el('pre', { className: 'log-view', tabIndex: 0 });
    refs.follow = el('input', { type: 'checkbox', checked: true });
    refs.onlyErrors = el('input', { type: 'checkbox', onchange: () => renderLog(lastLog) });
    refs.logCard = section('Log em direto',
      el('div', { className: 'inline' },
        el('label', {}, refs.follow, ' Seguir o fim'),
        el('label', {}, refs.onlyErrors, ' Só erros e avisos')),
      refs.log);
    root.replaceChildren(refs.head, refs.progress, refs.kpis, section('Contas', refs.accounts),
      section('Verificação por pasta', refs.folders), refs.failures, refs.logCard);
  }

  const back = (deleted) => { if (deleted) window.location.hash = '#/migracoes'; else poller.refresh(); };

  function renderHead(job) {
    refs.head.replaceChildren(
      el('div', {},
        el('h2', { className: 'monitor-title', textContent: jobTitle(job) }),
        el('p', { className: 'mute', textContent: `Criada ${fmt.time(job.created)} · início ${fmt.time(job.started)} · duração ${fmt.duration(elapsed(job))}${job.dryRun ? ' · simulação' : ''}` })),
      stateBadge(job.state),
      el('div', { className: 'actions' },
        ...jobButtons(job, back),
        downloadLink(job.id, 'report', 'Relatório'),
        downloadLink(job.id, 'detail', 'Detalhe (CSV)'),
        downloadLink(job.id, 'log', 'Log completo')));
  }

  function renderProgress(job) {
    const percent = progressPercent(job);
    const lines = [
      job.state === 'scheduled' ? 'Aguarda a hora marcada no Agendador.' : `Conta ${job.accountIndex || 0}/${job.accountTotal || 0}${job.folder ? ` · pasta ${job.folder} (${fmt.num(job.msgsDone)}/${fmt.num(job.msgsTotal)})` : ''}`,
      job.message ? `Mensagem: ${job.message}` : '',
      job.credentialsUntil && !ACTIVE.includes(job.state) ? `Credenciais guardadas (cifradas) até ${fmt.time(job.credentialsUntil)}` : '',
    ].filter(Boolean);
    refs.progress.replaceChildren(
      el('div', { className: 'progress-row' }, progressBar(percent), el('strong', { textContent: `${percent}%` })),
      ...lines.map((text) => el('p', { className: 'mute', textContent: text })));
  }

  function renderKpis(job) {
    const t = job.totals || {};
    refs.kpis.replaceChildren(
      kpi('Copiadas', fmt.num(t.copied), '', 'ok'),
      kpi('Ignoradas', fmt.num(t.skipped), 'já existiam ou grandes demais'),
      kpi('Falhas', fmt.num(t.failed), 'recusadas pelo servidor', t.failed ? 'warn' : ''),
      kpi('Em falta', fmt.num(t.missing), 'sem erro registado', t.missing ? 'warn' : ''),
      kpi('Dados', fmt.bytes(t.bytes)),
      kpi('Pastas', fmt.num(t.folders)));
  }

  function table(heads, rows, empty) {
    if (rows.length === 0) return el('p', { className: 'mute pad', textContent: empty });
    return el('table', { className: 'table' },
      el('thead', {}, el('tr', {}, ...heads.map((t) => el('th', { textContent: t })))),
      el('tbody', {}, ...rows));
  }

  function renderAccounts(job) {
    const rows = (job.accounts || []).map((a) => el('tr', {},
      el('td', { textContent: a.label }),
      el('td', {}, stateBadge(a.state === 'pending' ? 'queued' : a.state)),
      el('td', { className: 'num', textContent: fmt.num(a.copied) }),
      el('td', { className: 'num', textContent: fmt.num(a.skipped) }),
      el('td', { className: `num ${a.failed ? 'err' : ''}`, textContent: fmt.num(a.failed) }),
      el('td', { className: `num ${a.missing ? 'err' : ''}`, textContent: fmt.num(a.missing) }),
      el('td', { className: 'num', textContent: fmt.bytes(a.bytes) }),
      el('td', { className: 'err', textContent: a.error || '' })));
    refs.accounts.replaceChildren(table(['Conta', 'Estado', 'Copiadas', 'Ignoradas', 'Falhas', 'Em falta', 'Dados', 'Erro'], rows, 'Sem contas para mostrar.'));
  }

  function renderFolders(rows) {
    const list = [...rows].reverse().map((v) => el('tr', { className: v.unexplained ? 'row-bad' : '' },
      el('td', { textContent: v.folder }),
      el('td', { className: 'num', textContent: fmt.num(v.source) }),
      el('td', { className: 'num', textContent: fmt.num(v.destination) }),
      el('td', { className: 'num', textContent: fmt.num(v.matched) }),
      el('td', { className: 'num', textContent: fmt.num(v.tooLarge) }),
      el('td', { className: `num ${v.missing ? 'err' : ''}`, textContent: fmt.num(v.missing) }),
      el('td', { textContent: v.unexplained ? `${v.unexplained} sem erro registado` : (v.missing ? 'falhas já registadas' : 'OK') })));
    refs.folders.replaceChildren(table(['Pasta', 'Origem', 'Destino', 'Correspondem', 'Grandes demais', 'Em falta', 'Resultado'], list, 'A verificação aparece depois de cada pasta concluída.'));
  }

  function renderFailures(failures) {
    refs.failures.hidden = failures.length === 0;
    if (failures.length === 0) return;
    refs.failures.replaceChildren(
      el('h2', { textContent: `Falhas por mensagem (${failures.length}${failures.length >= 100 ? '+' : ''})` }),
      el('div', { className: 'table-wrap' }, table(['Conta', 'Pasta', 'UID', 'Motivo'], failures.map((f) => el('tr', {},
        el('td', { textContent: f.account }), el('td', { textContent: f.folder }),
        el('td', { className: 'num', textContent: String(f.uid ?? '') }), el('td', { className: 'err', textContent: f.reason }))), '')));
  }

  function renderLog(text) {
    lastLog = text;
    const lines = (text || '(vazio)').split('\n');
    const shown = refs.onlyErrors.checked ? lines.filter((l) => ERROR_LINE.test(l)) : lines;
    const keep = refs.log.scrollTop;
    refs.log.textContent = shown.join('\n') || '(sem erros neste período)';
    refs.log.scrollTop = refs.follow.checked ? refs.log.scrollHeight : keep;
  }

  async function load() {
    const id = jobId;
    let data;
    try {
      data = await api('GET', `api/jobs/${id}?detail=1`);
    } catch (err) {
      if (id !== jobId) return;
      if (err.status === 404) {
        root.replaceChildren(emptyState('Migração não encontrada', 'Pode ter sido apagada.', el('a', { className: 'button', href: '#/migracoes', textContent: 'Ver migrações' })));
        current = null;
        return;
      }
      throw err;
    }
    if (id !== jobId) return; // the user moved to another migration while this request was in flight
    if (!refs.head) build();
    current = data.status;
    $('#pageTitle').textContent = jobTitle(current);
    renderHead(current);
    renderProgress(current);
    renderKpis(current);
    renderAccounts(current);
    renderFolders(data.verification || []);
    renderFailures(data.failures || []);
    renderLog(data.log);
  }

  const poller = createPoller(load, () => (current && ACTIVE.includes(current.state) ? FAST_MS : SLOW_MS));
  return {
    show(id) {
      jobId = id;
      current = null;
      Object.keys(refs).forEach((key) => delete refs[key]);
      root.replaceChildren(el('p', { className: 'mute pad', textContent: 'A carregar…' }));
      poller.start();
    },
    hide() { poller.stop(); },
  };
})();
