import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildModels, modelsToChoices, parseListedIds, readCatalog } from '../src/model-catalog.js';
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
  { id: 'deepseek/deepseek-v4.1-flash', display: { label: 'DeepSeek V4.1 Flash', group: 'Open Source' }, reasoningEfforts: ['off', 'low', 'high', 'max'] },
  { id: 'moonshotai/Kimi-K2.6', display: { label: 'Kimi K2.6', group: 'Open Source' }, reasoningEfforts: [] },
  { id: 'claude-haiku-4-5-20251001', aliases: ['claude-haiku-4-5'], name: 'Claude Haiku 4.5', reasoningEfforts: ['low', 'high'] },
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
    { id: 'deepseek/deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash', group: 'Open Source', efforts: ['off', 'low', 'high', 'max'] },
    { id: 'moonshotai/kimi-k2.6', label: 'Kimi K2.6', group: 'Open Source', efforts: [] },
    { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', group: null, efforts: ['low', 'high'] },
  ]);
  assert.deepEqual(buildModels(['x/y'], null), [{ id: 'x/y', label: 'x/y', group: null, efforts: [] }]);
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
