import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildModels, callCostRange, filterByOutputCost, formatAvailableModels, modelsToChoices, parseListedIds, quotaPrice, readCatalog } from '../src/model-catalog.js';
import { listModels } from '../src/commandcode.js';

const LIST_OUTPUT = [
  'Available models  ·  3 models',
  '',
  'Open Source',
  '',
  'deepseek/deepseek-v4.1-flash            V4.1 hybrid-attention reasoning with vision (default)',
  'moonshotai/kimi-k2.6                    long-horizon coding with vision',
  '',
  'Anthropic',
  '',
  'claude-haiku-4-5                        prev Haiku, still fast for quick tasks',
  '',
  'Pass the full id, or just the short name after the last "/":',
  'cmdc --model moonshotai/kimi-k2.5',
  '',
  'Decision models (headless only)',
  'typesafe/jev  typed questions in, probabilities out',
].join('\r\n');

const CATALOG = [
  { id: 'deepseek/deepseek-v4.1-flash', display: { label: 'DeepSeek V4.1 Flash', group: 'Open Source' }, reasoningEfforts: ['off', 'low', 'high', 'max'], pricing: { inputCost: 0.15, outputCost: 0.6, cacheReadCost: 0.003 } },
  { id: 'moonshotai/Kimi-K2.6', display: { label: 'Kimi K2.6', group: 'Open Source' }, reasoningEfforts: [] },
  { id: 'claude-haiku-4-5-20251001', aliases: ['claude-haiku-4-5'], name: 'Claude Haiku 4.5', reasoningEfforts: ['low', 'high'], pricing: { inputCost: 5, outputCost: 25 } },
];

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-test-'));
}

test('parseListedIds: só linhas de modelo, sem cabeçalhos, ajuda e decision models', () => {
  assert.deepEqual(parseListedIds(LIST_OUTPUT), ['deepseek/deepseek-v4.1-flash', 'moonshotai/kimi-k2.6', 'claude-haiku-4-5']);
});

test('buildModels: casa id sem diferenciar caixa e por alias; sem catálogo fica sem esforço', () => {
  const ids = parseListedIds(LIST_OUTPUT);
  assert.deepEqual(buildModels(ids, CATALOG), [
    { id: 'deepseek/deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash', group: 'Open Source', efforts: ['off', 'low', 'high', 'max'], inputCost: 0.15, outputCost: 0.6, cacheReadCost: 0.003 },
    { id: 'moonshotai/kimi-k2.6', label: 'Kimi K2.6', group: 'Open Source', efforts: [], inputCost: null, outputCost: null, cacheReadCost: null },
    { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', group: null, efforts: ['low', 'high'], inputCost: 5, outputCost: 25, cacheReadCost: null },
  ]);
  assert.deepEqual(buildModels(['x/y'], null), [{ id: 'x/y', label: 'x/y', group: null, efforts: [], inputCost: null, outputCost: null, cacheReadCost: null }]);
});

test('buildModels: selo do catálogo entra no label (versão free e paga com o mesmo nome)', () => {
  const catalog = [
    { id: 'a/b', display: { label: 'A B', badge: null } },
    { id: 'a/b:free', display: { label: 'A B', badge: 'free' } },
  ];
  assert.deepEqual(buildModels(['a/b', 'a/b:free'], catalog).map((m) => m.label), ['A B', 'A B [free]']);
});

test('modelsToChoices: entrada sem esforço e uma por esforço aceito', () => {
  const choices = modelsToChoices([
    { id: 'a/b', label: 'A B', efforts: ['low', 'high'] },
    { id: 'c/d', label: 'C D', efforts: [] },
  ]);
  assert.deepEqual(choices, [
    { model: 'a/b', effort: null, nome: 'A B (esforço padrão)' },
    { model: 'a/b', effort: 'low', nome: 'A B (low)' },
    { model: 'a/b', effort: 'high', nome: 'A B (high)' },
    { model: 'c/d', effort: null, nome: 'C D' },
  ]);
});

test('readCatalog: lê o arquivo mais recente, com body em string ou objeto; pasta vazia ou inexistente = null', () => {
  const dir = tmpDir();
  assert.equal(readCatalog(dir), null);
  assert.equal(readCatalog(path.join(dir, 'nao-existe')), null);
  const old = path.join(dir, 'catalog-old.json');
  fs.writeFileSync(old, JSON.stringify({ body: { data: [{ id: 'velho' }] } }));
  fs.utimesSync(old, new Date(2000, 0, 1), new Date(2000, 0, 1));
  fs.writeFileSync(path.join(dir, 'catalog-new.json'), JSON.stringify({ body: JSON.stringify({ data: CATALOG }) }));
  assert.equal(readCatalog(dir).length, 3);
});

test('listModels: roda --list-models pelo node quando o bin é .mjs e junta com o catálogo', async () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'catalog-x.json'), JSON.stringify({ body: { data: CATALOG } }));
  const many = LIST_OUTPUT.replace('Anthropic', Array.from({ length: 10 }, (_, i) => `extra/m${i}   desc`).join('\n'));
  let call;
  const exec = (file, args, opts, cb) => {
    call = { file, args };
    cb(null, many);
  };
  const { models, catalogFound } = await listModels({ bin: 'C:/x/index.mjs', catalogDir: dir }, exec);
  assert.equal(call.file, process.execPath);
  assert.deepEqual(call.args, ['C:/x/index.mjs', '--list-models', '--no-auto-update']);
  assert.equal(catalogFound, true);
  assert.equal(models.length, 13);
  assert.deepEqual(models[0].efforts, ['off', 'low', 'high', 'max']);
});

test('listModels: rejeita saída com poucos modelos ou erro do comando', async () => {
  await assert.rejects(listModels({ bin: 'cc', catalogDir: tmpDir() }, (f, a, o, cb) => cb(null, LIST_OUTPUT)), /trouxe 3 modelos/);
  await assert.rejects(listModels({ bin: 'cc', catalogDir: tmpDir() }, (f, a, o, cb) => cb(new Error('boom'))), /boom/);
});

test('filterByOutputCost: tira saída acima do teto, mantém sem preço; null não filtra', () => {
  const models = buildModels(parseListedIds(LIST_OUTPUT), CATALOG);
  assert.deepEqual(filterByOutputCost(models, 10).map((m) => m.id), ['deepseek/deepseek-v4.1-flash', 'moonshotai/kimi-k2.6']);
  assert.equal(filterByOutputCost(models, null).length, 3);
});

test('callCostRange: 5k–10k de entrada e 500–1000 de saída; null sem preço', () => {
  assert.deepEqual(callCostRange({ inputCost: 5, outputCost: 25 }), { min: 0.0375, max: 0.075 });
  assert.equal(callCostRange({ inputCost: 5, outputCost: null }), null);
});

test('formatAvailableModels: agrupa por grupo e mostra esforços, preços e mensagens no saldo', () => {
  const text = formatAvailableModels(buildModels(parseListedIds(LIST_OUTPUT), CATALOG), { budgetUsd: 1.5 });
  assert.match(text, /seu saldo de US\$ 1,50/);
  assert.match(text, /\*\*Open Source\*\*\n`deepseek\/deepseek-v4.1-flash` · off, low, high, max · 0,15 \/ 0,60 · ~714–1\.428 msgs\n`moonshotai\/kimi-k2.6` · \? \/ \? · \? msgs\n/);
  assert.match(text, /\*\*Outros\*\*\n`claude-haiku-4-5` · low, high · 5,00 \/ 25,00 · ~20–40 msgs$/);
  assert.equal(formatAvailableModels([]), 'A lista de modelos ainda não foi carregada.');
});

test('formatAvailableModels: modelo grátis (custo zero) mostra grátis/∞ msgs, sem ∞–∞ nem NaN', () => {
  const free = [{ id: 'x/y:free', label: 'X Y [free]', group: null, efforts: [], inputCost: 0, outputCost: 0, cacheReadCost: null }];
  const withBudget = formatAvailableModels(free, { budgetUsd: 1.5 });
  assert.match(withBudget, /`x\/y:free` · 0,00 \/ 0,00 · grátis \/ ∞ msgs$/);
  assert.doesNotMatch(withBudget, /∞–∞|NaN/);
  const noBudget = formatAvailableModels(free, { budgetUsd: 0 });
  assert.match(noBudget, /grátis \/ ∞ msgs$/);
  assert.doesNotMatch(noBudget, /NaN/);
});

test('formatAvailableModels: modelo pago com saldo zero continua mostrando faixa numérica', () => {
  const paid = [{ id: 'a/b', label: 'A B', group: null, efforts: [], inputCost: 5, outputCost: 25, cacheReadCost: null }];
  const text = formatAvailableModels(paid, { budgetUsd: 0 });
  assert.match(text, /`a\/b` · 5,00 \/ 25,00 · ~0–0 msgs$/);
  assert.doesNotMatch(text, /grátis|NaN|∞/);
});

test('quotaPrice: entrada, saída e cache (sem cache = preço de entrada); sem preço = null', () => {
  assert.deepEqual(quotaPrice({ inputCost: 0.15, outputCost: 0.6, cacheReadCost: 0.003 }), { input: 0.15, output: 0.6, cacheRead: 0.003 });
  assert.deepEqual(quotaPrice({ inputCost: 5, outputCost: 25, cacheReadCost: null }), { input: 5, output: 25, cacheRead: 5 });
  assert.equal(quotaPrice({ inputCost: null, outputCost: 1 }), null);
  assert.equal(quotaPrice({ id: 'lista salva antes dos preços' }), null);
});
