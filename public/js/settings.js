'use strict';

// Settings page: server settings applied at runtime (stored on the server) and preferences of this browser.

Views.definicoes = (() => {
  const root = $('#settingsBody');
  const REFRESH_CHOICES = [[2000, 'a cada 2 s'], [4000, 'a cada 4 s'], [10000, 'a cada 10 s']];
  const THEMES = [['auto', 'Automático (do sistema)'], ['light', 'Claro'], ['dark', 'Escuro']];
  const LEVEL_LABELS = { debug: 'debug (tudo)', info: 'info', warn: 'warn (avisos e erros)', error: 'error (só erros)' };
  const ENV_ONLY = [
    ['APP_PASSWORD_HASH', 'palavra-passe de acesso (hash)'],
    ['APP_SECRET', 'chave que cifra as credenciais em disco'],
    ['DATA_DIR', 'pasta dos dados'],
    ['TRUST_PROXY, BASE_PATH', 'proxy e subcaminho'],
    ['ALLOW_PRIVATE_HOSTS', 'permitir servidores em redes privadas'],
  ];
  const refs = {};
  let snapshot = null;
  let built = false;

  function field(key, rule, current, fallback) {
    const id = `set-${key}`;
    const input = rule.values
      ? el('select', { id }, ...rule.values.map((v) => el('option', { value: v, textContent: LEVEL_LABELS[v] || v, selected: v === current })))
      : el('input', { id, type: 'number', min: rule.min, max: rule.max, value: current });
    refs.inputs[key] = input;
    const changed = snapshot.overridden.includes(key);
    return el('div', { className: 'setting' },
      el('label', { htmlFor: id, textContent: rule.label }),
      input,
      el('span', { className: 'mute', textContent: `ambiente: ${fallback}${rule.min ? ` · permitido ${rule.min}–${rule.max}` : ''}` }),
      changed ? el('span', { className: 'badge scheduled', textContent: 'alterado' }) : '');
  }

  function renderServer() {
    refs.inputs = {};
    const fields = Object.entries(snapshot.rules).map(([key, rule]) => field(key, rule, snapshot.values[key], snapshot.defaults[key]));
    refs.server.replaceChildren(
      el('h2', { textContent: 'Servidor' }),
      el('p', { className: 'mute', textContent: 'Estas definições aplicam-se de imediato e ficam guardadas no servidor. Os jobs em execução não são interrompidos.' }),
      el('div', { className: 'settings-grid' }, ...fields),
      refs.message,
      el('div', { className: 'actions' },
        el('button', { type: 'button', className: 'primary', textContent: 'Guardar', onclick: save }),
        el('button', { type: 'button', textContent: 'Repor valores do ambiente', onclick: resetAll })));
  }

  function readInputs() {
    return Object.fromEntries(Object.entries(refs.inputs).map(([key, input]) => [key, snapshot.rules[key].values ? input.value : Number(input.value)]));
  }

  async function send(values, success) {
    refs.message.textContent = '';
    try {
      const result = await api('PUT', 'api/settings', values);
      snapshot = result;
      renderServer();
      toast(result.changed.length ? success : 'Nada para alterar', 'ok');
    } catch (err) {
      refs.message.textContent = err.message;
    }
  }

  const save = () => send(readInputs(), 'Definições guardadas');
  const resetAll = () => send({ ...snapshot.defaults }, 'Valores do ambiente repostos');

  function renderBrowser() {
    const select = (label, current, choices, onchange) => el('div', { className: 'setting' },
      el('label', { textContent: label }),
      el('select', { onchange: (e) => onchange(e.target.value) }, ...choices.map(([value, text]) => el('option', { value: String(value), textContent: text, selected: String(value) === String(current) }))));
    refs.browser.replaceChildren(
      el('h2', { textContent: 'Neste navegador' }),
      el('p', { className: 'mute', textContent: 'Preferências guardadas só neste navegador.' }),
      el('div', { className: 'settings-grid' },
        select('Tema', prefs.theme, THEMES, (value) => { savePrefs({ theme: value }); toast('Tema aplicado', 'ok'); }),
        select('Atualização das páginas', prefs.refreshMs, REFRESH_CHOICES, (value) => { savePrefs({ refreshMs: Number(value) }); toast('Intervalo guardado', 'ok'); })));
  }

  function renderEnvOnly() {
    refs.env.replaceChildren(
      el('h2', { textContent: 'Só no cPanel' }),
      el('p', { className: 'mute', textContent: 'Estas variáveis não se alteram aqui, por segurança. Defina-as no Node.js Selector e reinicie a aplicação.' }),
      el('ul', { className: 'plain' }, ...ENV_ONLY.map(([name, text]) => el('li', {}, el('code', { textContent: name }), ` — ${text}`))));
  }

  function build() {
    refs.message = el('p', { className: 'err', role: 'status' });
    refs.server = el('div', { className: 'card' });
    refs.browser = el('div', { className: 'card' });
    refs.env = el('div', { className: 'card' });
    root.replaceChildren(refs.server, refs.browser, refs.env);
    renderBrowser();
    renderEnvOnly();
    built = true;
  }

  async function show() {
    try {
      snapshot = await api('GET', 'api/settings');
    } catch (err) {
      root.replaceChildren(emptyState('Não foi possível carregar as definições', err.message));
      built = false;
      return;
    }
    if (!built) build();
    renderServer();
  }

  return { show, hide() {} };
})();
