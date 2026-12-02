'use strict';

const dns = require('node:dns').promises;
const net = require('node:net');
const { HttpError } = require('./errors');

const HOST_RE = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;
const SECURITY_MODES = ['ssl', 'starttls', 'none'];
const MAX_FIELD = 512;
const MAX_EXCLUDES = 500;
const MAX_FOLDER_RULES = 200;
const MAX_RULE_PART = 200;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_SIZE_MB = 500;

const blocked = new net.BlockList();
[
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3],
].forEach(([addr, bits]) => blocked.addSubnet(addr, bits, 'ipv4'));
[['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96], ['2002::', 16], ['::', 96]]
  .forEach(([addr, bits]) => blocked.addSubnet(addr, bits, 'ipv6'));

function isPrivateAddress(ip) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  const address = mapped ? mapped[1] : ip;
  return blocked.check(address, net.isIPv6(address) ? 'ipv6' : 'ipv4');
}

async function validateEndpoint(input, label, config, lookup, allowInsecure = false) {
  const raw = input && typeof input === 'object' ? input : {};
  const host = String(raw.host || '').trim().toLowerCase();
  const port = Number(raw.port);
  const security = String(raw.security || 'ssl');
  if (!HOST_RE.test(host) && !net.isIP(host)) throw new HttpError(422, `${label}: host inválido`);
  if (!config.allowedPorts.includes(port)) throw new HttpError(422, `${label}: porta não permitida (use ${config.allowedPorts.join(' ou ')})`);
  if (!SECURITY_MODES.includes(security)) throw new HttpError(422, `${label}: modo de segurança inválido`);
  if (security === 'none' && !allowInsecure) {
    throw new HttpError(422, `${label}: sem TLS as palavras-passe viajam em claro; confirme explicitamente (allowInsecure)`);
  }

  let addresses;
  try {
    addresses = net.isIP(host) ? [host] : (await lookup(host, { all: true })).map((a) => a.address);
  } catch {
    throw new HttpError(422, `${label}: host não resolve no DNS`);
  }
  if (addresses.length === 0) throw new HttpError(422, `${label}: host não resolve no DNS`);
  if (!config.allowPrivateHosts && addresses.some(isPrivateAddress)) {
    throw new HttpError(422, `${label}: host aponta para rede privada/reservada`);
  }
  return { host, port, security, ip: addresses[0] }; // ip is pinned so DNS cannot change after validation
}

function validateAccounts(rows, config) {
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > config.maxAccounts) {
    throw new HttpError(422, `Informe de 1 a ${config.maxAccounts} contas`);
  }
  return rows.map((row, i) => {
    const account = {};
    for (const field of ['src_user', 'src_pass', 'dst_user', 'dst_pass']) {
      const value = row && typeof row[field] === 'string' ? row[field] : '';
      // eslint-disable-next-line no-control-regex
      if (!value || value.length > MAX_FIELD || /[\u0000-\u001f]/.test(value)) {
        throw new HttpError(422, `Conta ${i + 1}: campo ${field} inválido`);
      }
      account[field] = value;
    }
    return account;
  });
}

/** Optional calendar day as YYYY-MM-DD; rejects impossible dates such as 2024-02-31. */
function parseDay(value, label) {
  const text = String(value || '').trim();
  if (!text) return null;
  const valid = DAY_RE.test(text) && new Date(`${text}T00:00:00Z`).toISOString().slice(0, 10) === text;
  if (!valid) throw new HttpError(422, `${label}: data inválida (use AAAA-MM-DD)`);
  return text;
}

/** Lines "source => target" into [{from, to}]; a malformed line is an error, never silently dropped. */
function parseFolderMap(text) {
  const rules = [];
  String(text || '').split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (!line) return;
    const parts = line.split('=>').map((part) => part.trim());
    // eslint-disable-next-line no-control-regex
    const bad = parts.length !== 2 || parts.some((p) => !p || p.length > MAX_RULE_PART || /[\u0000-\u001f]/.test(p));
    if (bad) throw new HttpError(422, `Mapeamento de pastas, linha ${index + 1}: use "origem => destino"`);
    rules.push({ from: parts[0], to: parts[1] });
  });
  if (rules.length > MAX_FOLDER_RULES) throw new HttpError(422, `Mapeamento de pastas: no máximo ${MAX_FOLDER_RULES} regras`);
  return rules;
}

function validateOptions(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const since = parseDay(raw.since, 'Data inicial');
  const until = parseDay(raw.until, 'Data final');
  if (since && until && since > until) throw new HttpError(422, 'A data inicial é posterior à data final');
  const exclude = String(raw.exclude || '').split(/\r?\n/).map((s) => s.trim()).filter((s) => s && s.length <= 200);
  const maxSize = Number.parseInt(raw.maxSizeMb, 10);
  return {
    verifyCert: raw.verifyCert !== false,
    dryRun: raw.dryRun === true,
    keepCredentials: raw.keepCredentials === true,
    since,
    until,
    folderMap: parseFolderMap(raw.folderMap),
    exclude: exclude.slice(0, MAX_EXCLUDES),
    maxSizeMb: Number.isFinite(maxSize) ? Math.max(0, Math.min(MAX_SIZE_MB, maxSize)) : 0,
  };
}

async function validateJobInput(input, config, lookup = dns.lookup) {
  const body = input && typeof input === 'object' ? input : {};
  const allowInsecure = Boolean(body.options && body.options.allowInsecure === true);
  const [src, dst] = await Promise.all([
    validateEndpoint(body.src, 'Origem', config, lookup, allowInsecure),
    validateEndpoint(body.dst, 'Destino', config, lookup, allowInsecure),
  ]);
  return { src, dst, options: validateOptions(body.options), accounts: validateAccounts(body.accounts, config) };
}

function validateCredential(value, label) {
  // eslint-disable-next-line no-control-regex
  if (typeof value !== 'string' || !value || value.length > MAX_FIELD || /[\u0000-\u001f]/.test(value)) {
    throw new HttpError(422, `${label} inválido`);
  }
  return value;
}

/** Input of the "test connection" action: one endpoint plus one pair of credentials. */
async function validateTestInput(input, config, lookup = dns.lookup) {
  const body = input && typeof input === 'object' ? input : {};
  const endpoint = await validateEndpoint(body.endpoint, 'Servidor', config, lookup, body.allowInsecure === true);
  return {
    endpoint,
    user: validateCredential(body.user, 'Utilizador'),
    pass: validateCredential(body.pass, 'Palavra-passe'),
    verifyCert: body.verifyCert !== false,
  };
}

module.exports = { validateJobInput, validateTestInput, isPrivateAddress };
