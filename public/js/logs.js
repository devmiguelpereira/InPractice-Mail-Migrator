'use strict';

// Server logs page: the application log with level and text filters, expandable entries and live follow.

Views.logs = (() => {
  const root = $('#logsBody');
  const LOGS_REFRESH_MS = 3000;
  const SEARCH_DEBOUNCE_MS = 300;
  const MAX_ROWS = 1000;
  const SUMMARY_FIELDS = 6;
  const SUMMARY_VALUE_LENGTH = 70;
  const HIDDEN_KEYS = ['type', 'ts', 'level', 'event'];
  const LEVELS = [['debug', 'Tudo'], ['info', 'Info e acima'], ['warn', 'Avisos e erros'], ['error', 'Só erros']];
  const filters = { level: 'debug', q: '', limit: 200, follow: true };
  const refs = {};
  const open = new Set();
  let entries = [];
  let after = '';
  let built = false;
  let searchTimer = null;

  const keyOf = (entry) => `${entry.ts}|${entry.event}`;

  function summary(entry) {
    const parts = Object.entries(entry).filter(([key]) => !HIDDEN_KEYS.includes(key)).slice(0, SUMMARY_FIELDS).map(([key, value]) => {
      const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
      return `${key}=${text.length > SUMMARY_VALUE_LENGTH ? `${text.slice(0, SUMMARY_VALUE_LENGTH)}…` : text}`;
    });
    return parts.join('  ');
  }

  function rowsFor(entry) {
    const key = keyOf(entry);
    const toggle = () => {
      if (open.has(key)) open.delete(key); else open.add(key);
      render();
    };
    const main = el('tr', { className: `log-row lv-${entry.level}`, tabIndex: 0, onclick: toggle },
      el('td', { className: 'mono nowrap', textContent: `${new Date(entry.ts).toLocaleDateString('pt-PT', { day: '2-digit', month: '2-digit' })} ${fmt.clock(Date.parse(entry.ts))}` }),
      el('td', {}, el('span', { className: `lvl ${entry.level}`, textContent: entry.level })),
      el('td', {}, el('strong', { textContent: entry.event })),
      el('td', { className: 'mono mute', textContent: summary(entry) }));
    main.onkeydown = (event) => { if (event.key === 'Enter') toggle(); };
    if (!open.has(key)) return [main];
    return [main, el('tr', { className: 'log-detail' }, el('td', { colSpan: 4 }, el('pre', { textContent: JSON.stringify(entry, null, 2) })))];
  }

  function render() {
    const stick = refs.scroller.scrollHeight - refs.scroller.scrollTop - refs.scroller.clientHeight < 40;
    refs.count.textContent = `${fmt.num(entries.length)} entrada(s)`;
    refs.scroller.replaceChildren(entries.length === 0
      ? emptyState('Sem entradas', 'Nada corresponde aos filtros neste momento.')
      : el('table', { className: 'table log-table' }, el('tbody', {}, ...entries.flatMap(rowsFor))));
    if (filters.follow && stick) refs.scroller.scrollTop = refs.scroller.scrollHeight;
  }

  function query(extra = {}) {
    const params = new URLSearchParams({ level: filters.level, limit: String(filters.limit), ...extra });
    if (filters.q) params.set('q', filters.q);
    return `api/logs?${params}`;
  }

  let generation = 0; // bumped on every reload, so a slower request for an old filter cannot add its rows
  const seenAtAfter = new Set(); // shown entries that share the newest timestamp (the server compares with >=)
  const remember = () => {
    seenAtAfter.clear();
    entries.filter((e) => e.ts === after).forEach((e) => seenAtAfter.add(JSON.stringify(e)));
  };

  async function reload() {
    generation += 1;
    const mine = generation;
    const { entries: fresh } = await api('GET', query());
    if (mine !== generation) return;
    entries = fresh;
    after = fresh.length ? fresh[fresh.length - 1].ts : after;
    remember();
    render();
    refs.scroller.scrollTop = refs.scroller.scrollHeight;
  }

  async function fetchNew() {
    const mine = generation;
    const { entries: incoming } = await api('GET', query({ after }));
    if (mine !== generation) return;
    const fresh = incoming.filter((e) => !(e.ts === after && seenAtAfter.has(JSON.stringify(e))));
    if (fresh.length === 0) return;
    entries = [...entries, ...fresh].slice(-MAX_ROWS);
    after = fresh[fresh.length - 1].ts;
    remember();
    render();
  }

  function build() {
    refs.count = el('span', { className: 'mute' });
    refs.scroller = el('div', { className: 'log-scroller' });
    const level = el('select', { 'aria-label': 'Nível', onchange: (e) => { filters.level = e.target.value; reload(); } },
      ...LEVELS.map(([value, label]) => el('option', { value, textContent: label })));
    const search = el('input', {
      type: 'search', placeholder: 'Procurar (evento, rota, job…)', 'aria-label': 'Procurar nos logs',
      oninput: (e) => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => { filters.q = e.target.value.trim(); reload(); }, SEARCH_DEBOUNCE_MS);
      },
    });
    const limit = el('select', { 'aria-label': 'Quantidade', onchange: (e) => { filters.limit = Number(e.target.value); reload(); } },
      ...[100, 200, 500].map((n) => el('option', { value: String(n), textContent: `${n} linhas`, selected: n === filters.limit })));
    const follow = el('input', { type: 'checkbox', checked: filters.follow, onchange: (e) => { filters.follow = e.target.checked; } });
    root.replaceChildren(
      el('div', { className: 'toolbar' }, level, search, limit, el('label', { className: 'inline-label' }, follow, ' Seguir'),
        iconButton('refresh', 'Atualizar', { onclick: () => reload() }),
        el('a', { className: 'button', href: 'api/diagnostics?days=14', download: '', textContent: 'Diagnóstico' }),
        refs.count),
      el('div', { className: 'card flush' }, refs.scroller),
      el('p', { className: 'mute', textContent: 'Emails aparecem mascarados, IPs truncados e nomes de pastas em hash. Clique numa linha para ver o registo completo.' }));
    built = true;
  }

  async function load() {
    if (!built) {
      build();
      await reload();
      return;
    }
    if (filters.follow) await fetchNew();
  }

  const poller = createPoller(load, () => LOGS_REFRESH_MS);
  return { show: () => poller.start(), hide: () => poller.stop() };
})();
