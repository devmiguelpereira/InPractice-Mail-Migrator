# InPractice Mail Migrator (Node.js)

Migrador de e-mails IMAP → IMAP no estilo do imapsync, 100% Node.js.
Servidor `http` nativo + `imapflow` (única dependência). Requer **Node 20+**.

## Rodar localmente
```bash
npm install
npm run hash -- 'SUA_SENHA'          # imprime o valor de APP_PASSWORD_HASH
APP_PASSWORD_HASH='scrypt$...' npm start    # http://127.0.0.1:3000
npm test                              # 21 testes (node:test, sem dependências extras)
```

## Publicar no cPanel (Setup Node.js App)
1. Compacte o projeto **sem** `node_modules/` e `data/` e envie/extraia em `/home/USUARIO/mailmigrate-node`
   (fora do `public_html`).
2. cPanel → **Setup Node.js App** → **Create Application**:
   - Node.js version: **20 ou superior** (22 é melhor)
   - Application mode: **Production**
   - Application root: `mailmigrate-node`
   - Application URL: o domínio/subdomínio (ex.: `migrar.seudominio.com`)
   - Application startup file: `app.js`
3. Em **Environment variables** adicione:

   | Variável | Valor |
   |---|---|
   | `APP_PASSWORD_HASH` | saída de `npm run hash -- 'SUA_SENHA'` (começa com `scrypt$`) |
   | `APP_SECRET` | texto aleatório longo (criptografa as senhas dos jobs em disco) |
   | `DATA_DIR` | `/home/USUARIO/mailmigrate-data` (fora do public_html) |
   | `TRUST_PROXY` | `1` (o Passenger fica na frente; vale para o IP do login e o cookie Secure) |
   | `BASE_PATH` | só se a URL for um subcaminho, ex.: `/migrar` |

4. Clique em **Run NPM Install** e depois **Start/Restart App**.
5. Abra a URL, entre com a senha e faça primeiro uma **Simulação** com uma conta de teste.

Para gerar o hash no próprio servidor: no topo da página do app o cPanel mostra o comando
`source /home/USUARIO/nodevenv/.../bin/activate`; rode-o no Terminal e depois `npm run hash -- 'SUA_SENHA'`.

## Como funciona
- A migração roda **dentro do processo Node** (sem PHP/Python). Cada job guarda `job.json`, `status.json`
  e `log.txt` em `DATA_DIR/jobs/<id>/`.
- Copia pasta a pasta preservando flags e data original; `\Recent` é descartado.
- Evita duplicados pelo `Message-ID` (ou hash de Data+Assunto+Remetente): **rodar de novo copia só o que falta**.
- Mapeia Sent/Drafts/Trash/Junk/Archive pelos atributos SPECIAL-USE do servidor e ajusta separador e prefixo
  `INBOX.` (Dovecot/cPanel).
- Reconecta até 3 vezes se a conexão cair; erros de uma mensagem (ex.: cota cheia) contam como "falha" e o job segue.
- Só **lê** a origem; nunca apaga nada lá.

## Segurança
- Login com senha (scrypt), sessão `HttpOnly` + `SameSite=Strict`, token CSRF, checagem de Origin,
  bloqueio de 15 min após 5 erros por IP, CSP estrita sem scripts inline.
- Bloqueia hosts que resolvem para rede privada/reservada (SSRF) e fixa o IP validado na conexão;
  portas permitidas: 143 e 993. `ALLOW_PRIVATE_HOSTS=1` desativa isso (só para IMAP interno).
- Senhas dos e-mails ficam em disco **criptografadas (AES-256-GCM)** só enquanto o job pode ser retomado
  e são apagadas ao concluir/dar erro. "Apagar" remove tudo.
- Use HTTPS (AutoSSL do cPanel). Opcional: proteja também com **Privacidade de Diretório**.

## Limites
- Se o Passenger/cPanel reiniciar o app, jobs em andamento viram **"interrompido"** (ou "parado" em
  reinício limpo); use **Retomar**.
- Contas OAuth-only (Gmail / Microsoft 365) precisam de senha de app ou IMAP básico habilitado.
- Os testes usam um servidor IMAP simulado em memória: **valide com uma conta real em modo Simulação**
  antes de migrar de verdade.
