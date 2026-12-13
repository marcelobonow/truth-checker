import fs from 'node:fs';

// Guarda, por chave (servidor), a sessão do Claude num JSON em disco, para o
// contexto sobreviver a reinícios do bot:
//   { "<chave>": { id, messages, lastUsed, contextTokens } }
// `messages` = total de mensagens já enviadas ao Claude nessa sessão (lote +
// contexto); `lastUsed` = timestamp do último uso; `contextTokens` = tamanho
// do contexto na última rodada. Usados no reinício automático.
export function createSessionStore(filePath, { onError = console.error } = {}) {
  const sessions = load(filePath, onError);
  const tmpPath = `${filePath}.tmp`;

  // Falha de gravação (arquivo travado, sem permissão) não pode derrubar a
  // resposta já pronta: o valor fica em memória e a falha só é registrada.
  // Escrita atômica: grava no .tmp (mesmo diretório) e renomeia por cima do
  // destino, para um crash no meio nunca deixar um sessions.json truncado.
  const save = () => {
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(sessions, null, 2));
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      try { fs.rmSync(tmpPath, { force: true }); } catch { /* best-effort */ }
      onError(`não consegui gravar ${filePath}: ${err.message}`);
    }
  };

  return {
    get: (key) => sessions[key]?.id,
    info: (key) => {
      const entry = sessions[key];
      if (!entry) return undefined;
      const { startedAt, ...info } = entry;
      return info;
    },
    startedAt: (key) => sessions[key]?.startedAt ?? 0,
    set(key, id) {
      if (sessions[key]?.id === id) return;
      sessions[key] = { id, messages: 0, lastUsed: Date.now(), contextTokens: 0, startedAt: Date.now() };
      save();
    },
    touch(key, addedMessages, now = Date.now(), contextTokens) {
      const entry = sessions[key];
      if (!entry) return;
      entry.messages += addedMessages;
      entry.lastUsed = now;
      if (contextTokens != null) entry.contextTokens = contextTokens;
      save();
    },
    clear(key) {
      delete sessions[key];
      save();
    },
    // Devolve quantas sessões foram apagadas.
    clearAll() {
      const count = Object.keys(sessions).length;
      for (const key of Object.keys(sessions)) delete sessions[key];
      save();
      return count;
    },
  };
}

function load(filePath, onError) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return {};
    // formato antigo: valor era só o id
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string') parsed[key] = { id: value, messages: 0, lastUsed: Date.now() };
    }
    return parsed;
  } catch (err) {
    // Arquivo ainda não existe (primeiro boot): silêncio normal.
    if (err.code === 'ENOENT') return {};
    // Arquivo corrompido/ilegível: preserva os restos ao lado para
    // investigação/recuperação manual, em vez de deixá-los ser
    // sobrescritos em silêncio na próxima gravação.
    const corruptPath = `${filePath}.corrupt-${Date.now()}`;
    let preserved = false;
    try {
      fs.renameSync(filePath, corruptPath);
      preserved = true;
    } catch { /* best-effort: o arquivo pode ter sumido entre a leitura e o rename */ }
    onError(
      `não consegui ler ${filePath} (${err.message}); começando com sessões vazias` +
      (preserved ? `; arquivo corrompido preservado em ${corruptPath}` : ''),
    );
    return {};
  }
}
