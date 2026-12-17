import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createQueue } from '../src/queue.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('executa uma tarefa por vez, na ordem de chegada', async () => {
  const queue = createQueue();
  const log = [];
  const a = queue.add(async () => { log.push('a:start'); await sleep(20); log.push('a:end'); });
  const b = queue.add(async () => { log.push('b:start'); log.push('b:end'); });
  await Promise.all([a, b]);
  assert.deepEqual(log, ['a:start', 'a:end', 'b:start', 'b:end']);
});

test('add devolve o resultado da tarefa', async () => {
  const queue = createQueue();
  assert.equal(await queue.add(async () => 42), 42);
});

test('tarefa que falha rejeita a própria promise sem travar a fila', async () => {
  const queue = createQueue();
  const failing = queue.add(async () => { throw new Error('boom'); });
  const next = queue.add(async () => 'ok');
  await assert.rejects(failing, /boom/);
  assert.equal(await next, 'ok');
});

test('size conta a tarefa em andamento e as que esperam; zera quando tudo termina', async () => {
  const queue = createQueue();
  assert.equal(queue.size(), 0);
  let release;
  const a = queue.add(() => new Promise((r) => (release = r)));
  const b = queue.add(async () => 'b');
  const c = queue.add(async () => { throw new Error('x'); });
  assert.equal(queue.size(), 3);
  await sleep(0); // a primeira tarefa começa num microtask
  release();
  await a;
  await b;
  await c.catch(() => {});
  assert.equal(queue.size(), 0);
});

test('onAhead: avisa quantos estão na frente ao entrar e a cada avanço, nunca depois de começar', async () => {
  const queue = createQueue();
  const seen = { a: [], b: [], c: [] };
  let releaseA;
  let releaseB;
  const a = queue.add(() => new Promise((r) => (releaseA = r)), { onAhead: (n) => seen.a.push(n) });
  const b = queue.add(() => new Promise((r) => (releaseB = r)), { onAhead: (n) => seen.b.push(n) });
  const c = queue.add(async () => 'c', { onAhead: (n) => seen.c.push(n) });
  await sleep(0);
  assert.deepEqual(seen, { a: [0], b: [1], c: [2] });
  releaseA();
  await a;
  await sleep(0);
  assert.deepEqual(seen.b, [1]); // b começou: não recebe mais aviso
  assert.deepEqual(seen.c, [2, 1]);
  releaseB();
  await Promise.all([b, c]);
  assert.deepEqual(seen.c, [2, 1]);
});

test('onAhead que lança não trava a fila', async () => {
  const queue = createQueue();
  const first = queue.add(async () => 1, { onAhead: () => { throw new Error('boom'); } });
  const second = queue.add(async () => 2, { onAhead: () => { throw new Error('boom'); } });
  assert.deepEqual(await Promise.all([first, second]), [1, 2]);
});

test('maxConcurrency > 1 roda tarefas em paralelo e enfileira só além do limite', async () => {
  const queue = createQueue({ maxConcurrency: 2 });
  const seen = { a: [], b: [], c: [] };
  let releaseA;
  let releaseB;
  const started = [];
  const a = queue.add(() => { started.push('a'); return new Promise((r) => (releaseA = r)); }, { onAhead: (n) => seen.a.push(n) });
  const b = queue.add(() => { started.push('b'); return new Promise((r) => (releaseB = r)); }, { onAhead: (n) => seen.b.push(n) });
  const c = queue.add(async () => { started.push('c'); return 'c'; }, { onAhead: (n) => seen.c.push(n) });
  await sleep(0);
  assert.deepEqual(started, ['a', 'b']);
  assert.equal(queue.running(), 2);
  assert.equal(queue.size(), 3);
  assert.deepEqual(seen, { a: [0], b: [0], c: [1] });
  releaseA('a');
  await a;
  await sleep(0);
  assert.deepEqual(started, ['a', 'b', 'c']);
  releaseB('b');
  await Promise.all([b, c]);
  assert.equal(queue.running(), 0);
  assert.equal(queue.size(), 0);
});
