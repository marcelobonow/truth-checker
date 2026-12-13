import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createUserSettingsStore } from '../src/user-settings.js';

test('user-settings: espera e reações ligadas por padrão e alteráveis por usuário', () => {
  const store = createUserSettingsStore(':memory:');
  assert.deepEqual(store.get('u1'), { waitMessages: true, expressiveReactions: true });
  assert.equal(store.setWaitMessages('u1', false), true);
  assert.deepEqual(store.get('u1'), { waitMessages: false, expressiveReactions: true });
  assert.deepEqual(store.get('u2'), { waitMessages: true, expressiveReactions: true });
  store.setWaitMessages('u1', true);
  assert.deepEqual(store.get('u1'), { waitMessages: true, expressiveReactions: true });
  assert.equal(store.setExpressiveReactions('u1', false), true);
  assert.deepEqual(store.get('u1'), { waitMessages: true, expressiveReactions: false });
  store.setExpressiveReactions('u1', true);
  assert.deepEqual(store.get('u1'), { waitMessages: true, expressiveReactions: true });
  store.close();
});
