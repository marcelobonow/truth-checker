import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createUserSettingsStore } from '../src/user-settings.js';

test('user-settings: espera ligada por padrão e alterável por usuário', () => {
  const store = createUserSettingsStore(':memory:');
  assert.deepEqual(store.get('u1'), { waitMessages: true });
  assert.equal(store.setWaitMessages('u1', false), true);
  assert.deepEqual(store.get('u1'), { waitMessages: false });
  assert.deepEqual(store.get('u2'), { waitMessages: true });
  store.setWaitMessages('u1', true);
  assert.deepEqual(store.get('u1'), { waitMessages: true });
  store.close();
});
