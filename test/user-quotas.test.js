import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createUserQuotaStore, estimateCostUsd, readQuotaSettings } from '../src/user-quotas.js';

const november = new Date('2026-12-01T02:59:59Z');
const december = new Date('2026-12-01T03:00:00Z');
const { limits, rates } = readQuotaSettings({});

test('cadastra como free e soma o consumo por usuário até atingir a cota', (t) => {
  const store = createUserQuotaStore(':memory:', limits);
  t.after(() => store.close());
  assert.deepEqual(store.get('123', november), { tier: 'free', month: '2026-11', spentUsd: 0, limitUsd: 1 });
  store.addUsage('123', 0.1, november);
  store.addUsage('123', 0.9, november);
  assert.equal(store.get('123', november).spentUsd, 1);
  assert.equal(store.get('456', november).spentUsd, 0);
});

test('virada do mês em São Paulo zera o consumo e preserva a categoria', (t) => {
  const store = createUserQuotaStore(':memory:', limits);
  t.after(() => store.close());
  store.setTier('123', 'vip');
  store.addUsage('123', 4, november);
  store.setTier('123', 'premium');
  assert.deepEqual(store.get('123', november), { tier: 'premium', month: '2026-11', spentUsd: 4, limitUsd: 15 });
  assert.deepEqual(store.get('123', december), { tier: 'premium', month: '2026-12', spentUsd: 0, limitUsd: 15 });
  store.addUsage('123', 0.25, december);
  assert.equal(store.get('123', december).spentUsd, 0.25);
  assert.throws(() => store.setTier('123', 'admin'), /CHECK constraint/);
});

test('addUsage deriva o mês do instante do débito, não do mês capturado antes (BUG-03)', (t) => {
  const store = createUserQuotaStore(':memory:', limits);
  t.after(() => store.close());
  // Assinatura nova: (userId, costUsd, now) — sem parâmetro month.
  assert.equal(store.addUsage.length, 2);
  store.get('123', november);
  store.addUsage('123', 4, november);
  assert.equal(store.get('123', november).spentUsd, 4);
  // Geração iniciada em novembro termina depois da virada: o débito usa `now`
  // de dezembro, então o custo entra no mês novo (não zera o mês novo como o
  // UPDATE com o mês antigo fazia, nem se soma ao gasto de novembro).
  store.addUsage('123', 0.25, december);
  assert.deepEqual(store.get('123', december), { tier: 'free', month: '2026-12', spentUsd: 0.25, limitUsd: 1 });
  // A linha única passa a ser de dezembro: novembro já não mostra gasto.
  assert.equal(store.inspect('123', november).spentUsd, 0);
});

test('prioriza custo do CLI e soma tokens de todas as rodadas na estimativa', () => {
  const tokenUsage = [{ inputTokens: 1000, outputTokens: 100 }, { inputTokens: 4000, outputTokens: 900 }];
  assert.equal(estimateCostUsd({ costUsd: 0.04, tokenUsage }, rates), 0.04);
  assert.equal(estimateCostUsd({ tokenUsage }, rates), 0.03);
  assert.equal(estimateCostUsd({ tokenUsage: [] }, rates), 0.01);
});

test('lista até 20 usuários pelo consumo do mês, sem trazer o gasto do mês anterior', (t) => {
  const store = createUserQuotaStore(':memory:', limits);
  t.after(() => store.close());
  for (let id = 100; id <= 120; id++) {
    store.get(String(id), december);
    store.addUsage(String(id), id / 100, december);
  }
  store.setTier('999', 'premium');
  store.addUsage('999', 10, november);
  const rows = store.list(december);
  assert.equal(rows.length, 20);
  assert.deepEqual(rows.slice(0, 2).map(({ userId, spentUsd }) => [userId, spentUsd]), [['120', 1.2], ['119', 1.19]]);
  assert.equal(rows.at(-1).userId, '101');
});

test('consulta sem cadastro e lista de cota renovam na virada do mês', (t) => {
  const store = createUserQuotaStore(':memory:', limits);
  t.after(() => store.close());
  assert.equal(store.inspect('123', december).tier, 'free');
  assert.deepEqual(store.list(december), []);
  store.setTier('123', 'vip');
  store.addUsage('123', 2, november);
  assert.deepEqual(store.list(december), [{ userId: '123', tier: 'vip', month: '2026-12', spentUsd: 0, limitUsd: 5 }]);
});

test('setUsage define o uso do mês de um usuário (cadastrando se preciso) ou de todos', (t) => {
  const store = createUserQuotaStore(':memory:', limits);
  t.after(() => store.close());
  store.get('1', november);
  store.addUsage('1', 0.3, november);
  store.get('2', december);
  store.addUsage('2', 0.7, december);
  store.setTier('2', 'vip');

  assert.equal(store.setUsage('3', 0.25, december), 1);
  assert.equal(store.inspect('3', december).spentUsd, 0.25);

  assert.equal(store.setUsage(null, 0, december), 3);
  for (const id of ['1', '2', '3']) assert.equal(store.inspect(id, december).spentUsd, 0);
  assert.equal(store.inspect('2', december).tier, 'vip');
});

test('estimateCostUsd com priceOf: preço do modelo, cache mais barato; sem preço cai nas taxas fixas', () => {
  const priceOf = (model) => (model === 'barato' ? { input: 1, output: 2, cacheRead: 0.1 } : null);
  const tokenUsage = [
    { model: 'barato', inputTokens: 10_000, cacheReadInputTokens: 4_000, outputTokens: 1_000 },
    { model: 'desconhecido', inputTokens: 1_000, outputTokens: 1_000 },
  ];
  // barato: 6000×1 + 4000×0,1 + 1000×2 = 8400; desconhecido: 1000×3 + 1000×15 = 18000
  assert.ok(Math.abs(estimateCostUsd({ tokenUsage }, rates, priceOf) - 0.0264) < 1e-12);
});
