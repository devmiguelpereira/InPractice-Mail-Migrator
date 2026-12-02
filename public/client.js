'use strict';

const $ = (selector) => document.querySelector(selector);
const el = (tag, props = {}, ...kids) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...kids);
  return node;
};

let csrf = null;

// Relative URLs keep the app working when it is served from a sub-path (e.g. /migrar/).
async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    credentials: 'same-origin',
    headers: method === 'GET' ? {} : { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf || '' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({ ok: false, error: 'Resposta inválida do servidor' }));
  if (!json.ok) {
    const error = new Error(json.error || 'Erro');
    error.status = res.status;
    throw error;
  }
  return json;
}

// ---------------------------------------------------------------- session
function showApp(authenticated) {
  $('#login').hidden = authenticated;
  $('#app').hidden = !authenticated;
}

async function init() {
  const session = await api('GET', 'api/session');
  csrf = session.csrf;
  showApp(session.authenticated);
  if (session.authenticated) {
    refresh();
    setInterval(refresh, 4000);
  }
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

$('#logout').onclick = async () => {
  await api('POST', 'api/logout', {}).catch(() => {});
  window.location.reload();
};

// ---------------------------------------------------------------- form
const FIELDS = ['src_user', 'src_pass', 'dst_user', 'dst_pass'];
const PLACEHOLDERS = {
  src_user: 'usuário origem', src_pass: 'senha origem', dst_user: 'usuário destino', dst_pass: 'senha destino',
};

function addRow() {
  const row = el('div', { className: 'row' });
  FIELDS.forEach((field) => row.append(el('input', {
    name: field, placeholder: PLACEHOLDERS[field], required: true, autocomplete: 'off',
    type: field.endsWith('pass') ? 'password' : 'text',
  })));
  row.append(el('button', {
    type: 'button', title: 'Remover', textContent: '×',
    onclick: () => { if ($('#accounts').children.length > 1) row.remove(); },
  }));
  $('#accounts').append(row);
}

function endpoint(id) {
  const entries = [...document.querySelectorAll(`#${id} [data-k]`)].map((input) => [
    input.dataset.k, input.dataset.k === 'port' ? Number(input.value) : input.value.trim(),
  ]);
  return Object.fromEntries(entries);
}

['src', 'dst'].forEach((id) => {
  $(`#${id} [data-k=security]`).onchange = (event) => {
    $(`#${id} [data-k=port]`).value = event.target.value === 'ssl' ? 993 : 143;
  };
});

$('#addRow').onclick = addRow;
addRow();

$('#form').onsubmit = async (event) => {
  event.preventDefault();
  $('#formError').textContent = '';
  const accounts = [...$('#accounts').children].map((row) => Object.fromEntries(
    FIELDS.map((field) => [field, row.querySelector(`[name=${field}]`).value]),
  ));
  const src = endpoint('src');
  const dst = endpoint('dst');
  const insecure = src.security === 'none' || dst.security === 'none';
  if (insecure && !window.confirm('ATENÇÃO: sem TLS, as senhas e o correio viajam em claro pela rede. Continuar mesmo assim?')) return;
  try {
    await api('POST', 'api/jobs', {
      src,
      dst,
      accounts,
      options: {
        allowInsecure: insecure,
        verifyCert: $('#verify').checked,
        dryRun: $('#dry').checked,
        maxSizeMb: Number($('#maxsize').value),
        exclude: $('#exclude').value,
      },
    });
    document.querySelectorAll('#accounts input').forEach((input) => { input.value = ''; });
    refresh();
  } catch (err) {
    $('#formError').textContent = err.message;
  }
};

// ---------------------------------------------------------------- jobs
const STATES = {
  queued: 'na fila', running: 'executando', done: 'concluído', done_with_errors: 'concluído com erros',
  stalled: 'interrompido', stopped: 'parado', error: 'erro',
};
const FINISHED = ['done', 'done_with_errors', 'error'];
const ACTIVE = ['running', 'queued'];
const openLogs = new Set();

const megabytes = (bytes) => `${(bytes / 1048576).toFixed(1)} MB`;

function progressPercent(job) {
  if (FINISHED.includes(job.state)) return 100;
  const accounts = job.accountTotal || 0;
  if (!accounts) return 0;
  const inAccount = job.msgsTotal ? job.msgsDone / job.msgsTotal : 0;
  return Math.max(0, Math.min(100, Math.round((((job.accountIndex || 1) - 1) + inAccount) / accounts * 100)));
}

async function loadLog(id, pre) {
  try {
    const { log } = await api('GET', `api/jobs/${id}`);
    pre.textContent = log || '(vazio)';
    pre.scrollTop = pre.scrollHeight;
  } catch (err) {
    pre.textContent = err.message;
  }
}

async function jobAction(method, url) {
  try {
    await api(method, url, method === 'GET' ? undefined : {});
  } catch (err) {
    window.alert(err.message);
  }
  refresh();
}

function actionsFor(job, log) {
  const actions = el('div', { className: 'actions' });
  actions.append(el('button', {
    textContent: 'Log',
    onclick: () => {
      if (openLogs.has(job.id)) openLogs.delete(job.id); else openLogs.add(job.id);
      log.hidden = !openLogs.has(job.id);
      if (!log.hidden) loadLog(job.id, log);
    },
  }));
  if (ACTIVE.includes(job.state)) {
    actions.append(el('button', { textContent: 'Parar', onclick: () => jobAction('POST', `api/jobs/${job.id}/stop`) }));
  }
  if (job.canResume) {
    actions.append(el('button', { className: 'primary', textContent: 'Retomar', onclick: () => jobAction('POST', `api/jobs/${job.id}/resume`) }));
  }
  if (!ACTIVE.includes(job.state)) {
    actions.append(el('button', {
      className: 'danger', textContent: 'Apagar',
      onclick: () => { if (window.confirm('Apagar este job e seus logs?')) jobAction('DELETE', `api/jobs/${job.id}`); },
    }));
  }
  return actions;
}

function jobNode(job) {
  const totals = job.totals || {};
  const node = el('div', { className: 'job' });
  node.append(el('div', { className: 'job-head' },
    el('strong', { textContent: `${job.srcHost} → ${job.dstHost}${job.dryRun ? ' (simulação)' : ''}` }),
    el('span', { className: `badge ${job.state}`, textContent: STATES[job.state] || job.state })));
  node.append(el('div', { className: 'bar' }, el('i', { style: `width:${progressPercent(job)}%` })));
  const folder = job.folder ? ` · pasta: ${job.folder} (${job.msgsDone}/${job.msgsTotal})` : '';
  node.append(el('div', {
    className: 'mute',
    textContent: `Conta ${job.accountIndex || 0}/${job.accountTotal || 0}${folder} · copiados ${totals.copied || 0}`
      + ` · ignorados ${totals.skipped || 0} · falhas ${totals.failed || 0} · ${megabytes(totals.bytes || 0)}`,
  }));
  (job.accounts || []).filter((a) => a.error).forEach((a) => {
    node.append(el('div', { className: 'err', textContent: `${a.label}: ${a.error}` }));
  });
  if (job.message) node.append(el('div', { className: 'err', textContent: job.message }));
  const log = el('pre', { hidden: !openLogs.has(job.id) });
  node.append(actionsFor(job, log), log);
  if (!log.hidden) loadLog(job.id, log);
  return node;
}

async function refresh() {
  try {
    const { jobs } = await api('GET', 'api/jobs');
    const box = $('#jobs');
    box.className = '';
    box.replaceChildren(...(jobs.length ? jobs.map(jobNode) : [el('span', { className: 'mute', textContent: 'Nenhuma migração ainda.' })]));
  } catch (err) {
    if (err.status === 401) window.location.reload();
    $('#jobs').textContent = err.message;
  }
}

init().catch((err) => { $('#login').hidden = false; $('#loginError').textContent = err.message; });
