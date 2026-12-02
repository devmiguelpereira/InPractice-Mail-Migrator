'use strict';

// Starts the app: session check, login form, the shell (menu, burger, live counters) and the hash router.

const ROUTES = {
  dashboard: { title: 'Dashboard', view: 'dashboard' },
  nova: { title: 'Nova migração', view: 'nova' },
  ativas: { title: 'Migrações ativas', view: 'ativas' },
  migracoes: { title: 'Migrações', view: 'migracoes' },
  migracao: { title: 'Monitor de migração', view: 'monitor' },
  agendador: { title: 'Agendador', view: 'agendador' },
  logs: { title: 'Logs do servidor', view: 'logs' },
  definicoes: { title: 'Definições', view: 'definicoes' },
};
const DEFAULT_ROUTE = 'dashboard';
const SHELL_REFRESH_MS = 5000;
let activeView = null;

function parseHash() {
  const [route, param] = window.location.hash.replace(/^#\/?/, '').split('/');
  return { route: ROUTES[route] ? route : DEFAULT_ROUTE, param: param || '' };
}

function openMenu(open) {
  $('#sidebar').classList.toggle('open', open);
  $('#scrim').hidden = !open;
}

function navigate() {
  const { route, param } = parseHash();
  if (route === 'migracao' && !param) {
    window.location.hash = '#/migracoes';
    return;
  }
  const page = ROUTES[route];
  if (activeView && activeView.hide) activeView.hide();
  $$('.view').forEach((view) => { view.hidden = view.dataset.view !== page.view; });
  $$('.nav a').forEach((link) => {
    const current = link.dataset.route === route || (route === 'migracao' && link.dataset.route === 'migracoes');
    link.classList.toggle('active', current);
    if (current) link.setAttribute('aria-current', 'page'); else link.removeAttribute('aria-current');
  });
  $('#pageTitle').textContent = page.title;
  document.title = `${page.title} · InPractice Mail Migrator`;
  openMenu(false);
  activeView = Views[page.view] || null;
  if (activeView && activeView.show) activeView.show(param);
  window.scrollTo(0, 0);
}

/** Counters in the menu and the top bar: running migrations and pending schedules. */
const shellPoller = createPoller(async () => {
  const { overview } = await api('GET', 'api/overview');
  const running = overview.counts.running + overview.counts.queued;
  const badge = $('#navActive');
  badge.hidden = running === 0;
  badge.textContent = String(running);
  const scheduled = $('#navScheduled');
  scheduled.hidden = overview.counts.scheduled === 0;
  scheduled.textContent = String(overview.counts.scheduled);
  $('#liveStatus').textContent = running ? `${running} em execução` : 'Sem migrações ativas';
  $('#liveStatus').classList.toggle('on', running > 0);
}, () => SHELL_REFRESH_MS);

function bindShell() {
  mountIcons();
  $('#burger').onclick = () => openMenu(true);
  $('#scrim').onclick = () => openMenu(false);
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') openMenu(false); });
  $('#logout').onclick = async () => {
    await api('POST', 'api/logout', {}).catch(() => {});
    window.location.reload();
  };
  window.addEventListener('hashchange', navigate);
}

$('#loginForm').onsubmit = async (event) => {
  event.preventDefault();
  $('#loginError').textContent = '';
  try {
    await api('POST', 'api/login', { password: $('#password').value });
    window.location.reload();
  } catch (err) {
    $('#loginError').textContent = err.message;
  }
};

async function init() {
  const session = await api('GET', 'api/session');
  csrf = session.csrf;
  if (session.credentialsTtlHours) $('#ttlHours').textContent = session.credentialsTtlHours;
  $('#login').hidden = session.authenticated;
  $('#app').hidden = !session.authenticated;
  if (!session.authenticated) return;
  bindShell();
  navigate();
  shellPoller.start();
}

init().catch((err) => {
  $('#login').hidden = false;
  $('#loginError').textContent = err.message;
});
