#!/usr/bin/env bash
# Deploy do bot no próprio servidor: atualiza o código do git, instala as
# dependências e reinicia o processo pm2 rodando src/index.js.
# Pensado para ser chamado por SSH (npm run deploy na máquina de desenvolvimento):
#   ssh marcelo@<servidor> "bash ~/deploy_bot.sh"
# Fica fora do repositório no servidor (cópia em ~/deploy_bot.sh) porque o
# git reset abaixo poderia reescrever o script enquanto o bash ainda o lê.
#
# Variáveis opcionais (padrões entre parênteses):
#   BOT_REPO_DIR  (/external/projetos/bot)
#   BOT_BRANCH    (main)
#   BOT_PM2_APP   (bot)
set -euo pipefail

REPO_DIR="${BOT_REPO_DIR:-/external/projetos/bot}"
BRANCH="${BOT_BRANCH:-main}"
PM2_APP="${BOT_PM2_APP:-bot}"

# Sessões SSH não carregam o .bashrc: monta o PATH de nvm, bun, npm global e
# pm2 aqui (o pm2 pode estar instalado pelo bun ou pelo npm).
export PATH="$HOME/.bun/bin:$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
if [ -s "$HOME/.nvm/nvm.sh" ]; then
  # shellcheck disable=SC1091
  . "$HOME/.nvm/nvm.sh" >/dev/null
fi
if command -v npm >/dev/null; then
  PATH="$PATH:$(npm prefix -g 2>/dev/null)/bin"
fi

log() { printf '\n==> %s\n' "$*"; }
die() { printf '\nERRO: %s\n' "$*" >&2; exit 1; }

cd "$REPO_DIR" || die "repositório não encontrado: $REPO_DIR"
for cmd in git node npm pm2; do
  command -v "$cmd" >/dev/null || die "'$cmd' não encontrado no PATH"
done

# Arquivos locais do servidor (.env, src/users.js, *.db, conversas/) são
# ignorados pelo git; alterações em arquivos versionados abortam o deploy.
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  git status --short
  die "há alterações locais não commitadas em $REPO_DIR; deploy abortado"
fi

log "Atualizando o código (origin/$BRANCH)"
git fetch origin "$BRANCH"
git checkout "$BRANCH"
# O servidor só espelha o remoto: reset em vez de pull, para aceitar histórico
# reescrito (amend/rebase + push forçado). O commit anterior fica no log.
echo "Commit anterior: $(git log -1 --oneline)"
git reset --hard "origin/$BRANCH"
echo "Commit atual: $(git log -1 --oneline)"

log "Instalando dependências"
npm ci

log "Reiniciando o pm2 ($PM2_APP)"
if pm2 describe "$PM2_APP" >/dev/null 2>&1; then
  pm2 delete "$PM2_APP"
fi
pm2 start src/index.js --name "$PM2_APP" --cwd "$REPO_DIR" --kill-timeout 10000 --node-args="--env-file-if-exists=.env"
pm2 save >/dev/null 2>&1 || true
pm2 status "$PM2_APP"

log "Deploy concluído"
