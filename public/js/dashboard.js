'use strict';

// Dashboard: counts, 14-day activity chart, server health, recent migrations and upcoming schedules.

Views.dashboard = (() => {
  const root = $('#dashboardBody');
  const DASHBOARD_REFRESH_MS = 5000;
  const CHART = { width: 640, height: 170, top: 12, bottom: 26, side: 8 };
  const SVG = 'http://www.w3.org/2000/svg';
  const refs = {};
  let built = false;

  const svgEl = (tag, attrs = {}) => {
    const node = document.createElementNS(SVG, tag);
    Object.entries(attrs).forEach(([key, value]) => node.setAttribute(key, value));
    return node;
  };

  const openJob = (id) => { window.location.hash = `#/migracao/${id}`; };

  function build() {
    refs.kpis = el('div', { className: 'kpis' });
    refs.chart = el('div', { className: 'card' });
    refs.health = el('div', { className: 'card' });
    refs.recent = el('div', { className: 'card' });
    refs.upcoming = el('div', { className: 'card' });
    root.replaceChildren(
      refs.kpis,
      el('div', { className: 'cols wide-left' }, refs.chart, refs.health),
      el('div', { className: 'cols wide-left' }, refs.recent, refs.upcoming),
    );
    built = true;
  }

  function renderKpis(o) {
    const c = o.counts;
    const withErrors = c.done_with_errors + c.error;
    refs.kpis.replaceChildren(
      kpi('Em execução', fmt.num(c.running + c.queued), `${o.capacity.live} de ${o.capacity.max} lugares ocupados`, c.running + c.queued ? 'accent' : ''),
      kpi('Agendadas', fmt.num(c.scheduled), o.upcoming.length ? `próxima ${fmt.ago(o.upcoming[0].nextRun)}` : 'nenhuma pendente'),
      kpi('Concluídas', fmt.num(c.done), `${fmt.num(c.total)} no total`, 'ok'),
      kpi('Com erros', fmt.num(withErrors), `${fmt.num(c.stopped + c.stalled)} paradas ou interrompidas`, withErrors ? 'warn' : ''),
      kpi('Mensagens copiadas', fmt.num(o.totals.copied), `${fmt.num(o.last24h.copied)} nas últimas 24 h`),
      kpi('Dados copiados', fmt.bytes(o.totals.bytes), `${fmt.bytes(o.last24h.bytes)} nas últimas 24 h`),
      kpi('Taxa de sucesso', o.successRate === null ? '—' : `${o.successRate}%`, 'migrações concluídas sem erros'),
    );
  }

  function renderChart(daily) {
    const { width, height, top, bottom, side } = CHART;
    const peak = Math.max(1, ...daily.map((d) => d.copied));
    const slot = (width - side * 2) / daily.length;
    const barWidth = slot * 0.62;
    const plot = height - top - bottom;
    const svg = svgEl('svg', { viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': 'Mensagens copiadas por dia nos últimos 14 dias', class: 'chart-svg' });
    svg.append(svgEl('line', { x1: side, x2: width - side, y1: height - bottom, y2: height - bottom, class: 'axis' }));
    daily.forEach((d, i) => {
      const barHeight = d.copied ? Math.max(3, (d.copied / peak) * plot) : 0;
      const x = side + i * slot + (slot - barWidth) / 2;
      const rect = svgEl('rect', { x, y: height - bottom - barHeight, width: barWidth, height: barHeight, rx: 3, class: 'bar-rect' });
      rect.append(svgEl('title'));
      rect.firstChild.textContent = `${d.day}: ${fmt.num(d.copied)} mensagens, ${fmt.bytes(d.bytes)} em ${d.jobs} migração(ões)`;
      svg.append(rect);
      if (i % 2 === 0) {
        const label = svgEl('text', { x: x + barWidth / 2, y: height - 8, 'text-anchor': 'middle', class: 'chart-label' });
        label.textContent = `${d.day.slice(8, 10)}/${d.day.slice(5, 7)}`;
        svg.append(label);
      }
    });
    const total = daily.reduce((sum, d) => sum + d.copied, 0);
    refs.chart.replaceChildren(
      el('h2', { textContent: 'Atividade dos últimos 14 dias' }),
      el('p', { className: 'mute', textContent: total ? `${fmt.num(total)} mensagens copiadas (dia UTC)` : 'Ainda sem mensagens copiadas neste período.' }),
      svg,
    );
  }

  function healthRow(label, value, extra) {
    return el('div', { className: 'kv' }, el('span', { className: 'mute', textContent: label }), el('span', {}, value), ...(extra ? [extra] : []));
  }

  function renderHealth(o) {
    const { warn, error } = o.alerts;
    const alerts = el('a', { href: '#/logs', textContent: error || warn ? `${error} erro(s), ${warn} aviso(s)` : 'sem avisos' });
    refs.health.replaceChildren(
      el('h2', { textContent: 'Saúde do servidor' }),
      healthRow('Capacidade', `${o.capacity.live} / ${o.capacity.max} migrações em simultâneo`),
      progressBar(Math.round((o.capacity.live / Math.max(1, o.capacity.max)) * 100)),
      healthRow('Memória', `${o.process.rssMb} MB`),
      healthRow('Tempo ativo', fmt.duration(o.process.uptimeS * 1000)),
      healthRow('Alertas (24 h)', alerts),
      el('div', { className: 'actions' },
        iconButton('plus', 'Nova migração', { className: 'primary', onclick: () => { window.location.hash = '#/nova'; } }),
        iconButton('download', 'Diagnóstico', { onclick: () => { window.location.href = 'api/diagnostics?days=14'; } })),
    );
  }

  function recentRow(job) {
    const row = el('tr', { className: 'clickable', tabIndex: 0, onclick: () => openJob(job.id) },
      el('td', {}, stateBadge(job.state)),
      el('td', {}, el('strong', { textContent: `${job.srcHost} → ${job.dstHost}` }), job.dryRun ? el('span', { className: 'mute', textContent: ' (simulação)' }) : ''),
      el('td', { className: 'num', textContent: fmt.num(job.copied) }),
      el('td', { textContent: fmt.ago(job.started || job.created) }));
    row.onkeydown = (event) => { if (event.key === 'Enter') openJob(job.id); };
    return row;
  }

  function renderRecent(o) {
    const body = o.recent.length === 0
      ? emptyState('Ainda não há migrações', 'Crie a primeira e acompanhe-a aqui.', iconButton('plus', 'Nova migração', { className: 'primary', onclick: () => { window.location.hash = '#/nova'; } }))
      : el('div', { className: 'table-wrap' }, el('table', { className: 'table' },
        el('thead', {}, el('tr', {}, ...['Estado', 'Migração', 'Copiadas', 'Início'].map((t) => el('th', { textContent: t })))),
        el('tbody', {}, ...o.recent.map(recentRow))));
    refs.recent.replaceChildren(
      el('div', { className: 'card-head' }, el('h2', { textContent: 'Migrações recentes' }), el('a', { href: '#/migracoes', textContent: 'ver todas' })),
      body,
    );
  }

  function renderUpcoming(o) {
    const items = o.upcoming.map((s) => el('div', { className: 'upcoming' },
      el('strong', { textContent: fmt.time(s.nextRun) }),
      el('span', { textContent: `${s.srcHost} → ${s.dstHost}` }),
      el('span', { className: 'mute', textContent: s.repeatHours ? `repete a cada ${s.repeatHours} h` : 'uma vez' })));
    refs.upcoming.replaceChildren(
      el('div', { className: 'card-head' }, el('h2', { textContent: 'Próximas execuções' }), el('a', { href: '#/agendador', textContent: 'agendador' })),
      ...(items.length ? items : [emptyState('Nada agendado', 'Agende uma migração para correr mais tarde ou repetir.')]),
    );
  }

  async function load() {
    const { overview } = await api('GET', 'api/overview');
    if (!built) build();
    renderKpis(overview);
    renderChart(overview.daily);
    renderHealth(overview);
    renderRecent(overview);
    renderUpcoming(overview);
  }

  const poller = createPoller(load, () => DASHBOARD_REFRESH_MS);
  return { show: () => poller.start(), hide: () => poller.stop() };
})();
