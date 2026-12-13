import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MapLogs, readDelta } from '../server/map_logs.js';

const tempDir = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'map-logs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('readDelta: leitura curta no meio não zero-preenche nem pula bytes', () => {
  const buffer = Buffer.alloc(10);
  const fakeRead = (fd, buf, offset, length, position) => {
    if (position >= 10) return 0;
    const n = Math.min(length, 3, 10 - position); // entrega só 3 bytes por vez
    Buffer.from('0123456789').copy(buf, offset, position, position + n);
    return n;
  };
  const result = readDelta(1, 0, 10, fakeRead);
  assert.equal(result.toString(), '0123456789');
  assert.equal(result.length, 10);
});

test('readDelta: truncamento entre stat e read devolve só o que existe (bytesRead === 0 para)', () => {
  const calls = [];
  const fakeRead = (fd, buf, offset, length, position) => {
    calls.push(position);
    if (position >= 4) return 0; // arquivo truncado em 4 bytes
    const n = Math.min(length, 4 - position);
    Buffer.from('abcd').copy(buf, offset, position, position + n);
    return n;
  };

  // length vem de um stat anterior (10); só 4 bytes sobrevivem ao truncamento.
  const result = readDelta(1, 0, 10, fakeRead);
  assert.equal(result.toString(), 'abcd');
  assert.equal(result.length, 4);
  assert.deepEqual(calls, [0, 4]); // parou em bytesRead === 0, sem avançar além
});

test('map_logs: polls repetidos sem append não duplicam nem zero-preenchem a saída', (t) => {
  const dir = tempDir(t);
  const lines = (from, to) =>
    Array.from({ length: to - from }, (_v, i) => {
      const n = from + i + 1;
      return JSON.stringify({ level: 30, time: '2026-01-01T00:00:00.000Z', msg: `linha-${n}` });
    }).join('\n') + '\n';
  writeFileSync(join(dir, 'bot.1.log'), lines(0, 3));

  MapLogs(dir);
  MapLogs(dir); // nenhum append entre os polls: nada novo para emitir
  MapLogs(dir);
  const mapped = join(dir, 'mapped', 'bot.log');
  const first = readFileSync(mapped, 'utf8');
  assert.equal(first.trim().split('\n').length, 3);
  assert.ok(!first.includes('\0'), 'saída não pode conter zeros de leitura curta');

  appendFileSync(join(dir, 'bot.1.log'), lines(3, 5));
  MapLogs(dir);
  const second = readFileSync(mapped, 'utf8');
  const out = second.trim().split('\n');
  // Sem duplicatas: as 5 linhas aparecem uma única vez, em ordem.
  assert.equal(out.length, 5);
  assert.equal(new Set(out).size, 5);
  out.forEach((line, i) => assert.ok(line.includes(`linha-${i + 1}`), line));
});

test('map_logs: linha parcial entre polls vai para o carry e completa sem duplicar', (t) => {
  const dir = tempDir(t);
  const source = join(dir, 'bot.1.log');
  const first = JSON.stringify({ level: 30, time: '2026-01-01T00:00:00.000Z', msg: 'incompleta' });
  writeFileSync(source, `${first}\nparcial-sem-quebra`);

  MapLogs(dir);
  const mapped = join(dir, 'mapped', 'bot.log');
  assert.equal(readFileSync(mapped, 'utf8').trim().split('\n').length, 1);

  // O resto da linha chega no poll seguinte: sai uma vez, inteira.
  appendFileSync(source, '-continua\n');
  MapLogs(dir);
  const out = readFileSync(mapped, 'utf8').trim().split('\n');
  assert.equal(out.length, 2);
  assert.ok(out[1].includes('parcial-sem-quebra-continua'), out[1]);
});

test('map_logs: truncamento real entre polls reseta e reemite o arquivo novo inteiro', (t) => {
  const dir = tempDir(t);
  const source = join(dir, 'bot.1.log');
  const line = (n) => JSON.stringify({ level: 30, time: '2026-01-01T00:00:00.000Z', msg: `linha-${n}` }) + '\n';
  writeFileSync(source, line(1) + line(2));
  MapLogs(dir);

  // Log rotado/truncado: arquivo novo, menor que o offset anterior.
  truncateSync(source, 0);
  appendFileSync(source, line(9));
  assert.ok(statSync(source).size < new TextEncoder().encode(line(1) + line(2)).length);
  MapLogs(dir);

  const out = readFileSync(join(dir, 'mapped', 'bot.log'), 'utf8').trim().split('\n');
  assert.equal(out.length, 3); // 2 antigas + a nova reemitida do início
  assert.ok(out[2].includes('linha-9'), out[2]);
  assert.ok(!out.some((l) => l.includes('\0')));
});
