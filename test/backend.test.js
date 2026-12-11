import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectBackend } from '../src/backend.js';
import * as claude from '../src/claude.js';
import * as commandcode from '../src/commandcode.js';
import * as codex from '../src/codex.js';

test('selectBackend devolve o módulo do backend e o settings de modelos correspondente', async () => {
  const c = await selectBackend('claude');
  assert.equal(c.backend, claude);
  assert.ok(c.settings.MODEL_CHOICES.includes('sonnet'));
  const cc = await selectBackend('commandcode');
  assert.equal(cc.backend, commandcode);
  assert.ok(cc.settings.MODEL_CHOICES.some((entry) => /deepseek/.test(entry.model)));
  assert.ok(cc.settings.WEB_MAX_TURNS >= 4);
  const cx = await selectBackend('codex');
  assert.equal(cx.backend, codex);
  assert.equal(cx.settings.MODEL.vision, 'gpt-6-luna');
  assert.deepEqual(cx.settings.MODEL_CHOICES.map((entry) => entry.model), ['gpt-6-luna']);
});

test('selectBackend: nome inválido lista os válidos', async () => {
  await assert.rejects(selectBackend('inexistente'), /claude.*commandcode.*codex/);
});

test('todos os settings de backend exportam a mesma forma', async () => {
  for (const name of ['claude', 'commandcode', 'codex']) {
    const { settings } = await selectBackend(name);
    // MODEL_REFRESH_HOURS e MODEL_MAX_OUTPUT_USD só existem em backends com lista dinâmica (listModels).
    assert.deepEqual(Object.keys(settings).filter((key) => !['MODEL_REFRESH_HOURS', 'MODEL_MAX_OUTPUT_USD'].includes(key)).sort(), ['EFFORT', 'MODEL', 'MODEL_CHOICES', 'WEB_MAX_TURNS']);
    assert.deepEqual(Object.keys(settings.MODEL), ['vision']);
    assert.deepEqual(Object.keys(settings.EFFORT).sort(), ['full', 'vision', 'web']);
    assert.ok(Array.isArray(settings.MODEL_CHOICES) && settings.MODEL_CHOICES.length > 0);
    for (const entry of settings.MODEL_CHOICES) {
      assert.ok(typeof entry === 'string' || (entry && typeof entry.model === 'string'));
    }
  }
});
