'use strict';

const { HttpError } = require('./errors');
const { isSelectable } = require('./folders');

const TEST_TIMEOUT_MS = 20000;
const MAX_FOLDER_NAMES = 500; // enough for the folder picker without an unbounded response
const CERT_CODES = /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|HOSTNAME_MISMATCH/i;
const NETWORK_CODES = /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|TIMEOUT/i;

/** Maps a connection error to a message that is safe to show (never echoes credentials). */
function friendlyMessage(err) {
  const code = String(err.code || err.name || '');
  if (err.authenticationFailed) return 'Utilizador ou palavra-passe recusados pelo servidor';
  if (CERT_CODES.test(code) || CERT_CODES.test(String(err.message))) {
    return 'Certificado SSL inválido; desmarque "Verificar certificados SSL" apenas se confiar neste servidor';
  }
  if (NETWORK_CODES.test(code) || NETWORK_CODES.test(String(err.message))) {
    return 'Não foi possível ligar ao servidor (host, porta ou segurança incorretos, ou servidor inacessível)';
  }
  return `Falha na ligação: ${err.responseText || err.message || 'erro desconhecido'}`;
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Logs in to one IMAP endpoint and counts its folders. Read-only: nothing is created or changed.
 * `endpoint` must already have been validated (host, port, pinned ip).
 */
async function testConnection({ endpoint, user, pass, verifyCert, clientFactory, timeoutMs = TEST_TIMEOUT_MS }) {
  const client = clientFactory(endpoint, { user, pass }, { verifyCert });
  try {
    const selectable = await withTimeout((async () => {
      await client.connect();
      return (await client.list()).filter(isSelectable);
    })(), timeoutMs);
    return { folders: selectable.length, names: selectable.slice(0, MAX_FOLDER_NAMES).map((f) => f.path) };
  } catch (err) {
    throw new HttpError(422, friendlyMessage(err));
  } finally {
    await client.logout().catch(() => client.close());
  }
}

module.exports = { testConnection, friendlyMessage };
