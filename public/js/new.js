'use strict';

// New migration form: accounts, CSV import, provider presets, folder picker, connection tests, validation, submit.
// ---------------------------------------------------------------- form
const FIELDS = ['src_user', 'src_pass', 'dst_user', 'dst_pass'];
const INSECURE_WARNING = 'ATENÇÃO: sem TLS, as palavras-passe e o correio viajam em claro pela rede. Continuar mesmo assim?';
const PLACEHOLDERS = {
  src_user: 'utilizador origem', src_pass: 'palavra-passe origem', dst_user: 'utilizador destino', dst_pass: 'palavra-passe destino',
};

function addRow(values = {}) {
  const row = el('div', { className: 'row' });
  FIELDS.forEach((field) => row.append(el('input', {
    name: field, value: values[field] || '', placeholder: PLACEHOLDERS[field], required: true, autocomplete: 'off',
    type: field.endsWith('pass') ? 'password' : 'text',
  })));
  row.addEventListener('input', () => setRowState(row, '', '')); // editing a row invalidates its validation result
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

// Provider presets fill host, security and port; the user can still edit them afterwards.
const PROVIDERS = {
  gmail: { host: 'imap.gmail.com', security: 'ssl', port: 993 },
  outlook: { host: 'outlook.office365.com', security: 'ssl', port: 993 },
  yahoo: { host: 'imap.mail.yahoo.com', security: 'ssl', port: 993 },
  icloud: { host: 'imap.mail.me.com', security: 'ssl', port: 993 },
  zoho: { host: 'imap.zoho.com', security: 'ssl', port: 993 },
};

document.querySelectorAll('[data-preset]').forEach((select) => {
  const box = select.closest('fieldset');
  const hostInput = box.querySelector('[data-k=host]');
  select.onchange = () => {
    const preset = PROVIDERS[select.value];
    if (!preset) return;
    hostInput.value = preset.host;
    box.querySelector('[data-k=security]').value = preset.security;
    box.querySelector('[data-k=port]').value = preset.port;
  };
  hostInput.oninput = () => { select.value = ''; }; // typing a host makes it a manual setup again
});

$('#addRow').onclick = () => addRow();
addRow();

// ---------------------------------------------------------------- CSV import
const MAX_CSV_BYTES = 1024 * 1024;
const MAX_CSV_ERRORS_SHOWN = 5;

const isBlankRow = (row) => [...row.querySelectorAll('input')].every((input) => !input.value);

function showCsvMessage(text, isError) {
  const box = $('#csvMsg');
  box.textContent = text;
  box.className = isError ? 'err' : 'mute';
}

function summariseCsvErrors(errors) {
  const shown = errors.slice(0, MAX_CSV_ERRORS_SHOWN).join(' · ');
  return errors.length > MAX_CSV_ERRORS_SHOWN ? `${shown} · (+${errors.length - MAX_CSV_ERRORS_SHOWN} linhas)` : shown;
}

$('#importCsv').onclick = () => $('#csvFile').click();
$('#csvFile').onchange = async (event) => {
  const [file] = event.target.files;
  event.target.value = '';
  showCsvMessage('', false);
  if (!file) return;
  if (file.size > MAX_CSV_BYTES) {
    showCsvMessage('Ficheiro demasiado grande (máximo 1 MB)', true);
    return;
  }
  const { accounts, errors } = window.csvImport.parseAccountsCsv(await file.text());
  if (accounts.length > 0) {
    [...$('#accounts').children].filter(isBlankRow).forEach((row) => row.remove());
    accounts.forEach((account) => addRow(account));
  }
  const imported = accounts.length > 0 ? `${accounts.length} conta(s) importada(s). ` : '';
  showCsvMessage(imported + summariseCsvErrors(errors), errors.length > 0);
};

// ---------------------------------------------------------------- folder picker
// Folders read by "Testar ligação" on the source. Unchecked ones become exclusions when the job is created,
// but only while the source host is still the one the list was read from.
const picker = { host: '', names: [], unchecked: new Set() };

function renderFolderPicker(names, host) {
  if (host !== picker.host) picker.unchecked = new Set(); // a different server: start from "everything"
  picker.host = host;
  picker.names = names;
  const toggle = (name) => (event) => {
    if (event.target.checked) picker.unchecked.delete(name); else picker.unchecked.add(name);
  };
  $('#folderList').replaceChildren(...names.map((name) => el('label', {},
    el('input', { type: 'checkbox', checked: !picker.unchecked.has(name), onchange: toggle(name) }), name)));
  $('#folderPicker').hidden = names.length === 0;
}

function setAllFolders(checked) {
  picker.unchecked = checked ? new Set() : new Set(picker.names);
  renderFolderPicker(picker.names, picker.host);
}

/** Manual exclusion patterns plus the folders unchecked in the picker. */
function excludeList() {
  const unchecked = picker.host === endpoint('src').host ? [...picker.unchecked] : [];
  return [$('#exclude').value, ...unchecked].filter(Boolean).join('\n');
}

$('#foldersAll').onclick = () => setAllFolders(true);
$('#foldersNone').onclick = () => setAllFolders(false);

// ---------------------------------------------------------------- connection test
const TEST_RETRIES = 3;
const TEST_RETRY_DELAY_MS = 1000;
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** One login test; waits and retries when the server says too many tests are running at once. */
async function callTest(target, user, pass, insecure) {
  const body = { endpoint: target, user, pass, verifyCert: $('#verify').checked, allowInsecure: insecure };
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await api('POST', 'api/test-connection', body);
    } catch (err) {
      if (err.status !== 429 || attempt >= TEST_RETRIES) throw err;
      await sleep(TEST_RETRY_DELAY_MS * attempt);
    }
  }
}

async function testEndpoint(side, button) {
  const out = button.parentElement.querySelector('.test-result');
  const setResult = (text, state) => { out.textContent = text; out.className = `test-result ${state}`; };
  const first = $('#accounts').children[0];
  const user = first ? first.querySelector(`[name=${side}_user]`).value : '';
  const pass = first ? first.querySelector(`[name=${side}_pass]`).value : '';
  if (!user || !pass) {
    setResult('Preencha primeiro o utilizador e a palavra-passe da primeira conta', 'err');
    return;
  }
  const target = endpoint(side);
  const insecure = target.security === 'none';
  if (insecure && !window.confirm(INSECURE_WARNING)) return;
  button.disabled = true;
  setResult('A testar…', 'mute');
  try {
    const result = await callTest(target, user, pass, insecure);
    setResult(`Ligação OK · ${result.folders} pastas`, 'ok');
    if (side === 'src') renderFolderPicker(result.names || [], target.host);
  } catch (err) {
    setResult(err.message, 'err');
  } finally {
    button.disabled = false;
  }
}

document.querySelectorAll('[data-test]').forEach((button) => {
  button.onclick = () => testEndpoint(button.dataset.test, button);
});

// ---------------------------------------------------------------- validate every account before starting
const VALIDATE_CONCURRENCY = 3; // stays under the server limit of simultaneous tests
const MAX_VALIDATE_PROBLEMS_SHOWN = 5;
const SIDE_LABEL = { src: 'Origem', dst: 'Destino' };
let validation = null; // { cancelled } while a validation is running

function setRowState(row, state, message = '') {
  if (state) row.dataset.state = state; else delete row.dataset.state;
  row.title = message;
}

function showValidateMessage(text, isError) {
  const box = $('#validateMsg');
  box.textContent = text;
  box.className = isError ? 'err' : 'mute';
}

/** Returns '' when both logins work, otherwise a short description of the first problem. */
async function validateRow(row, targets, insecure) {
  for (const side of ['src', 'dst']) {
    const user = row.querySelector(`[name=${side}_user]`).value;
    const pass = row.querySelector(`[name=${side}_pass]`).value;
    if (!user || !pass) return `${SIDE_LABEL[side]}: utilizador ou palavra-passe em branco`;
    try {
      await callTest(targets[side], user, pass, insecure);
    } catch (err) {
      return `${SIDE_LABEL[side]}: ${err.message}`;
    }
  }
  return '';
}

function validationSummary(total, problems) {
  if (problems.length === 0) return `Todas as ${total} contas ligam com sucesso.`;
  const shown = problems.slice(0, MAX_VALIDATE_PROBLEMS_SHOWN).map((p) => p.text).join(' · ');
  const more = problems.length > MAX_VALIDATE_PROBLEMS_SHOWN ? ` · (+${problems.length - MAX_VALIDATE_PROBLEMS_SHOWN})` : '';
  return `${total - problems.length} de ${total} contas ligam; ${problems.length} com problema. ${shown}${more}`;
}

async function validateAll() {
  const button = $('#validateAll');
  if (validation) {
    validation.cancelled = true;
    return;
  }
  const rows = [...$('#accounts').children];
  const targets = { src: endpoint('src'), dst: endpoint('dst') };
  if (!targets.src.host || !targets.dst.host) {
    showValidateMessage('Preencha primeiro os servidores de origem e de destino', true);
    return;
  }
  const insecure = targets.src.security === 'none' || targets.dst.security === 'none';
  if (insecure && !window.confirm(INSECURE_WARNING)) return;

  const state = { cancelled: false };
  validation = state;
  button.textContent = 'Cancelar validação';
  rows.forEach((row) => setRowState(row, 'pending', 'A validar…'));
  const problems = [];
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < rows.length && !state.cancelled) {
      const index = next;
      next += 1;
      const problem = await validateRow(rows[index], targets, insecure);
      setRowState(rows[index], problem ? 'bad' : 'ok', problem);
      if (problem) problems.push({ index, text: `Linha ${index + 1}: ${problem}` });
      done += 1;
      showValidateMessage(`A validar… ${done}/${rows.length}`, false);
    }
  };
  await Promise.all(Array.from({ length: VALIDATE_CONCURRENCY }, worker));
  rows.filter((row) => row.dataset.state === 'pending').forEach((row) => setRowState(row, '', ''));
  problems.sort((a, b) => a.index - b.index);
  showValidateMessage(state.cancelled ? `Validação cancelada (${done}/${rows.length} feitas)` : validationSummary(rows.length, problems), problems.length > 0);
  button.textContent = 'Validar todas as contas';
  validation = null;
}

$('#validateAll').onclick = validateAll;

// ---------------------------------------------------------------- when to run: now or on a schedule
const SCHEDULE_LEAD_MS = 60 * 60 * 1000;
const SCHEDULE_ROUND_MS = 5 * 60 * 1000;
const PAST_TOLERANCE_MS = 60 * 1000;

const wantsSchedule = () => $('input[name=when]:checked').value === 'later';

function toggleSchedule() {
  const later = wantsSchedule();
  $('#scheduleFields').hidden = !later;
  $('#scheduleNote').hidden = !later;
  $('#submitJob').textContent = later ? 'Agendar migração' : 'Iniciar migração';
}

/** Local "YYYY-MM-DDTHH:MM" for a datetime-local input. */
function localInputValue(ms) {
  const date = new Date(ms - new Date(ms).getTimezoneOffset() * 60000);
  return date.toISOString().slice(0, 16);
}

/** Called by the scheduler page: opens the form already set to "Agendar" with a sensible start time. */
function prefillSchedule() {
  $('input[name=when][value=later]').checked = true;
  if (!$('#runAt').value) $('#runAt').value = localInputValue(Math.ceil((Date.now() + SCHEDULE_LEAD_MS) / SCHEDULE_ROUND_MS) * SCHEDULE_ROUND_MS);
  toggleSchedule();
}

$$('input[name=when]').forEach((radio) => { radio.onchange = toggleSchedule; });

function readSchedule() {
  if (!wantsSchedule()) return null;
  if (!$('#runAt').value) throw new Error('Escolha a data e a hora de início');
  const start = new Date($('#runAt').value);
  if (start.getTime() < Date.now() - PAST_TOLERANCE_MS) throw new Error('A data de início já passou');
  const until = $('#repeatUntil').value;
  const repeat = $('#repeatHours').value;
  return {
    runAt: start.toISOString(),
    repeatHours: repeat ? Number(repeat) : null,
    until: until ? new Date(until).toISOString() : null,
  };
}

$('#form').onsubmit = async (event) => {
  event.preventDefault();
  $('#formError').textContent = '';
  const accounts = [...$('#accounts').children].map((row) => Object.fromEntries(
    FIELDS.map((field) => [field, row.querySelector(`[name=${field}]`).value]),
  ));
  const src = endpoint('src');
  const dst = endpoint('dst');
  const insecure = src.security === 'none' || dst.security === 'none';
  if (insecure && !window.confirm(INSECURE_WARNING)) return;
  try {
    const schedule = readSchedule();
    await api('POST', 'api/jobs', {
      src,
      dst,
      accounts,
      schedule,
      options: {
        allowInsecure: insecure,
        keepCredentials: $('#keep').checked,
        verifyCert: $('#verify').checked,
        dryRun: $('#dry').checked,
        maxSizeMb: Number($('#maxsize').value),
        exclude: excludeList(),
        folderMap: $('#folderMap').value,
        since: $('#since').value,
        until: $('#until').value,
      },
    });
    document.querySelectorAll('#accounts input').forEach((input) => { input.value = ''; });
    toast(schedule ? 'Migração agendada' : 'Migração iniciada em segundo plano', 'ok');
    window.location.hash = schedule ? '#/agendador' : '#/ativas';
  } catch (err) {
    $('#formError').textContent = err.message;
  }
};
