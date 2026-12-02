'use strict';

// Runtime settings. Environment variables give the defaults; the Settings page stores overrides in
// DATA_DIR/settings.json (only the values that differ), applied on top of the live config object.

const fs = require('node:fs');
const { HttpError } = require('./errors');

const LOG_LEVELS = ['debug', 'info', 'warn', 'error'];
const HOUR_MS = 3600 * 1000;

const RULES = {
  maxConcurrentJobs: { label: 'Migrações em simultâneo', min: 1, max: 10 },
  credentialsTtlHours: { label: 'Retenção das credenciais (horas)', min: 1, max: 720 },
  sessionTtlHours: { label: 'Duração da sessão (horas)', min: 1, max: 72 },
  logLevel: { label: 'Nível do log', values: LOG_LEVELS },
  logRetentionDays: { label: 'Dias de log guardados', min: 1, max: 90 },
  logMaxMbPerDay: { label: 'Tamanho máximo do log por dia (MB)', min: 1, max: 200 },
};

function validValue(key, value) {
  const rule = RULES[key];
  if (rule.values) {
    if (!rule.values.includes(value)) throw new HttpError(422, `${rule.label}: valor inválido`);
    return value;
  }
  const number = Number(value);
  if (!Number.isInteger(number) || number < rule.min || number > rule.max) {
    throw new HttpError(422, `${rule.label}: use um número inteiro entre ${rule.min} e ${rule.max}`);
  }
  return number;
}

function readOverrides(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

class Settings {
  constructor({ file, config, onChange = () => {} }) {
    this.file = file;
    this.config = config;
    this.onChange = onChange;
    this.defaults = Object.fromEntries(Object.keys(RULES).map((key) => [key, config[key]]));
    this.overrides = {};
    const stored = readOverrides(file);
    for (const key of Object.keys(RULES)) {
      if (!(key in stored)) continue;
      try {
        this.overrides[key] = validValue(key, stored[key]); // a corrupt or out-of-range entry is ignored
      } catch {
        // keep the default
      }
    }
    Object.entries(this.overrides).forEach(([key, value]) => this.apply(key, value));
  }

  apply(key, value) {
    this.config[key] = value;
    if (key === 'sessionTtlHours') this.config.sessionTtlMs = value * HOUR_MS;
  }

  /** Current values, the environment defaults, which ones are overridden and the allowed ranges. */
  snapshot() {
    return {
      values: Object.fromEntries(Object.keys(RULES).map((key) => [key, this.config[key]])),
      defaults: this.defaults,
      overridden: Object.keys(this.overrides),
      rules: RULES,
    };
  }

  /** Validates every key first, so a bad value never leaves the settings half applied. */
  update(patch) {
    const body = patch && typeof patch === 'object' ? patch : {};
    const clean = {};
    for (const [key, value] of Object.entries(body)) {
      if (!RULES[key]) throw new HttpError(422, `Definição desconhecida: ${key}`);
      clean[key] = validValue(key, value);
    }
    const changed = Object.keys(clean).filter((key) => clean[key] !== this.config[key]);
    Object.entries(clean).forEach(([key, value]) => {
      this.apply(key, value);
      if (value === this.defaults[key]) delete this.overrides[key]; else this.overrides[key] = value;
    });
    this.persist();
    if (changed.length > 0) this.onChange(changed, this.config);
    return { changed, ...this.snapshot() };
  }

  persist() {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.overrides, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}

module.exports = { Settings, RULES };
