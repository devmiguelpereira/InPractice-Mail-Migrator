'use strict';

// Usage: npm run hash -- 'minha senha'   (prints the value for APP_PASSWORD_HASH)
const { hashPassword } = require('../src/secure');

const password = process.argv[2];
if (!password) {
  process.stderr.write("Uso: npm run hash -- 'SUA_SENHA'\n");
  process.exit(1);
}
process.stdout.write(`${hashPassword(password)}\n`);
