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

// [{ id, label, group, efforts, inputCost, outputCost, cacheReadCost }] na ordem do `--list-models`. O catálogo usa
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
      // US$ por milhão de tokens (entrada, saída, leitura de cache); null = sem
      // preço no catálogo. Vão junto da lista salva no models.db e definem o
      // desconto da cota (quotaPrice).
      inputCost: Number.isFinite(model?.pricing?.inputCost) ? model.pricing.inputCost : null,
      outputCost: Number.isFinite(model?.pricing?.outputCost) ? model.pricing.outputCost : null,
      cacheReadCost: Number.isFinite(model?.pricing?.cacheReadCost) ? model.pricing.cacheReadCost : null,
    };
  });
}

// Preço para a cota ({ input, output, cacheRead }) ou null se faltar entrada
// ou saída (a cota cai nas taxas fixas QUOTA_*_USD_PER_MILLION).
export function quotaPrice(model) {
  if (model?.inputCost == null || model?.outputCost == null) return null;
  return { input: model.inputCost, output: model.outputCost, cacheRead: model.cacheReadCost ?? model.inputCost };
}

// Tira os modelos com saída acima de maxOutputCost (US$/milhão). Modelos sem
// preço no catálogo (em geral gratuitos) ficam. null = sem filtro.
export function filterByOutputCost(models, maxOutputCost) {
  if (maxOutputCost == null) return models;
  return models.filter((model) => model.outputCost == null || model.outputCost <= maxOutputCost);
}

// Entradas de escolha `{ model, effort, nome }` de cada modelo: uma sem
// esforço (sem --effort, o CLI usa o padrão do modelo) e uma por esforço aceito.
export function modelsToChoices(models) {
  return models.flatMap(({ id, label, efforts }) => [
    { model: id, effort: null, nome: efforts.length > 0 ? `${label} (esforço padrão)` : label },
    ...efforts.map((effort) => ({ model: id, effort, nome: `${label} (${effort})` })),
  ]);
}

const usd = (value, digits = 2) => (value == null ? '?' : value.toFixed(digits).replace('.', ','));

// Faixa de tokens de uma chamada típica do bot: contexto de mensagens na
// entrada e uma resposta curta na saída.
export const CALL_ESTIMATE = {
  min: { input: 5_000, output: 500 },
  max: { input: 10_000, output: 1_000 },
};

// Custo estimado de uma chamada em US$ ({ min, max }), ou null sem preço.
export function callCostRange(model) {
  if (model.inputCost == null || model.outputCost == null) return null;
  const cost = ({ input, output }) => (input * model.inputCost + output * model.outputCost) / 1_000_000;
  return { min: cost(CALL_ESTIMATE.min), max: cost(CALL_ESTIMATE.max) };
}

const count = (value) => Math.floor(value).toLocaleString('pt-BR');

// Texto do /model-list: modelos por grupo, com os esforços aceitos, o preço
// (US$ por milhão de tokens, entrada / saída) e quantas mensagens cabem em
// budgetUsd (saldo de quem pediu) na faixa de CALL_ESTIMATE.
export function formatAvailableModels(models, { budgetUsd = 0 } = {}) {
  if (models.length === 0) return 'A lista de modelos ainda não foi carregada.';
  const { min, max } = CALL_ESTIMATE;
  const lines = [
    `Modelos disponíveis (${models.length}). Depois do id: esforços aceitos (sem esforço = não ajustável), `
    + `preço em US$ por milhão de tokens (entrada / saída) e quantas mensagens cabem no seu saldo de US$ ${usd(budgetUsd)} `
    + `(${min.input}–${max.input} tokens de entrada e ${min.output}–${max.output} de saída por mensagem). ? = sem preço.`,
  ];
  let group;
  for (const model of models) {
    const current = model.group ?? 'Outros';
    if (current !== group) {
      group = current;
      lines.push('', `**${group}**`);
    }
    const efforts = model.efforts.length > 0 ? ` · ${model.efforts.join(', ')}` : '';
    const range = callCostRange(model);
    const messages = !range
      ? '? msgs'
      : range.max === 0
        ? 'grátis / ∞ msgs'
        : `~${count(budgetUsd / range.max)}–${count(budgetUsd / range.min)} msgs`;
    lines.push(`\`${model.id}\`${efforts} · ${usd(model.inputCost)} / ${usd(model.outputCost)} · ${messages}`);
  }
  return lines.join('\n');
}
