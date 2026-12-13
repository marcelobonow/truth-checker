import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createInflight } from '../src/inflight.js';

test('start registra o lote e devolve um signal não abortado', () => {
  const inflight = createInflight();
  const { signal } = inflight.start('k', [1, 2]);
  assert.equal(signal.aborted, false);
  assert.equal(inflight.has('k'), true);
});

test('cancel aborta o signal, remove a entrada e devolve os itens na ordem', () => {
  const inflight = createInflight();
  const { signal } = inflight.start('k', ['a', 'b']);
  assert.deepEqual(inflight.cancel('k'), ['a', 'b']);
  assert.equal(signal.aborted, true);
  assert.equal(inflight.has('k'), false);
});

test('cancel sem entrada devolve null', () => {
  const inflight = createInflight();
  assert.equal(inflight.cancel('x'), null);
});

test('finish remove a entrada; finish de um lote já cancelado (e substituído) não remove o novo', () => {
  const inflight = createInflight();
  const first = inflight.start('k', [1]);
  inflight.cancel('k');
  const second = inflight.start('k', [1, 2]);
  inflight.finish('k', first);
  assert.equal(inflight.has('k'), true);
  inflight.finish('k', second);
  assert.equal(inflight.has('k'), false);
});

test('lock: lote travado não cancela mais; a chave continua ocupada até finish', () => {
  const inflight = createInflight();
  const run = inflight.start('k', ['a']);
  inflight.lock(run);
  assert.equal(inflight.isLocked('k'), true);
  assert.equal(inflight.cancel('k'), null);
  assert.equal(run.signal.aborted, false);
  assert.equal(inflight.has('k'), true);
  inflight.finish('k', run);
  assert.equal(inflight.has('k'), false);
  assert.equal(inflight.isLocked('k'), false);
});

test('lock: um lote novo na mesma chave não herda a trava do anterior', () => {
  const inflight = createInflight();
  const first = inflight.start('k', ['a']);
  inflight.lock(first);
  const second = inflight.start('k', ['b']);
  assert.equal(inflight.isLocked('k'), false);
  assert.deepEqual(inflight.cancel('k'), ['b']);
  assert.equal(first.signal.aborted, false);
});

test('start(key, items, meta) guarda meta na entrada e devolve a mesma referência', () => {
  const inflight = createInflight();
  const meta = { messageIds: ['m1', 'm2'], authorId: 'u1', enqueuedAt: 123 };
  const { entry } = inflight.start('k', ['a', 'b'], meta);
  assert.equal(entry.meta, meta);
  assert.deepEqual(entry.items, ['a', 'b']);
  assert.equal(inflight.entryFor('k'), entry);
});

test('start sem meta: meta default {} e entryFor de chave vazia devolve null', () => {
  const inflight = createInflight();
  const { entry } = inflight.start('k', ['a']);
  assert.deepEqual(entry.meta, {});
  assert.equal(inflight.entryFor('ausente'), null);
});

test('cancelForUser aborta MESMO travado, remove a entrada e devolve os itens na ordem (cancel comum segue null)', () => {
  const inflight = createInflight();
  const run = inflight.start('k', ['a', 'b', 'c'], { tag: 'x' });
  inflight.lock(run);
  assert.equal(inflight.cancel('k'), null); // caminho comum continua recusando travado
  assert.equal(run.signal.aborted, false);
  assert.equal(inflight.has('k'), true);
  assert.deepEqual(inflight.cancelForUser('k'), ['a', 'b', 'c']);
  assert.equal(run.signal.aborted, true);
  assert.equal(inflight.has('k'), false);
  assert.equal(inflight.entryFor('k'), null);
  assert.equal(inflight.isLocked('k'), false);
});

test('cancelForUser cancela lote não travado e devolve null sem entrada', () => {
  const inflight = createInflight();
  const run = inflight.start('k', ['a']);
  assert.deepEqual(inflight.cancelForUser('k'), ['a']);
  assert.equal(run.signal.aborted, true);
  assert.equal(inflight.cancelForUser('k'), null);
  assert.equal(inflight.cancelForUser('nunca-existiu'), null);
});

test('entryFor devolve a entrada atual da chave (ou null) e acompanha finish/substituição', () => {
  const inflight = createInflight();
  assert.equal(inflight.entryFor('k'), null);
  const first = inflight.start('k', [1]);
  assert.equal(inflight.entryFor('k'), first.entry);
  const second = inflight.start('k', [2]);
  assert.equal(inflight.entryFor('k'), second.entry); // lote novo tomou a chave
  inflight.finish('k', first);
  assert.equal(inflight.entryFor('k'), second.entry);
  inflight.finish('k', second);
  assert.equal(inflight.entryFor('k'), null);
});

test('listActive lista {key, locked, meta} de cada lote, na ordem de inserção', () => {
  const inflight = createInflight();
  assert.deepEqual(inflight.listActive(), []);
  const a = inflight.start('k1', ['a'], { messageIds: ['m1'] });
  const b = inflight.start('k2', ['b']); // sem meta -> {}
  const c = inflight.start('k3', ['c'], { messageIds: ['m3'], waiting: true });
  inflight.lock(c);
  assert.deepEqual(inflight.listActive(), [
    { key: 'k1', locked: false, meta: { messageIds: ['m1'] } },
    { key: 'k2', locked: false, meta: {} },
    { key: 'k3', locked: true, meta: { messageIds: ['m3'], waiting: true } },
  ]);
  inflight.finish('k2', b);
  assert.deepEqual(inflight.listActive().map((x) => x.key), ['k1', 'k3']);
  inflight.finish('k1', a);
  assert.deepEqual(inflight.listActive().map((x) => x.key), ['k3']);
});
