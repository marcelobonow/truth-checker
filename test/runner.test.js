import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { runCli } from '../src/runner.js';

// Runner genérico: spawn + stdin + stream de linhas; quem chama diz como
// interpretar a saída. Aqui o "CLI" é um spawn falso que devolve stdout fixo.
function fakeProcess({ stdout = '', stderr = '', code = 0 } = {}) {
  const child = new EventEmitter();
  child.pid = 4242;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.kill = () => {};
  setImmediate(() => {
    child.stdout.end(stdout);
    child.stderr.end(stderr);
    setImmediate(() => child.emit('close', code));
  });
  return child;
}

const parseResult = (stdout) => {
  const line = stdout.trim().split('\n').findLast((l) => l.startsWith('{'));
  if (!line) throw new Error('sem resultado');
  const r = JSON.parse(line);
  return { text: r.text, isError: Boolean(r.err) };
};
const parseLine = (line) => (line.trim().startsWith('{') ? JSON.parse(line) : null);

test('runCli: bin .mjs roda pelo node com o arquivo na frente dos args', async () => {
  let spawned;
  const spawnImpl = (bin, args, opts) => {
    spawned = { bin, args, opts };
    return fakeProcess({ stdout: '{"text":"ok"}\n' });
  };
  const res = await runCli({ bin: 'C:/x/dist/index.mjs', args: ['-p'], prompt: 'oi', cwd: 'C:/w', timeoutMs: 1000, parseResult, parseLine, label: 'cc' }, spawnImpl);
  assert.equal(spawned.bin, process.execPath);
  assert.deepEqual(spawned.args, ['C:/x/dist/index.mjs', '-p']);
  assert.equal(spawned.opts.cwd, 'C:/w');
  assert.equal(res.text, 'ok');
});

test('runCli: bin comum roda direto', async () => {
  let spawned;
  const spawnImpl = (bin, args) => {
    spawned = { bin, args };
    return fakeProcess({ stdout: '{"text":"ok"}\n' });
  };
  await runCli({ bin: 'claude', args: ['-p'], prompt: 'oi', cwd: 'C:/w', timeoutMs: 1000, parseResult, parseLine, label: 'claude' }, spawnImpl);
  assert.equal(spawned.bin, 'claude');
  assert.deepEqual(spawned.args, ['-p']);
});

test('runCli: label entra na mensagem de erro de saída', async () => {
  const spawnImpl = () => fakeProcess({ stderr: 'quebrou', code: 3 });
  await assert.rejects(
    runCli({ bin: 'x', args: [], prompt: '', cwd: '.', timeoutMs: 1000, parseResult, parseLine, label: 'command-code' }, spawnImpl),
    /^Error: command-code saiu com código 3: quebrou$/,
  );
});

test('runCli: com resultOnFailure, saída com código ≠ 0 mas com resultado resolve com ele', async () => {
  const spawnImpl = () => fakeProcess({ stdout: '{"text":"parcial","err":true}\n', stderr: 'aviso', code: 8 });
  const res = await runCli({ bin: 'x', args: [], prompt: '', cwd: '.', timeoutMs: 1000, parseResult, parseLine, label: 'cc', resultOnFailure: true }, spawnImpl);
  assert.equal(res.text, 'parcial');
  assert.equal(res.isError, true);
});

test('runCli: com resultOnFailure, saída com código ≠ 0 e sem resultado rejeita', async () => {
  const spawnImpl = () => fakeProcess({ stdout: 'lixo\n', stderr: 'falhou', code: 1 });
  await assert.rejects(
    runCli({ bin: 'x', args: [], prompt: '', cwd: '.', timeoutMs: 1000, parseResult, parseLine, label: 'cc', resultOnFailure: true }, spawnImpl),
    /cc saiu com código 1: falhou/,
  );
});

test('runCli: entrega cada linha parseada a onEvent conforme chega', async () => {
  const spawnImpl = () => fakeProcess({ stdout: '{"a":1}\nnão json\n{"text":"fim"}\n' });
  const events = [];
  await runCli({ bin: 'x', args: [], prompt: '', cwd: '.', timeoutMs: 1000, parseResult, parseLine, label: 'cc', onEvent: (e) => events.push(e) }, spawnImpl);
  assert.deepEqual(events, [{ a: 1 }, { text: 'fim' }]);
});

test('runCli: exceção em onEvent não derruba a execução e eventos seguintes ainda chegam', async () => {
  const spawnImpl = () => fakeProcess({ stdout: '{"a":1}\n{"b":2}\n{"text":"fim"}\n' });
  const events = [];
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  let res;
  try {
    res = await runCli({
      bin: 'x', args: [], prompt: '', cwd: '.', timeoutMs: 1000, parseResult, parseLine, label: 'cc',
      onEvent: (e) => {
        if (e.a === 1) throw new Error('falha do consumidor');
        events.push(e);
      },
    }, spawnImpl);
  } finally {
    console.error = originalError;
  }
  assert.equal(res.text, 'fim');
  assert.deepEqual(events, [{ b: 2 }, { text: 'fim' }]);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /falha do consumidor/);
});

test('runCli: sem newline final, a última linha pendente ainda é entregue a onEvent', async () => {
  const spawnImpl = () => fakeProcess({ stdout: '{"a":1}\n{"text":"fim"}' });
  const events = [];
  const res = await runCli({ bin: 'x', args: [], prompt: '', cwd: '.', timeoutMs: 1000, parseResult, parseLine, label: 'cc', onEvent: (e) => events.push(e) }, spawnImpl);
  assert.deepEqual(events, [{ a: 1 }, { text: 'fim' }]);
  assert.equal(res.text, 'fim');
});

test('runCli: exceção em onEvent na linha final sem newline também é contida', async () => {
  const spawnImpl = () => fakeProcess({ stdout: '{"text":"fim"}' });
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  let res;
  try {
    res = await runCli({
      bin: 'x', args: [], prompt: '', cwd: '.', timeoutMs: 1000, parseResult, parseLine, label: 'cc',
      onEvent: () => { throw new Error('falha do consumidor'); },
    }, spawnImpl);
  } finally {
    console.error = originalError;
  }
  assert.equal(res.text, 'fim');
  assert.equal(errors.length, 1);
  assert.match(errors[0], /falha do consumidor/);
});

// Processo falso que escreve linhas em instantes dados (ms) e só fecha se
// `closeAt` for informado; kill() registra a morte.
function scriptedProcess({ writes = [], closeAt = null, code = 0 }) {
  const child = new EventEmitter();
  child.pid = 4243;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.killed = false;
  const timers = [];
  child.kill = () => { child.killed = true; timers.forEach(clearTimeout); };
  for (const [at, text] of writes) timers.push(setTimeout(() => child.stdout.write(text), at));
  if (closeAt != null) timers.push(setTimeout(() => { child.stdout.end(); child.stderr.end(); setImmediate(() => child.emit('close', code)); }, closeAt));
  return child;
}

test('runCli: idleTimeoutMs corta quem ficou parado, com code IDLE_TIMEOUT e sem palavra de retry', async () => {
  let child;
  const spawnImpl = () => (child = scriptedProcess({ writes: [[5, '{"e":1}\n']] }));
  const started = Date.now();
  const err = await runCli({ bin: 'x', args: [], prompt: '', cwd: '.', timeoutMs: 5_000, idleTimeoutMs: 60, parseResult, parseLine, label: 'command-code' }, spawnImpl).catch((e) => e);
  assert.equal(err.code, 'IDLE_TIMEOUT');
  assert.match(err.message, /^command-code ficou 0 s sem nenhuma atividade e foi interrompido$/);
  assert.doesNotMatch(err.message, /time\s?out|tempo limite|excedeu o tempo/i);
  assert.ok(Date.now() - started < 1_000, 'não esperou o teto absoluto');
  assert.equal(child.killed, true);
});

test('runCli: atividade contínua zera a contagem; execução mais longa que o idle termina normal', async () => {
  const writes = [];
  for (let at = 20; at <= 200; at += 20) writes.push([at, '{"e":1}\n']);
  writes.push([210, '{"text":"ok"}\n']);
  const spawnImpl = () => scriptedProcess({ writes, closeAt: 220 });
  const events = [];
  const res = await runCli({ bin: 'x', args: [], prompt: '', cwd: '.', timeoutMs: 5_000, idleTimeoutMs: 80, onEvent: (e) => events.push(e), parseResult, parseLine, label: 'cc' }, spawnImpl);
  assert.equal(res.text, 'ok');
  assert.equal(events.length, 11);
});

test('runCli: idleTimeoutMs 0 (padrão) não corta; o teto absoluto continua valendo', async () => {
  const spawnImpl = () => scriptedProcess({ writes: [] });
  await assert.rejects(
    runCli({ bin: 'x', args: [], prompt: '', cwd: '.', timeoutMs: 80, parseResult, parseLine, label: 'cc' }, spawnImpl),
    (err) => err.code === undefined && /excedeu o tempo limite de 80 ms/.test(err.message),
  );
});
