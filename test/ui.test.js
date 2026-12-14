import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  StringSelectMenuBuilder,
} from 'discord.js';
import {
  UI_COLORS,
  cancelButton,
  helpEmbed,
  idEmbed,
  memoriaEmbed,
  memoryUpdatedEmbed,
  metricsEmbed,
  modelConfirmationEmbed,
  modelListEmbed,
  modelSelectMenu,
  noticeEmbed,
  promptListEmbed,
  quotaEmbed,
  quotaListEmbed,
  serversEmbed,
  settingsSavedEmbed,
  splitEmbedDescription,
  statusEmbed,
  stopButtonsRow,
  threadButtonsRow,
  threadNameFor,
  userModelListEmbed,
} from '../src/ui.js';

const GIANT = 'x'.repeat(10_000);

function assertValidEmbed(embed, title) {
  assert.ok(embed instanceof EmbedBuilder, 'deve retornar um EmbedBuilder');
  const json = embed.toJSON();
  assert.equal(json.title, title);
  assert.ok(json.title.length <= 256);
  if (json.description != null) assert.ok(json.description.length <= 4096, 'description acima de 4096');
  for (const field of json.fields ?? []) {
    assert.ok(field.name.length <= 256, `nome de field acima de 256: ${field.name.length}`);
    assert.ok(field.value.length <= 1024, `valor de field acima de 1024: ${field.value.length}`);
    assert.ok(field.value.length > 0, 'valor de field vazio');
  }
  if (json.footer?.text != null) assert.ok(json.footer.text.length <= 2048);
  return json;
}

function fieldByName(json, name) {
  return (json.fields ?? []).find((field) => field.name === name);
}

test('UI_COLORS expõe as cinco cores esperadas', () => {
  assert.deepEqual(Object.keys(UI_COLORS).sort(), ['error', 'info', 'quota', 'success', 'warn']);
  for (const value of Object.values(UI_COLORS)) {
    assert.equal(typeof value, 'number');
    assert.ok(value >= 0 && value <= 0xffffff);
  }
});

test('quotaEmbed: título, campos de cota e modelo ativo opcional', () => {
  const json = assertValidEmbed(quotaEmbed({
    tier: 'pro', spentUsd: 1.5, limitUsd: 10, isAdmin: false, activeModel: 'gpt-x',
  }), 'Sua cota');
  assert.equal(fieldByName(json, 'Categoria').value, 'pro');
  assert.equal(fieldByName(json, 'Uso').value, 'US$ 1,50 (15,00% da cota mensal)');
  assert.equal(fieldByName(json, 'Limite').value, 'US$ 10,00');
  assert.equal(fieldByName(json, 'Livre').value, 'US$ 8,50');
  assert.equal(fieldByName(json, 'Modelo ativo').value, 'gpt-x');
});

test('quotaEmbed: admin tem cota ilimitada e sem modelo ativo o campo some', () => {
  const json = assertValidEmbed(quotaEmbed({
    tier: 'pro', spentUsd: 3, limitUsd: 10, isAdmin: true,
  }), 'Sua cota');
  assert.equal(fieldByName(json, 'Categoria').value, 'Admin');
  assert.equal(fieldByName(json, 'Limite').value, 'Ilimitado');
  assert.equal(fieldByName(json, 'Livre').value, 'Ilimitado');
  assert.equal(fieldByName(json, 'Modelo ativo'), undefined);
});

test('statusEmbed: sem sessão, com sessão e fila', () => {
  const semSessao = assertValidEmbed(statusEmbed(), 'Status');
  assert.equal(fieldByName(semSessao, 'Sessão').value, 'Nenhuma sessão ativa neste servidor.');

  const info = { messages: 7, contextTokens: 12_345, lastUsed: Date.now() };
  const json = assertValidEmbed(statusEmbed({
    info, maxMessages: 100, maxContextTokens: 200_000, queued: 2, waiting: 1,
  }), 'Status');
  assert.equal(fieldByName(json, 'Mensagens').value, '7/100');
  assert.equal(fieldByName(json, 'Tokens').value, '12k/200k tokens');
  assert.match(fieldByName(json, 'Inatividade').value, /^inativa há \d+min$/);
  assert.equal(fieldByName(json, 'Fila').value, '2 gerações (1 em andamento); 1 lote esperando fechar');

  const vazia = assertValidEmbed(statusEmbed({ queued: 0, waiting: 0, usageText: 'Uso do plano: ok' }), 'Status');
  assert.equal(fieldByName(vazia, 'Fila').value, 'vazia');
  assert.equal(fieldByName(vazia, 'Uso do plano').value, 'Uso do plano: ok');
});

test('metricsEmbed: card principal a partir do resumo e dos dias', () => {
  const json = assertValidEmbed(metricsEmbed({
    summary: {
      connection: { connected: true, ping_ms: 42, sampled_at: Date.now() },
      timeZone: 'America/Sao_Paulo',
      weeklyDisconnections: 2,
      longestDisconnection: { duration_ms: 60_000, local_day: '2026-01-02' },
    },
    daily: [{
      local_day: '2026-01-02',
      disconnections_count: 1,
      disconnected_ms_sum: 5_000,
      max_contiguous_ms: 5_000,
      input_tokens_sum: 100,
      input_token_records: 2,
      output_tokens_sum: 50,
      output_token_records: 1,
      models: [{
        model: 'm1', mode: 'fast', backend: 'claude',
        input_tokens_sum: 100, input_token_records: 2,
        output_tokens_sum: 50, output_token_records: 1,
      }],
    }],
  }), 'Métricas');
  assert.match(json.description, /conectado/);
  assert.match(json.description, /2 desconexões/);
  assert.match(json.description, /2026-01-02 · 1 desconexões/);
  assert.match(json.description, /tokens entrada\/saída: 100\/50/);
  assert.match(json.description, /m1 \(fast\/claude\): 100\/50 tokens entrada\/saída/);

  assertValidEmbed(metricsEmbed(), 'Métricas');
  assertValidEmbed(metricsEmbed({ summary: 'texto pronto', daily: 'não-array' }), 'Métricas');
});

test('modelListEmbed, userModelListEmbed, promptListEmbed e helpEmbed usam o formato dos dados atuais', () => {
  const modelList = assertValidEmbed(modelListEmbed({
    title: 'Modelos disponíveis', lines: ['- a', '- b'], footer: '2 modelos',
  }), 'Modelos disponíveis');
  assert.equal(modelList.description, '- a\n- b');
  assert.equal(modelList.footer.text, '2 modelos');

  const userModels = assertValidEmbed(userModelListEmbed([
    { userId: '1', model: 'm1' }, { userId: '2', model: 'm2' },
  ]), 'Quem saiu do modelo padrão');
  assert.equal(userModels.description, '- <@1> → m1\n- <@2> → m2');

  const userModelsVazio = assertValidEmbed(userModelListEmbed([]), 'Quem saiu do modelo padrão');
  assert.equal(userModelsVazio.description, 'Ninguém escolheu um modelo: todos usam o padrão.');

  const prompts = assertValidEmbed(promptListEmbed([
    { userId: '1', prompt: 'seja breve' }, { userId: '2', prompt: 'detalhe tudo' },
  ]), 'Prompts personalizados');
  assert.equal(prompts.description, '<@1>:\nseja breve\n\n<@2>:\ndetalhe tudo');

  const promptsVazio = assertValidEmbed(promptListEmbed([]), 'Prompts personalizados');
  assert.equal(promptsVazio.description, 'Ninguém definiu um prompt personalizado.');

  const help = assertValidEmbed(helpEmbed([
    { name: 'quota', description: 'Sua cota' },
    { name: '/status', description: 'Status do bot' },
    { name: 'sem-descricao' },
  ]), 'Ajuda');
  assert.equal(help.description, '`\/quota` · Sua cota\n`\/status` · Status do bot\n`\/sem-descricao`');
});

test('memoriaEmbed omite campos vazios e cai no texto quando nada está salvo', () => {
  const json = assertValidEmbed(memoriaEmbed({
    userId: '9', profile: 'gosta de chá', prompt: '', model: 'm1', linksCount: 3,
  }), 'Memória');
  assert.deepEqual((json.fields ?? []).map((f) => f.name), ['Usuário', 'Perfil', 'Modelo', 'Links']);
  assert.equal(fieldByName(json, 'Usuário').value, '<@9>');
  assert.equal(fieldByName(json, 'Links').value, '3 links');

  const vazio = assertValidEmbed(memoriaEmbed(), 'Memória');
  assert.equal(vazio.description, 'Nenhuma memória salva.');
});

test('noticeEmbed: tons, descrição, detalhes e fallback mínimo', () => {
  const ok = assertValidEmbed(noticeEmbed({
    title: 'Sessão reiniciada', tone: 'success', description: 'Pronto.', details: { Canal: 'geral' },
  }), 'Sessão reiniciada');
  assert.equal(ok.color, UI_COLORS.success);
  assert.equal(ok.description, 'Pronto.');
  assert.equal(fieldByName(ok, 'Canal').value, 'geral');

  assert.equal(assertValidEmbed(noticeEmbed({ title: 'Falha', tone: 'error' }), 'Falha').color, UI_COLORS.error);
  assert.equal(assertValidEmbed(noticeEmbed({ title: 'Aviso', tone: 'warn' }), 'Aviso').color, UI_COLORS.warn);
  assert.equal(assertValidEmbed(noticeEmbed({ title: 'Info', tone: 'tom-inventado' }), 'Info').color, UI_COLORS.info);

  const vazio = assertValidEmbed(noticeEmbed(), 'Aviso');
  assert.equal(vazio.description, 'Sem detalhes.');
  assertValidEmbed(noticeEmbed(null), 'Aviso');
  assertValidEmbed(noticeEmbed({ title: GIANT, tone: GIANT, description: GIANT, details: { [GIANT]: GIANT } }), GIANT.slice(0, 253) + '...');
});

test('quotaListEmbed: lista, admin ilimitado, usuário único e vazio', () => {
  const json = assertValidEmbed(quotaListEmbed([
    { userId: '1', tier: 'free', spentUsd: 0.5, limitUsd: 1, isAdmin: false },
    { userId: '2', tier: 'vip', spentUsd: 2, limitUsd: 5, isAdmin: true },
  ]), 'Cotas dos usuários');
  assert.match(json.description, /<@1> · \*\*free\*\*/);
  assert.match(json.description, /usado US\$\s0,50 de US\$\s1,00 · livre US\$\s0,50/);
  assert.match(json.description, /<@2> · \*\*Admin\*\*/);
  assert.match(json.description, /cota ilimitada/);
  assert.equal(json.footer.text, '2 usuários');

  const single = assertValidEmbed(quotaListEmbed(
    [{ userId: '9', tier: 'premium', spentUsd: 3, limitUsd: 15 }],
    { title: 'Cota do usuário' },
  ), 'Cota do usuário');
  assert.equal(single.footer.text, '1 usuário');

  const vazio = assertValidEmbed(quotaListEmbed([]), 'Cotas dos usuários');
  assert.equal(vazio.description, 'Nenhum usuário cadastrado.');
  assertValidEmbed(quotaListEmbed(null), 'Cotas dos usuários');
  assertValidEmbed(quotaListEmbed([{ userId: GIANT, tier: GIANT, spentUsd: GIANT, limitUsd: null }], { title: GIANT }), GIANT.slice(0, 253) + '...');
});

test('serversEmbed, idEmbed, settingsSavedEmbed, memoryUpdatedEmbed e modelConfirmationEmbed', () => {
  const servers = assertValidEmbed(serversEmbed([
    { name: 'Servidor A', id: '111' }, { name: 'Servidor B', id: '222' },
  ]), 'Servidores');
  assert.equal(servers.description, '• Servidor A — `111`\n• Servidor B — `222`');
  assert.equal(servers.footer.text, '2 servidores');
  assert.equal(assertValidEmbed(serversEmbed([]), 'Servidores').description, 'O bot não está em nenhum servidor.');
  assertValidEmbed(serversEmbed(null), 'Servidores');
  assertValidEmbed(serversEmbed([{ name: GIANT, id: GIANT }]), 'Servidores');

  const userId = assertValidEmbed(idEmbed({ kind: 'user', name: 'fulano', id: '42' }), 'ID do usuário');
  assert.equal(fieldByName(userId, 'Usuário').value, 'fulano');
  assert.equal(fieldByName(userId, 'ID').value, '`42`');
  const roleId = assertValidEmbed(idEmbed({ kind: 'role', name: 'VIP', id: '7' }), 'ID do cargo');
  assert.equal(fieldByName(roleId, 'Cargo').value, 'VIP');
  assertValidEmbed(idEmbed(), 'ID do usuário');
  assertValidEmbed(idEmbed({ kind: GIANT, name: GIANT, id: GIANT }), 'ID do usuário');

  const settings = assertValidEmbed(settingsSavedEmbed({ waitMessages: true, expressiveReactions: false }), 'Configurações salvas');
  assert.equal(fieldByName(settings, 'Esperar mais mensagens').value, 'ligado');
  assert.equal(fieldByName(settings, 'Reagir com emoji').value, 'desligado');
  assertValidEmbed(settingsSavedEmbed(null), 'Configurações salvas');

  const memory = assertValidEmbed(memoryUpdatedEmbed({ day: '2026-12-13', analyzed: 4, users: 9 }), 'Análise de memória concluída');
  assert.equal(fieldByName(memory, 'Dia').value, '2026-12-13');
  assert.equal(fieldByName(memory, 'Perfis atualizados').value, '4');
  assert.equal(fieldByName(memory, 'Pessoas capturadas').value, '9');
  assertValidEmbed(memoryUpdatedEmbed({ userId: '5', day: GIANT, analyzed: GIANT, users: null }), 'Análise de memória concluída');

  const model = assertValidEmbed(modelConfirmationEmbed({ modelName: 'gpt-x' }), 'Modelo definido');
  assert.equal(fieldByName(model, 'Modelo').value, '`gpt-x`');
  const def = assertValidEmbed(modelConfirmationEmbed({ modelName: 'gpt-y', isDefault: true }), 'Modelo padrão global');
  assert.match(def.description, /todos os servidores/);
  assertValidEmbed(modelConfirmationEmbed(null), 'Modelo definido');
  assertValidEmbed(modelConfirmationEmbed({ modelName: GIANT, isDefault: true }), 'Modelo padrão global');
});

test('stopButtonsRow e cancelButton montam o botão de parar', () => {
  const button = cancelButton();
  assert.ok(button instanceof ButtonBuilder);
  const buttonJson = button.toJSON();
  assert.equal(buttonJson.custom_id, 'cancel-generation');
  assert.equal(buttonJson.label, 'Parar');
  assert.equal(buttonJson.emoji.name, '🛑');
  assert.equal(buttonJson.style, ButtonStyle.Danger);

  assert.equal(cancelButton('parar-agora').toJSON().custom_id, 'parar-agora');

  const row = stopButtonsRow();
  assert.ok(row instanceof ActionRowBuilder);
  const rowJson = row.toJSON();
  assert.equal(rowJson.components.length, 1);
  assert.equal(rowJson.components[0].custom_id, 'cancel-generation');
  assert.equal(rowJson.components[0].label, 'Parar');
  assert.equal(stopButtonsRow('outro-id').toJSON().components[0].custom_id, 'outro-id');
});

test('threadButtonsRow monta o botão de iniciar thread', () => {
  const row = threadButtonsRow();
  const button = row.toJSON().components[0];
  assert.equal(button.custom_id, 'start-thread');
  assert.equal(button.label, 'Iniciar thread');
  assert.equal(button.emoji.name, '🧵');
});

test('modelSelectMenu limita 25 opções, valores a 100 chars e devolve null sem escolhas', () => {
  assert.equal(modelSelectMenu(), null);
  assert.equal(modelSelectMenu({ choices: [] }), null);
  assert.equal(modelSelectMenu({ choices: [null, {}, ''] }), null);

  const choices = Array.from({ length: 30 }, (_, i) => ({
    label: `Modelo ${i}`, value: `modelo-${i}-${'v'.repeat(120)}`,
  }));
  const menu = modelSelectMenu({ customId: 'choose-model', choices, placeholder: 'Escolha' });
  assert.ok(menu instanceof StringSelectMenuBuilder);
  const json = menu.toJSON();
  assert.equal(json.custom_id, 'choose-model');
  assert.equal(json.placeholder, 'Escolha');
  assert.equal(json.options.length, 25);
  for (const option of json.options) {
    assert.ok(option.label.length <= 100, `label acima de 100: ${option.label.length}`);
    assert.ok(option.value.length <= 100, `value acima de 100: ${option.value.length}`);
  }

  const fromEntries = modelSelectMenu({
    choices: [{ model: 'm', effort: 'low', nome: 'Rápido' }, 'simples'],
  }).toJSON();
  assert.deepEqual(fromEntries.options.map(({ label, value }) => ({ label, value })), [
    { label: 'Rápido', value: 'm:low' },
    { label: 'simples', value: 'simples' },
  ]);
});

test('splitEmbedDescription respeita o máximo e prefere quebrar em \\n', () => {
  assert.deepEqual(splitEmbedDescription('curto'), ['curto']);
  assert.deepEqual(splitEmbedDescription(''), []);
  assert.deepEqual(splitEmbedDescription(null), []);
  assert.deepEqual(splitEmbedDescription(undefined), []);

  const porLinhas = splitEmbedDescription('aaa\nbbb\nccc', 7);
  assert.deepEqual(porLinhas, ['aaa\nbbb', 'ccc']);
  assert.ok(porLinhas.every((chunk) => chunk.length <= 7));

  for (const chunk of splitEmbedDescription(GIANT, 4096)) assert.ok(chunk.length <= 4096);
  assert.ok(splitEmbedDescription(GIANT, 4096).length > 1);
  for (const chunk of splitEmbedDescription(GIANT, 10)) assert.ok(chunk.length <= 10);
});

test('threadNameFor usa o prefixo 💬 e cabe em 100 chars', () => {
  assert.equal(threadNameFor('assunto', 'Marcelo'), '💬 assunto — Marcelo');
  assert.equal(threadNameFor(), '💬 conversa');
  assert.ok(threadNameFor('assunto\ncom quebra', '  autor  ').startsWith('💬 '));

  const nome = threadNameFor(GIANT, GIANT);
  assert.ok(nome.length <= 100, `nome acima de 100: ${nome.length}`);
  assert.ok(nome.startsWith('💬 '));
});

test('todos os builders toleram undefined/null e truncam strings gigantes nos limites do Discord', () => {
  assertValidEmbed(quotaEmbed(), 'Sua cota');
  assertValidEmbed(quotaEmbed(null), 'Sua cota');
  assertValidEmbed(quotaEmbed({
    tier: GIANT, spentUsd: GIANT, limitUsd: null, isAdmin: 'sim', activeModel: GIANT,
  }), 'Sua cota');

  assertValidEmbed(statusEmbed(null), 'Status');
  assertValidEmbed(statusEmbed({
    info: { messages: GIANT, contextTokens: GIANT, lastUsed: GIANT },
    maxMessages: GIANT, maxContextTokens: null, queued: GIANT, waiting: null, usageText: GIANT,
  }), 'Status');

  assertValidEmbed(metricsEmbed(null), 'Métricas');
  assertValidEmbed(metricsEmbed({ summary: GIANT, daily: [{ local_day: GIANT, models: [{ model: GIANT }] }] }), 'Métricas');

  assertValidEmbed(modelListEmbed(), 'Modelos disponíveis');
  assertValidEmbed(modelListEmbed({ title: GIANT, lines: [GIANT], footer: GIANT }), GIANT.slice(0, 253) + '...');
  assertValidEmbed(userModelListEmbed(null), 'Quem saiu do modelo padrão');
  assertValidEmbed(userModelListEmbed([{ userId: GIANT, model: GIANT }]), 'Quem saiu do modelo padrão');
  assertValidEmbed(promptListEmbed(null), 'Prompts personalizados');
  assertValidEmbed(promptListEmbed([{ userId: GIANT, prompt: GIANT }]), 'Prompts personalizados');
  assertValidEmbed(helpEmbed(null), 'Ajuda');
  assertValidEmbed(helpEmbed([{ name: GIANT, description: GIANT }]), 'Ajuda');
  assertValidEmbed(memoriaEmbed(null), 'Memória');
  assertValidEmbed(memoriaEmbed({
    userId: GIANT, profile: GIANT, prompt: GIANT, model: GIANT, linksCount: GIANT,
  }), 'Memória');

  const menu = modelSelectMenu({
    customId: GIANT, placeholder: GIANT,
    choices: [{ label: GIANT, value: GIANT, description: GIANT }],
  });
  assert.ok(menu instanceof StringSelectMenuBuilder);
  const menuJson = menu.toJSON();
  assert.ok(menuJson.custom_id.length <= 100);
  assert.ok(menuJson.placeholder.length <= 150);
  assert.ok(menuJson.options[0].label.length <= 100);
  assert.ok(menuJson.options[0].value.length <= 100);
  assert.ok(menuJson.options[0].description.length <= 100);

  assert.equal(cancelButton(null).toJSON().custom_id, 'cancel-generation');
  assert.ok(cancelButton(GIANT).toJSON().custom_id.length <= 100);
  assert.ok(stopButtonsRow(GIANT) instanceof ActionRowBuilder);
  assert.ok(threadNameFor(GIANT, GIANT).length <= 100);
});
