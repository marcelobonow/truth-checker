import { DatabaseSync } from 'node:sqlite';

// Escolha de modelo por usuário (/model e /user-model-list; design em
// docs/model-selector.md). Quem tem linha em user_models saiu do modelo padrão
// global salvo em default_models; sem linha = usa o padrão. Guardado
// em SQLite local (models.db), que NÃO entra no RESET_ON_START: escolha de
// modelo é preferência, não contexto de conversa.

// Valor do /model que apaga a escolha e volta ao modelo padrão global.
export const DEFAULT_MODEL_CHOICE = 'padrão';

// Entradas de MODEL_CHOICES (settings.<backend>.js): `{ model, effort?, nome? }`
// (uma string vira `{ model }`). `effort` fixa o --effort daquela escolha
// (esforços válidos dependem do modelo), `nome` é o rótulo no dropdown, no
// /user-model-list e no log. Duas entradas podem ter o mesmo modelo com esforços
// diferentes (ex.: gpt-6-luna "low" e "sem thinking").
export function normalizeChoices(list = []) {
  return list
    .map((entry) => (typeof entry === 'string' ? { model: entry } : entry))
    .filter((entry) => entry && entry.model && entry.model !== DEFAULT_MODEL_CHOICE);
}

// Valor único por entrada: o que o Discord devolve e o banco guarda
// ("model" ou "model:effort"). Sufixos do ID (ex.: :free) sem esforço
// ficam intactos.
export function choiceValue({ model, effort }) {
  return effort ? `${model}:${effort}` : model;
}

export function choiceName({ model, effort, nome }) {
  return nome ?? (effort ? `${model} (${effort})` : model);
}

export function createModelStore(filePath, { onError = console.error } = {}) {
  // Abertura que falha (sem permissão, caminho inválido) propaga o erro: o bot
  // encerra na inicialização com a mensagem (index.js).
  const db = new DatabaseSync(filePath);
  db.exec(`CREATE TABLE IF NOT EXISTS user_models (
    user_id TEXT PRIMARY KEY,
    model TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS available_models (
    backend TEXT PRIMARY KEY,
    models TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS default_models (
    backend TEXT PRIMARY KEY,
    model TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
  // Estado carregado uma vez; só muda na memória após a gravação ter sucesso.
  const defaults = new Map(db.prepare('SELECT backend, model FROM default_models').all().map((row) => [row.backend, row.model]));
  const upsertDefault = db.prepare(
    'INSERT INTO default_models (backend, model, updated_at) VALUES (?, ?, ?) ON CONFLICT(backend) DO UPDATE SET model = excluded.model, updated_at = excluded.updated_at',
  );
  const upsert = db.prepare(
    'INSERT INTO user_models (user_id, model, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET model = excluded.model, updated_at = excluded.updated_at',
  );
  const upsertAvailable = db.prepare(
    'INSERT INTO available_models (backend, models, updated_at) VALUES (?, ?, ?) ON CONFLICT(backend) DO UPDATE SET models = excluded.models, updated_at = excluded.updated_at',
  );
  const selectAvailable = db.prepare('SELECT models FROM available_models WHERE backend = ?');
  const remove = db.prepare('DELETE FROM user_models WHERE user_id = ?');
  const selectOne = db.prepare('SELECT model FROM user_models WHERE user_id = ?');
  const selectAll = db.prepare('SELECT user_id, model, updated_at FROM user_models ORDER BY updated_at DESC');

  // Falha de banco não derruba a resposta pronta: vira log (onError) e o valor
  // seguro do fallback (set devolve false para o comando avisar quem chamou).
  const guard = (fn, fallback) => {
    try {
      return fn();
    } catch (err) {
      onError(`falha no models.db: ${err.message}`);
      return fallback;
    }
  };

  return {
    getDefault: (backend) => defaults.get(backend),
    setDefault: (backend, model, now = Date.now()) => guard(() => {
      upsertDefault.run(backend, model, now);
      defaults.set(backend, model);
      return true;
    }, false),
    // Última lista de modelos obtida do CLI (backends com lista dinâmica).
    getAvailable: (backend) => guard(() => {
      const row = selectAvailable.get(backend);
      return row ? JSON.parse(row.models) : undefined;
    }, undefined),
    setAvailable: (backend, models, now = Date.now()) => guard(() => {
      upsertAvailable.run(backend, JSON.stringify(models), now);
      return true;
    }, false),
    get: (userId) => guard(() => selectOne.get(userId)?.model, undefined),
    set: (userId, model, now = Date.now()) => guard(() => {
      upsert.run(userId, model, now);
      return true;
    }, false),
    clear: (userId) => guard(() => {
      remove.run(userId);
      return true;
    }, false),
    // [{ userId, model, updatedAt }] de quem mudou do padrão, mais recente primeiro.
    list: () => guard(() => selectAll.all().map((row) => ({ userId: row.user_id, model: row.model, updatedAt: row.updated_at })), []),
  };
}

// Sugestões do autocomplete do /model e /model-default: entradas cujo nome ou
// valor contém todos os termos digitados. Campo vazio mostra primeiro os
// destaques (valores de MODEL_CHOICES), depois o resto na ordem da lista.
export function searchChoices(entries, query, { featured = [], limit = 25 } = {}) {
  const terms = query.trim().toLocaleLowerCase('pt-BR').split(/\s+/).filter(Boolean);
  if (terms.length === 0) {
    const byValue = new Map(entries.map((e) => [choiceValue(e), e]));
    const first = featured.map((value) => byValue.get(value)).filter(Boolean);
    const rest = entries.filter((e) => !first.includes(e));
    return [...new Set(first), ...rest].slice(0, limit);
  }
  return entries
    .filter((entry) => {
      const text = `${choiceName(entry)} ${choiceValue(entry)}`.toLocaleLowerCase('pt-BR');
      return terms.every((term) => text.includes(term));
    })
    .slice(0, limit);
}

// Texto do /user-model-list: só quem escolheu modelo aparece (docs/model-selector.md).
export function formatModelList(rows) {
  if (rows.length === 0) return 'Ninguém escolheu um modelo: todos usam o padrão.';
  return ['Quem saiu do modelo padrão:', ...rows.map((r) => `- <@${r.userId}> → ${r.model}`)].join('\n');
}
