'use strict';

// Scheduler page: schedules of migrations that run later or repeat, and how to keep the app awake for them.

Views.agendador = (() => {
  const root = $('#schedulerBody');
  const SCHEDULER_REFRESH_MS = 5000;
  const KEEP_ALIVE_MINUTES = 5;
  const STATE_TEXT = { waiting: 'à espera', running: 'em execução', paused: 'pausado', finished: 'terminado' };
  const STATE_CLASS = { waiting: 'scheduled', running: 'running', paused: 'stopped', finished: 'done' };
  const refs = {};
  let built = false;
  let editing = null; // id of the schedule whose start time is being changed
  let last = null; // latest list from the server, so the editor can open and close without a request
  const redraw = () => render(last.schedules, last.serverTime);

  /** Compact icon button for table rows; the label becomes the tooltip and the accessible name. */
  const tip = (name, label, props = {}) => el('button', {
    type: 'button', title: label, 'aria-label': label, ...props, className: `tip ${props.className || ''}`.trim(),
  }, icon(name, 15));

  const healthUrl = () => new URL('health', window.location.href).href;
  const cronLine = () => `*/${KEEP_ALIVE_MINUTES} * * * * curl -fsS -o /dev/null ${healthUrl()}`;

  function build() {
    refs.list = el('div', { className: 'card' });
    refs.help = el('div', { className: 'card' });
    root.replaceChildren(
      el('div', { className: 'toolbar' },
        el('span', { className: 'mute', textContent: 'Migrações que correm mais tarde ou se repetem. As execuções acontecem no servidor, em segundo plano.' }),
        iconButton('plus', 'Novo agendamento', { className: 'primary', onclick: () => { window.location.hash = '#/nova'; prefillSchedule(); } })),
      refs.list,
      refs.help);
    renderHelp();
    built = true;
  }

  function renderHelp() {
    refs.help.replaceChildren(
      el('h2', { textContent: 'Como manter os agendamentos fiáveis' }),
      el('p', { textContent: 'O agendador vive dentro da aplicação Node.js. O Passenger pode parar aplicações sem tráfego, e uma aplicação parada não dispara nada. Para a manter acordada, crie uma tarefa Cron no cPanel (Cron Jobs) com este comando:' }),
      el('div', { className: 'codebox' }, el('code', { textContent: cronLine() }),
        el('button', {
          type: 'button', textContent: 'Copiar',
          onclick: () => navigator.clipboard.writeText(cronLine()).then(() => toast('Comando copiado', 'ok'), () => toast('Não foi possível copiar', 'err')),
        })),
      el('ul', { className: 'plain' },
        el('li', { textContent: 'O endereço /health não pede sessão e só indica que a aplicação está viva; cada chamada também verifica se há execuções devidas.' }),
        el('li', { textContent: 'Se a aplicação esteve parada à hora marcada, o agendamento corre assim que ela volta (uma só vez, sem repetir as horas perdidas).' }),
        el('li', { textContent: 'As credenciais ficam guardadas cifradas até ao fim do agendamento; depois seguem a retenção normal das Definições.' })));
  }

  async function act(request, message) {
    try {
      await request();
      if (message) toast(message, 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
    poller.refresh();
  }

  function editor(s) {
    const input = el('input', { type: 'datetime-local', value: localInputValue(s.nextRun || Date.now()) });
    return el('tr', { className: 'editor' }, el('td', { colSpan: 8 },
      el('div', { className: 'inline' },
        el('label', {}, 'Nova data de início ', input),
        el('button', {
          type: 'button', className: 'primary', textContent: 'Guardar',
          onclick: () => {
            if (!input.value) {
              toast('Escolha a data e a hora', 'err');
              return;
            }
            editing = null;
            act(() => api('PATCH', `api/schedules/${s.id}`, { runAt: new Date(input.value).toISOString() }), 'Agendamento atualizado');
          },
        }),
        el('button', { type: 'button', textContent: 'Cancelar', onclick: () => { editing = null; redraw(); } }))));
  }

  function actionButtons(s) {
    const buttons = [];
    if (s.state !== 'running') buttons.push(tip('play', 'Executar agora', { onclick: () => act(() => api('POST', `api/schedules/${s.id}/run`, {}), 'Migração iniciada') }));
    if (s.enabled) buttons.push(tip('pause', 'Pausar', { onclick: () => act(() => api('PATCH', `api/schedules/${s.id}`, { enabled: false }), 'Agendamento pausado') }));
    else buttons.push(tip('check', 'Retomar', { onclick: () => act(() => api('PATCH', `api/schedules/${s.id}`, { enabled: true }), 'Agendamento retomado') }));
    buttons.push(tip('clock', 'Reagendar', { onclick: () => { editing = s.id; redraw(); } }));
    buttons.push(tip('eye', 'Ver', { onclick: () => openJobPage(s.jobId) }));
    buttons.push(tip('trash', 'Remover', {
      className: 'danger',
      onclick: () => { if (window.confirm('Remover este agendamento? A migração em si mantém-se.')) act(() => api('DELETE', `api/schedules/${s.id}`, {}), 'Agendamento removido'); },
    }));
    return buttons;
  }

  function rows(s) {
    const main = el('tr', {},
      el('td', {}, el('span', { className: `badge ${STATE_CLASS[s.state] || 'queued'}`, textContent: STATE_TEXT[s.state] || s.state })),
      el('td', {}, el('strong', { textContent: `${s.srcHost || '?'} → ${s.dstHost || '?'}` }), el('div', { className: 'mute', textContent: `${s.accountTotal || 0} conta(s)` })),
      el('td', {}, el('strong', { textContent: s.nextRun ? fmt.time(s.nextRun) : '—' }), el('div', { className: 'mute', textContent: s.nextRun ? fmt.ago(s.nextRun) : '' })),
      el('td', { textContent: s.repeatHours ? `a cada ${s.repeatHours} h` : 'uma vez' }),
      el('td', { textContent: s.until ? fmt.time(s.until) : '—' }),
      el('td', {}, `${fmt.num(s.runs)}×`, el('div', { className: 'mute', textContent: s.lastRun ? fmt.ago(s.lastRun) : 'nunca correu' })),
      el('td', { className: 'err', textContent: s.lastError || '' }),
      el('td', {}, el('div', { className: 'actions tight' }, ...actionButtons(s))));
    return editing === s.id ? [main, editor(s)] : [main];
  }

  function render(schedules, serverTime) {
    if (schedules.length === 0) {
      refs.list.replaceChildren(emptyState('Sem agendamentos', 'Crie uma migração e escolha "Agendar" em "Quando executar".',
        iconButton('plus', 'Novo agendamento', { className: 'primary', onclick: () => { window.location.hash = '#/nova'; prefillSchedule(); } })));
      return;
    }
    const heads = ['Estado', 'Migração', 'Próxima execução', 'Repetição', 'Repetir até', 'Execuções', 'Último erro', 'Ações'];
    refs.list.replaceChildren(
      el('div', { className: 'table-wrap' }, el('table', { className: 'table' },
        el('thead', {}, el('tr', {}, ...heads.map((t) => el('th', { textContent: t })))),
        el('tbody', {}, ...schedules.flatMap(rows)))),
      el('p', { className: 'mute pad', textContent: `Hora do servidor: ${fmt.time(serverTime)}` }));
  }

  async function load() {
    last = await api('GET', 'api/schedules');
    if (!built) build();
    if (editing) return; // do not wipe the date the user is typing; Guardar/Cancelar redraw
    render(last.schedules, last.serverTime);
  }

  const poller = createPoller(load, () => SCHEDULER_REFRESH_MS);
  return { show: () => poller.start(), hide: () => poller.stop() };
})();
