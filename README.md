# InPractice Mail Migrator (Node.js)

Migrador de emails IMAP → IMAP ao estilo do imapsync, 100 % Node.js.
Servidor `http` nativo + `imapflow` (única dependência). Requer **Node 20+**.

## Correr localmente
```bash
npm install
npm run hash -- 'A_SUA_PALAVRA_PASSE'   # imprime o valor de APP_PASSWORD_HASH
APP_PASSWORD_HASH='scrypt$...' npm start    # http://127.0.0.1:3000
npm test                                    # node:test, sem dependências extra
```

## Publicar no cPanel (Setup Node.js App)
1. Envie o projeto **sem** `node_modules/` e `data/` para `/home/UTILIZADOR/mailmigrate-node`
   (fora do `public_html`). Com o Git do cPanel, o ficheiro `.cpanel.yml` copia `app.js`, `src`, `scripts`
   e `public` (incluindo `public/fonts`) para essa pasta.
2. cPanel → **Setup Node.js App** → **Create Application**:
   - Node.js version: **20 ou superior** (22 é melhor)
   - Application mode: **Production**
   - Application root: `mailmigrate-node`
   - Application URL: o domínio/subdomínio (ex.: `migrar.seudominio.com`)
   - Application startup file: `app.js`
3. Em **Environment variables** adicione:

   | Variável | Valor |
   |---|---|
   | `APP_PASSWORD_HASH` | saída de `npm run hash -- 'A_SUA_PALAVRA_PASSE'` (começa por `scrypt$`). **Obrigatória**: sem ela a aplicação não arranca |
   | `APP_SECRET` | texto aleatório longo (cifra as palavras-passe dos jobs em disco) |
   | `DATA_DIR` | `/home/UTILIZADOR/mailmigrate-data` (fora do public_html) |
   | `TRUST_PROXY` | `1` (o Passenger fica à frente; vale para o IP do login e para o cookie Secure) |
   | `BASE_PATH` | só se a URL for um subcaminho, ex.: `/migrar` |
   | `CREDENTIALS_TTL_HOURS` | opcional, por omissão `24`: horas durante as quais as credenciais cifradas de um job parado ou terminado ficam guardadas |
   | `SESSION_TTL_HOURS` | opcional, por omissão `8`: duração da sessão de login |
   | `LOG_LEVEL` | opcional, por omissão `info` (`debug`, `info`, `warn`, `error`): nível do log da aplicação |
   | `LOG_RETENTION_DAYS` | opcional, por omissão `14`: dias de log guardados |
   | `LOG_MAX_MB_PER_DAY` | opcional, por omissão `20`: tamanho máximo do log de cada dia |

4. Clique em **Run NPM Install** e depois **Start/Restart App**.
5. Abra o URL, entre com a palavra-passe e faça primeiro uma **Simulação** com uma conta de teste.

### Notas de deploy
- **Não envie `node_modules/`.** O Node.js Selector do cPanel cria o seu próprio `node_modules` (uma ligação para o
  ambiente virtual); uma pasta enviada à mão pode entrar em conflito com o CloudLinux. Corra **Run NPM Install**.
- O ficheiro chama-se **`.cpanel.yml`** (com ponto à frente). Sem o ponto, o cPanel não o reconhece.
- Depois de enviar alterações: **Atualizar do remoto** e **Implementar comprometimento de HEAD**.
- `data/` e `node_modules/` estão no `.gitignore`: nunca vão para o repositório.

Para gerar o hash no próprio servidor: no topo da página da aplicação o cPanel mostra o comando
`source /home/UTILIZADOR/nodevenv/.../bin/activate`; execute-o no Terminal e depois
`npm run hash -- 'A_SUA_PALAVRA_PASSE'`.

## Como funciona
- A migração corre **dentro do processo Node** (sem PHP/Python). Cada job guarda `job.json`, `status.json`
  e `log.txt` em `DATA_DIR/jobs/<id>/`.
- Copia pasta a pasta, preservando flags e data original; `\Recent` é descartado.
- Evita duplicados pelo `Message-ID` (ou, sem ele, hash de Data+Assunto+Remetente, contando as cópias já
  existentes no destino): **correr de novo copia só o que falta**.
- Mapeia Sent/Drafts/Trash/Junk/Archive pelos atributos SPECIAL-USE do servidor e ajusta separador e prefixo
  `INBOX.` (Dovecot/cPanel).
- **Gmail como origem:** as pastas de sistema de `[Gmail]/…` são mapeadas para o papel equivalente no destino;
  "Todo o correio", "Com estrela" e "Importante" são ignoradas porque duplicariam mensagens.
- Enquanto grava uma mensagem no destino já descarrega a seguinte da origem (até 25 MB cada, para limitar a memória).
- Se uma pasta falhar (3 tentativas), o erro fica no log, conta como falha e **as restantes pastas continuam**.
  Erros de uma mensagem (ex.: quota cheia) contam como "falha" e o job segue.
- **Verificação pós-migração:** depois de copiar cada pasta (fora da Simulação) volta a ler o destino e confirma que cada
  mensagem da origem lá está. As que faltam sem erro registado deixam a conta em "concluído com erros"; as ignoradas por
  tamanho são contadas à parte.
- Cada mensagem recusada pelo servidor fica listada (conta, pasta, uid, motivo) no **Detalhe (CSV)**.
- Só **lê** a origem; nunca apaga nada lá.

## Interface
Menu lateral com sete áreas (o ecrã adapta-se ao telemóvel):

- **Dashboard**: contagens por estado, mensagens e dados copiados, taxa de sucesso, atividade dos últimos 14 dias,
  saúde do servidor (capacidade, memória, tempo ativo, avisos e erros de 24 h), migrações recentes e próximas execuções.
- **Nova migração**: o formulário (servidores, contas, opções, filtros) e **Quando executar**: agora ou agendada.
- **Ativas**: progresso ao vivo de cada migração (percentagem por conta e por pasta, velocidade em mensagens e MB
  por minuto, tempo restante da pasta atual) com Parar/Monitor. As migrações correm no servidor, em segundo plano:
  pode fechar o navegador e voltar mais tarde.
- **Migrações**: tabela com filtros (ativas, agendadas, concluídas, com erros, paradas), pesquisa por servidor e paginação.
- **Monitor** (`#/migracao/<id>`, abre-se a partir de qualquer lista): contas, verificação por pasta, falhas por mensagem
  e log em direto, com as ações da migração e os descarregáveis.
- **Agendador**: ver, pausar, reagendar, executar agora ou remover agendamentos.
- **Logs do servidor**: log da aplicação com filtro por nível e texto, linhas expansíveis e modo "seguir".
- **Definições**: valores do servidor aplicados de imediato (migrações em simultâneo, retenção das credenciais,
  duração da sessão, nível, retenção e tamanho do log; guardados em `DATA_DIR/settings.json`) e preferências deste
  navegador (tema claro/escuro/automático, intervalo de atualização).

### Agendador: o que tem de saber
- Um agendamento corre **uma vez** à hora marcada ou **repete-se a cada N horas** até uma data limite.
- Para executar mais tarde, as credenciais ficam guardadas cifradas até ao fim do agendamento (o prazo normal de
  retenção não se aplica enquanto houver uma execução pendente).
- O agendador vive dentro do processo Node.js. O Passenger pode parar aplicações sem tráfego, e uma aplicação parada
  não dispara nada. Crie uma tarefa **Cron** no cPanel que chame o endereço `/health` (sem sessão) a cada 5 minutos:
  `*/5 * * * * curl -fsS -o /dev/null https://o-seu-dominio/migrar/health`. Cada chamada também dispara as execuções devidas.
- Se a aplicação esteve parada à hora marcada, o agendamento corre assim que ela volta, **uma só vez**: as horas
  perdidas de uma repetição não são repetidas.
- Dois agendamentos nunca correm o mesmo job em simultâneo; se o limite de migrações simultâneas estiver cheio, a
  execução fica à espera e é tentada no ciclo seguinte (30 s).

## Funcionalidades do ecrã
- **Fornecedor** (Gmail, Outlook/Microsoft 365, Yahoo, iCloud, Zoho): preenche host, porta e segurança.
- **Testar ligação**: faz login só de leitura e conta as pastas, antes de lançar o job.
- **Importar CSV** de contas (`src_user, src_pass, dst_user, dst_pass`; separador `,` ou `;`; cabeçalho opcional).
- **Escolha de pastas**: depois de "Testar ligação" na origem aparece a lista de pastas com caixas; as desmarcadas são excluídas (somam-se aos padrões de "Pastas a ignorar").
- **Filtro por data** (desde / até, inclusive): só copia mensagens cuja data de chegada está na janela; as restantes ficam na origem e não contam como falta na verificação.
- **Mapear pastas**: regras `origem => destino` (uma por linha; `/` separa subpastas, e a aplicação converte para o
  separador e o prefixo do destino). Têm prioridade sobre o mapeamento automático; várias origens podem apontar para o
  mesmo destino (ficam juntas, sem duplicados). Não há "uma pasta para várias".
- **Validar todas as contas**: testa o login de cada linha (origem e destino) antes de lançar; as linhas ficam a verde ou a vermelho, com o motivo.
- **Relatório** (resumo por conta), **Detalhe (CSV)** (verificação por pasta e lista de falhas por mensagem) e **Log completo**, descarregáveis por job (CSV com `;`).
- **Sincronizar de novo**: disponível enquanto as credenciais estiverem guardadas (opção "Manter as credenciais
  cifradas…" ao criar o job). Só copia o que falta.

## Retoma automática
Se a aplicação reiniciar (deploy, limites do CloudLinux, Passenger), os jobs interrompidos **continuam sozinhos**
ao arrancar, desde que ainda tenham credenciais guardadas. Um job parado com o botão **Parar** não é retomado
automaticamente. Um job só é retomado depois de deixar de ser atualizado há mais de 90 s, para não correr em
duplicado se existir outra instância viva.

## Diagnóstico e logs
A aplicação escreve um log próprio em `DATA_DIR/logs/app-AAAA-MM-DD.jsonl` (uma linha JSON por evento, rotação
diária, ficheiros `0600`). Serve para perceber, com dados, o que melhorar em produção.

- **Regista:** arranques e encerramentos, quedas (com stack), pedidos lentos ou com erro, logins (ok, falhado,
  bloqueado), ciclo de vida dos jobs (início, retoma automática, fim, mensagens e MB por minuto), cada pasta
  (duração, tamanho, recusas, verificação), reconexões por causa, contas que falham, erros do navegador, e a
  cada minuto (15 min em repouso) memória, carga e atraso do event loop.
- **Nunca regista:** palavras-passe, tokens, cookies nem o conteúdo das mensagens. Emails ficam mascarados
  (`a***@dominio`), IPs truncados (`203.0.113.x`), nomes de pastas só como *hash* e os caminhos do servidor ocultos.
  As mensagens de erro de servidores remotos podem, ainda assim, citar nomes de pastas: reveja o ficheiro antes de
  o partilhar fora da equipa.
- **Botão "Diagnóstico"** (cabeçalho): descarrega `diagnostico-AAAAMMDD-HHMM.jsonl` com o ambiente, o resumo dos
  50 jobs mais recentes (contas mascaradas, totais, verificação, motivos de recusa) e o log dos últimos 14 dias.
- **Análise:** `npm run analyze -- diagnostico-XXXX.jsonl` resume o período e lista as melhorias que a evidência
  indica (quedas, memória, event loop, reconexões, recusas, faltas na verificação, segurança do login, erros do
  navegador…), por ordem de gravidade. Também pode enviar o ficheiro para análise.
- **Quando descarregar:** depois das primeiras migrações a sério, depois de qualquer queda ou comportamento
  estranho, e uma vez por semana enquanto a aplicação for nova.

## Lista de verificação para produção
Antes de entregar a aplicação a utilizadores reais, confirme:

- [ ] **HTTPS** ativo no domínio (AutoSSL do cPanel). A aplicação envia HSTS nas respostas HTTPS.
- [ ] `APP_PASSWORD_HASH` definido (sem ele a aplicação não arranca) com uma palavra-passe longa.
- [ ] `APP_SECRET` definido com um texto aleatório longo. Sem ele a chave de cifra fica em `DATA_DIR/.secret`, ao lado
      dos dados: quem copiar a pasta consegue decifrar as credenciais guardadas. A aplicação avisa no arranque.
- [ ] `TRUST_PROXY=1`. Sem isto todos os pedidos parecem vir do mesmo IP (um atacante bloqueia todos os utilizadores)
      e o cookie não leva `Secure`. A aplicação avisa no arranque.
- [ ] `DATA_DIR` **fora** do `public_html` e com cópias de segurança (jobs, `settings.json`, `schedules.json`).
- [ ] Node.js Selector com **uma só instância** (sessões, bloqueios de login e jobs ativos vivem em memória).
- [ ] Tarefa **Cron** a chamar `/health` a cada 5 minutos, se usar o Agendador (ver acima).
- [ ] Uma **Simulação** e uma migração pequena de teste com contas reais, e um **Diagnóstico** descarregado e revisto.

### Limitações conhecidas
- Uma única palavra-passe de acesso, partilhada por todos os operadores (sem utilizadores nem papéis).
- O IP dos servidores IMAP é resolvido e fixado quando o job é criado (proteção contra SSRF). Num agendamento que dure
  semanas, se o fornecedor mudar o IP, as execuções falham com erro de ligação: crie o job de novo.
- Uma repetição sem data limite termina ao fim de 90 dias (máximo 365), para as credenciais não ficarem guardadas
  indefinidamente.
- As sessões expiram ao fim de 24 h no máximo, mesmo com atividade contínua.
- Os testes automáticos cobrem o servidor (cerca de 95 % das linhas); o código do navegador foi verificado à mão.

## Segurança
- Login com palavra-passe (scrypt), sessão `HttpOnly` + `SameSite=Strict`, token CSRF, verificação de Origin,
  bloqueio de 15 min após 5 erros por IP, CSP estrita sem scripts inline.
- Com `TRUST_PROXY=1` conta-se a **última** entrada de `X-Forwarded-For` (a acrescentada pelo proxy); as
  anteriores vêm do cliente e podem ser falsificadas.
- Bloqueia hosts que resolvem para rede privada/reservada (SSRF) e fixa o IP validado na ligação;
  portas permitidas: 143 e 993. `ALLOW_PRIVATE_HOSTS=1` desativa isto (só para IMAP interno).
- O modo **sem TLS** exige confirmação explícita, porque as palavras-passe viajam em claro.
- As palavras-passe dos emails ficam em disco **cifradas (AES-256-GCM)** só enquanto o job pode ser retomado ou
  sincronizado de novo, e são apagadas ao concluir (salvo a opção de as manter), quando o prazo
  `CREDENTIALS_TTL_HOURS` expira, ou ao "Apagar".
- Use HTTPS (AutoSSL do cPanel). Opcional: proteja também com **Privacidade de Diretório**.

## Limites
- Sessões, bloqueios de login e jobs ativos vivem em memória do processo: confirme no Node.js Selector que o
  Passenger corre **uma só instância**.
- Contas só com OAuth (Gmail / Microsoft 365) precisam de palavra-passe de aplicação ou IMAP básico ativo.
- Os testes usam um servidor IMAP simulado em memória: **valide com uma conta real em modo Simulação**
  antes de migrar a sério.
