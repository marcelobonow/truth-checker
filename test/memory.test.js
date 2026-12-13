import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  LINK_TTL_MS,
  createMemoryStore,
  selectCaptureWindow,
  captureMessages,
  getProfile,
  setProfile,
  listProfiles,
  deleteProfile,
  addLink,
  listLinks,
  linksByTopic,
  buildDailyPrompt,
  parseProfileResult,
  formatProfileForPrompt,
  analyzeDay,
  dayKeyOf,
} from '../src/memory.js';
import { createMemoryScope, MEMORY_TOOLS } from '../src/memory-scope.js';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'truth-memory-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function tempStore(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'truth-memory-'));
  const errors = [];
  const store = createMemoryStore(path.join(dir, 'memory.db'), {
    onError: (msg) => errors.push(msg),
    ...options,
  });
  // No Windows o rmSync do diretório falha com EPERM enquanto o DatabaseSync
  // estiver aberto, e hooks de t.after rodam na ordem de registro: o close
  // precisa ser agendado ANTES do rmSync. Um único hook faz os dois em ordem.
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { store, errors, dir };
}

test('LINK_TTL_MS é 30 dias e dayKeyOf usa America/Sao_Paulo', () => {
  assert.equal(LINK_TTL_MS, 30 * 24 * 60 * 60 * 1000);
  // 2026-07-01T02:30Z ainda é 2026-06-30 em Brasília (UTC-3).
  assert.equal(dayKeyOf(Date.UTC(2026, 6, 1, 2, 30)), '2026-06-30');
  assert.equal(dayKeyOf(Date.UTC(2026, 6, 1, 12, 0)), '2026-07-01');
  assert.equal(dayKeyOf(new Date(Date.UTC(2026, 6, 1, 12, 0))), '2026-07-01');
  assert.equal(dayKeyOf('não é data'), null);
});

test('tempStore: teardown fecha o banco antes de apagar o diretório (sem EPERM no Windows)', (t) => {
  const { store, dir } = tempStore(t);
  assert.equal(fs.existsSync(path.join(dir, 'memory.db')), true);
  assert.deepEqual(listProfiles(store), []);
  // Hooks rodam na ordem de registro: este roda DEPOIS do hook do tempStore,
  // então o diretório já deveria ter sido removido (banco fechado antes).
  t.after(() => assert.equal(fs.existsSync(dir), false, 'diretório temporário deveria ter sido removido no teardown'));
});

test('selectCaptureWindow: alvo + vizinha anterior e posterior, dedup por id, kind por autor', () => {
  const messages = [
    { id: '1', authorId: 'bot', authorName: 'Bot', content: 'oi!', timestamp: 1000 },
    { id: '2', authorId: 'alvo', authorName: 'Ana', content: 'pregunta um', timestamp: 2000 },
    { id: '3', authorId: 'bot', authorName: 'Bot', content: 'resposta um', timestamp: 3000 },
    { id: '4', authorId: 'outra', authorName: 'Bia', content: 'comentário', timestamp: 4000 },
    { id: '5', authorId: 'alvo', authorName: 'Ana', content: 'pergunta dois', timestamp: 5000 },
    { id: '6', authorId: 'outra', authorName: 'Bia', content: 'fim', timestamp: 6000 },
  ];
  const picked = selectCaptureWindow(messages, { targetUserId: 'alvo', botId: 'bot' });
  assert.deepEqual(picked.map((m) => m.id), ['1', '2', '3', '4', '5', '6']);
  assert.deepEqual(picked.map((m) => m.kind), ['bot', 'user', 'bot', 'neighbor', 'user', 'neighbor']);
  // a mensagem 3 é vizinha posterior da 2 e anterior da 5 não: entra uma vez só
  assert.equal(picked.filter((m) => m.id === '3').length, 1);

  // alvo na ponta: sem vizinha anterior/posterior inventada
  const head = selectCaptureWindow(messages.slice(1), { targetUserId: 'alvo', botId: 'bot' });
  assert.equal(head[0].id, '2');
  assert.equal(head[0].kind, 'user');

  // sem botId: a resposta perde o kind 'bot' e vira vizinha
  const noBot = selectCaptureWindow(messages, { targetUserId: 'alvo' });
  assert.equal(noBot.find((m) => m.id === '3').kind, 'neighbor');

  assert.deepEqual(selectCaptureWindow([], { targetUserId: 'alvo' }), []);
  assert.deepEqual(selectCaptureWindow(messages, {}), []);
});

test('captureMessages: INSERT OR IGNORE (dedup), trunca 500 chars e guarda kind/autor', (t) => {
  const { store } = tempStore(t);
  const rows = selectCaptureWindow([
    { id: '10', authorId: 'u1', authorName: 'Ana', content: 'oi', timestamp: 1000 },
    { id: '11', authorId: 'bot', authorName: 'Bot', content: 'x'.repeat(600), timestamp: 2000 },
  ], { targetUserId: 'u1', botId: 'bot' });

  assert.equal(captureMessages(store, rows, { guildId: 'g1', channelId: 'c1' }), 2);
  // repetir não duplica
  assert.equal(captureMessages(store, rows, { guildId: 'g1', channelId: 'c1' }), 0);

  const day = dayKeyOf(1000);
  const captured = store.capturesForDay(day);
  assert.equal(captured.length, 2);
  assert.equal(captured[0].kind, 'user');
  assert.equal(captured[0].guildId, 'g1');
  assert.equal(captured[0].channelId, 'c1');
  assert.equal(captured[1].kind, 'bot');
  assert.equal(captured[1].content.length, 500);
});

test('perfil CRUD: set/get/list e deleteProfile apaga perfil, capturas e links da pessoa', (t) => {
  const { store } = tempStore(t);
  setProfile(store, 'u1', 'g1', 'Gosta de Node e de gatos.');
  setProfile(store, 'u2', 'g1', 'Fala pouco, curte futebol.');

  assert.equal(getProfile(store, 'u1').summary, 'Gosta de Node e de gatos.');
  assert.equal(getProfile(store, 'u1').guildId, 'g1');
  assert.deepEqual(listProfiles(store, 'g1').map((p) => p.userId).sort(), ['u1', 'u2']);
  assert.deepEqual(listProfiles(store, 'g2'), []);
  assert.equal(getProfile(store, 'ninguem'), null);

  captureMessages(store, [{ id: '20', authorId: 'u1', authorName: 'Ana', content: 'oi', kind: 'user', timestamp: 1000 }], { guildId: 'g1', channelId: 'c1' });
  addLink(store, { guildId: 'g1', topic: 'node', summary: 'Node 24 LTS', url: 'https://nodejs.org', messageId: '20', channelId: 'c1', authorId: 'u1' });

  deleteProfile(store, 'u1');
  assert.equal(getProfile(store, 'u1'), null);
  assert.deepEqual(store.capturesForDay(dayKeyOf(1000)), []);
  assert.deepEqual(listLinks(store, 'g1'), []);
  // a outra pessoa fica intacta
  assert.equal(getProfile(store, 'u2').summary, 'Fala pouco, curte futebol.');
});

test('links: TTL de 30 dias com now injetado, poda na leitura e busca por query', (t) => {
  const now = Date.UTC(2026, 6, 30, 12, 0);
  let clock = now;
  const { store } = tempStore(t, { now: () => clock });

  addLink(store, { guildId: 'g1', topic: 'Node LTS', summary: 'Node 24 virou LTS', url: 'https://nodejs.org/blog', authorId: 'u1' });
  addLink(store, { guildId: 'g1', topic: 'receita de bolo', summary: 'Bolo de cenoura', url: 'https://example.com/bolo', authorId: 'u1' });
  addLink(store, { guildId: 'g2', topic: 'Node LTS', summary: 'de outro servidor', url: 'https://nodejs.org/outro', authorId: 'u2' });

  // escopo por guilda
  assert.equal(listLinks(store, 'g1').length, 2);
  assert.equal(listLinks(store, 'g2').length, 1);

  // summary é truncado em ~120 chars na escrita
  const long = addLink(store, { guildId: 'g1', topic: 'x', summary: 's'.repeat(200), url: 'https://example.com/x', authorId: 'u1' });
  assert.equal(long.summary.length, 120);

  // query casa tema + resumo + url, tolerante a acento/caixa
  assert.equal(listLinks(store, 'g1', { query: 'NODE 24' }).length, 1);
  assert.equal(listLinks(store, 'g1', { query: 'nodejs.org/blog' }).length, 1);
  assert.deepEqual(listLinks(store, 'g1', { query: 'inexistente' }), []);
  assert.equal(listLinks(store, 'g1', { limit: 1 }).length, 1);
  assert.equal(linksByTopic(store, 'g1', 'bolo').length, 1);

  // depois dos 30 dias, tudo expira (e a leitura poda)
  clock = now + LINK_TTL_MS + 1;
  assert.deepEqual(listLinks(store, 'g1'), []);
  assert.deepEqual(linksByTopic(store, 'g1', 'Node'), []);
});

test('buildDailyPrompt pede JSON estrito curto sem inventar; parseProfileResult tolera fences e lixo', () => {
  const prompt = buildDailyPrompt({
    messages: [
      { authorName: 'Ana', kind: 'user', content: 'alguém sabe o node 24 é LTS?' },
      { authorName: 'Bot', kind: 'bot', content: 'é sim' },
    ],
  });
  assert.match(prompt, /\{"summary":/);
  assert.match(prompt, /máximo 120 palavras/);
  assert.match(prompt, /não invente/);
  assert.match(prompt, /dados sensíveis/);
  assert.match(prompt, /Ana \(user\): alguém sabe/);

  assert.equal(parseProfileResult('{"summary":"Gosta de Node."}'), 'Gosta de Node.');
  assert.equal(parseProfileResult('```json\n{"summary":"Gosta de gatos."}\n```'), 'Gosta de gatos.');
  assert.equal(parseProfileResult('Claro! {"summary": "Curte futebol."} fim'), 'Curte futebol.');
  assert.equal(parseProfileResult('{"outro": 1}'), null);
  assert.equal(parseProfileResult('sem json nenhum'), null);
  assert.equal(parseProfileResult(''), null);
  assert.equal(parseProfileResult(null), null);
  const long = parseProfileResult(JSON.stringify({ summary: 'a'.repeat(900) }));
  assert.equal(long.length, 800);
});

test('analyzeDay: agrupa por autor (só kind user), chama runModel injetado e grava o perfil', async (t) => {
  const { store } = tempStore(t);
  // 2026-07-01 ao meio-dia UTC = 2026-07-01 em Brasília.
  const base = Date.UTC(2026, 6, 1, 12, 0);
  captureMessages(store, [
    { id: 'a1', authorId: 'u1', authorName: 'Ana', content: 'o node 24 é LTS?', kind: 'user', timestamp: base + 1000 },
    { id: 'a2', authorId: 'bot', authorName: 'Bot', content: 'é sim', kind: 'bot', timestamp: base + 2000 },
    { id: 'b1', authorId: 'u2', authorName: 'Bia', content: 'receita de bolo?', kind: 'user', timestamp: base + 3000 },
  ], { guildId: 'g1', channelId: 'c1' });
  // vizinha de outra pessoa no mesmo canal não conta como usuária analisada
  captureMessages(store, [
    { id: 'c1', authorId: 'u3', authorName: 'Caio', content: 'oi', kind: 'neighbor', timestamp: base + 4000 },
  ], { guildId: 'g1', channelId: 'c1' });

  const prompts = [];
  const runModel = async (prompt) => {
    prompts.push(prompt);
    return prompt.includes('Ana') ? '```json\n{"summary":"Gosta de Node e pergunta direto."}\n```' : '{"summary":"Gosta de cozinhar."}';
  };

  const result = await analyzeDay({ store, dayISO: '2026-07-01', runModel });
  assert.deepEqual(result, { users: 2, analyzed: 2 });
  assert.equal(prompts.length, 2);
  assert.equal(getProfile(store, 'u1').summary, 'Gosta de Node e pergunta direto.');
  assert.equal(getProfile(store, 'u2').summary, 'Gosta de cozinhar.');
  assert.equal(getProfile(store, 'u3'), null);

  // dia sem capturas: nada analisa e mesmo assim registra a execução
  const empty = await analyzeDay({ store, dayISO: '2026-07-02', runModel });
  assert.deepEqual(empty, { users: 0, analyzed: 0 });
});

test('analyzeDay: runModel sem JSON válido não grava perfil e segue para os outros', async (t) => {
  const { store, errors } = tempStore(t);
  const base = Date.UTC(2026, 6, 1, 12, 0);
  captureMessages(store, [
    { id: 'a1', authorId: 'u1', authorName: 'Ana', content: 'oi', kind: 'user', timestamp: base },
  ], { guildId: 'g1', channelId: 'c1' });
  const result = await analyzeDay({ store, dayISO: '2026-07-01', runModel: async () => 'não sei', onError: (msg) => errors.push(msg) });
  assert.deepEqual(result, { users: 1, analyzed: 0 });
  assert.equal(getProfile(store, 'u1'), null);
  assert.ok(errors.length >= 1);
});

test('formatProfileForPrompt: vazio some, presente vira bloco curto [memória do autor]', () => {
  assert.equal(formatProfileForPrompt(''), '');
  assert.equal(formatProfileForPrompt(null), '');
  assert.equal(formatProfileForPrompt(undefined), '');
  assert.equal(formatProfileForPrompt({ summary: '  ' }), '');
  const block = formatProfileForPrompt('Gosta de Node.');
  assert.match(block, /^\[memória do autor\]/);
  assert.match(block, /Gosta de Node\./);
});

test('memory-scope: tools no formato {tools, call}, só a guilda do escopo, erros em pt-BR', async (t) => {
  const { store } = tempStore(t);
  addLink(store, { guildId: 'g1', topic: 'Node LTS', summary: 'Node 24 virou LTS', url: 'https://nodejs.org/blog', channelId: 'c1', authorId: 'u1' });
  addLink(store, { guildId: 'g2', topic: 'Node LTS', summary: 'outro servidor', url: 'https://nodejs.org/outro', channelId: 'c2', authorId: 'u2' });

  const scope = createMemoryScope({ store, guildId: 'g1', requesterId: 'u1', isAdmin: false });
  assert.equal(scope.tools, MEMORY_TOOLS);
  assert.deepEqual(scope.tools.map((tool) => tool.name), ['memory_links_list', 'memory_links_read']);

  const listed = JSON.parse(await scope.call('memory_links_list', {}));
  assert.equal(listed.links.length, 1);
  assert.equal(listed.links[0].url, 'https://nodejs.org/blog');
  assert.equal(listed.links[0].channelId, 'c1');
  assert.ok(listed.links[0].sentAt);

  const byTopic = JSON.parse(await scope.call('memory_links_read', { topic: 'node' }));
  assert.equal(byTopic.count, 1);
  assert.match(byTopic.text, /nodejs\.org\/blog/);

  await assert.rejects(scope.call('memory_links_read', {}), /topic é obrigatório/);
  await assert.rejects(scope.call('memory_links_list', { query: '  ' }), /não pode ficar vazio/);
  await assert.rejects(scope.call('memory_links_list', { guildId: 'g2' }), /campo desconhecido/);
  await assert.rejects(scope.call('ferramenta_inexistente', {}), /Ferramenta desconhecida/);
});
