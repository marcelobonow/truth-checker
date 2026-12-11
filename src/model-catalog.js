import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Lista dinâmica de modelos do Command Code. `--list-models` imprime os ids
// visíveis (texto para humanos) e, ao rodar, atualiza o catálogo em cache do
// CLI (~/.commandcode/cache/model-catalog/v1/catalog-<hash>.json), que traz
// nome, grupo e os esforços aceitos (`reasoningEfforts`) de cada modelo. O
// catálogo é um cache interno do CLI: se sumir ou mudar de formato, os modelos
// continuam disponíveis, mas sem esforço ajustável.

export function defaultCatalogDir(home = os.homedir()) {
  return path.join(home, '.commandcode', 'cache', 'model-catalog', 'v1');
}

// Ids de `--list-models`: linhas "id<2+ espaços>descrição". Para no bloco de
// ajuda ("Pass the full id…") e ignora os "Decision models (headless only)".
export function parseListedIds(stdout) {
  const ids = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (/^(Pass the full id|Decision models)/.test(line)) break;
    const match = /^(\S+)[ \t]{2,}\S/.exec(line);
    if (match) ids.push(match[1]);
  }
  return [...new Set(ids)];
}

// Modelos do catálogo mais recente da pasta, ou null se não houver/for ilegível.
export function readCatalog(dir) {
  try {
    const files = fs.readdirSync(dir)
      .filter((name) => /^catalog-.*\.json$/.test(name))
      .map((name) => path.join(dir, name))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    if (files.length === 0) return null;
    const json = JSON.parse(fs.readFileSync(files[0], 'utf8'));
    const body = typeof json.body === 'string' ? JSON.parse(json.body) : json.body;
    return Array.isArray(body?.data) ? body.data : null;
  } catch {
    return null;
  }
}

// [{ id, label, group, efforts }] na ordem do `--list-models`. O catálogo usa
// outra caixa em alguns ids (moonshotai/Kimi-K2.6) e aliases
// (claude-haiku-4-5 → claude-haiku-4-5-20251001).
export function buildModels(listedIds, catalog = null) {
  const byId = new Map();
  for (const model of catalog ?? []) {
    if (!model?.id) continue;
    for (const key of [model.id, ...(model.aliases ?? [])]) byId.set(String(key).toLowerCase(), model);
  }
  return listedIds.map((id) => {
    const model = byId.get(id.toLowerCase());
    const label = model?.display?.label ?? model?.name ?? id;
    // Selo do catálogo ("free"): a mesma label existe na versão paga e na grátis.
    const badge = model?.display?.badge;
    return {
      id,
      label: badge ? `${label} [${badge}]` : label,
      group: model?.display?.group ?? null,
      efforts: Array.isArray(model?.reasoningEfforts) ? model.reasoningEfforts.map(String) : [],
    };
  });
}

// Entradas de escolha `{ model, effort, nome }` de cada modelo: uma sem
// esforço (sem --effort, o CLI usa o padrão do modelo) e uma por esforço aceito.
export function modelsToChoices(models) {
  return models.flatMap(({ id, label, efforts }) => [
    { model: id, effort: null, nome: efforts.length > 0 ? `${label} (esforço padrão)` : label },
    ...efforts.map((effort) => ({ model: id, effort, nome: `${label} (${effort})` })),
  ]);
}
