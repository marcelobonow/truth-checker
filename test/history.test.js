import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, PermissionFlagsBits } from 'discord.js';
import { HISTORY_TOOLS, createHistoryScope, matchesQuery } from '../src/history.js';

const BOT_ID = '900000000000000001';
const REQUESTER = '800000000000000001';
const OTHER = '800000000000000002';
const READ = PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory;
const BASE = 100000000000000000n;
const DENIED = 'Sem acesso a esse canal: você precisa ter permissão para ler o histórico dele.';

const snowflake = n => (BASE + BigInt(n)).toString();

// Permissões com a semântica de has(): true quando todos os bits pedidos estão concedidos.
function perms(granted) {
  return { has: flags => (granted & flags) === flags };
}

function fakeGuild({ id, name, members = [] }) {
  const memberMap = new Map(members.map(member => [member.id, member]));
  return {
    id,
    name,
    members: {
      fetch: async id => {
        const member = memberMap.get(id);
        if (!member) throw new Error('Unknown Member');
        return member;
      },
    },
    channels: { cache: new Map() },
  };
}

function fakeChannel({
  id,
  name,
  guild = null,
  type = ChannelType.GuildText,
  botGrant = READ,
  memberGrants = {},
  messages = [],
  parent = null,
  position = 0,
}) {
  const sorted = [...messages].sort((a, b) => (BigInt(a.id) > BigInt(b.id) ? -1 : 1));
  const fetchCalls = [];
  const channel = {
    id,
    name,
    type,
    guild,
    parent,
    position,
    fetchCalls,
    isTextBased: () => type !== ChannelType.GuildCategory,
    isVoiceBased: () => type === ChannelType.GuildVoice,
    permissionsFor(who) {
      if (who.id === BOT_ID) return perms(botGrant);
      const grant = memberGrants[who.id];
      return grant === undefined ? null : perms(grant);
    },
    messages: {
      fetch: async arg => {
        if (typeof arg === 'string') {
          const found = sorted.find(message => message.id === arg);
          if (!found) throw new Error('Unknown Message');
          return found;
        }
        const options = arg ?? {};
        fetchCalls.push(options);
        const eligible = options.before
          ? sorted.filter(message => BigInt(message.id) < BigInt(options.before))
          : sorted;
        return new Map(eligible.slice(0, options.limit ?? 50).map(message => [message.id, message]));
      },
    },
  };
  guild?.channels.cache.set(id, channel);
  return channel;
}

function fakeMessage(n, {
  text = `mensagem ${n}`,
  name = 'Ana',
  author = REQUESTER,
  bot = false,
  day = '2026-12-01T12:00:00Z',
  attachments = [],
  replyTo = null,
} = {}) {
  return {
    id: snowflake(n),
    content: text,
    cleanContent: text,
    createdAt: new Date(day),
    author: bot
      ? { id: BOT_ID, username: 'bot-da-casa', globalName: null }
      : { id: author, username: name.toLowerCase(), globalName: null },
    member: bot ? null : { displayName: name },
    attachments: new Map(attachments.map((fileName, i) => [String(i), { name: fileName }])),
    reference: replyTo ? { messageId: snowflake(replyTo) } : null,
  };
}

function fakeClient({ guilds, channels }) {
  const byId = new Map(channels.map(channel => [channel.id, channel]));
  return {
    user: { id: BOT_ID },
    guilds: { cache: new Map(guilds.map(guild => [guild.id, guild])) },
    channels: {
      fetch: async id => {
        const channel = byId.get(id);
        if (!channel) throw new Error('Unknown Channel');
        return channel;
      },
    },
  };
}

// Servidor A (requerente é membro), B (requerente não é membro), C (requerente é membro sem ler histórico em #staff).
function makeWorld(currentMessages = []) {
  const guildA = fakeGuild({ id: snowflake(1), name: 'Comunidade Libertária', members: [{ id: REQUESTER, displayName: 'Ana' }] });
  const guildB = fakeGuild({ id: snowflake(2), name: 'Outro Servidor', members: [{ id: OTHER, displayName: 'Bia' }] });
  const guildC = fakeGuild({ id: snowflake(3), name: 'Restrito', members: [{ id: REQUESTER, displayName: 'Ana' }] });
  const category = fakeChannel({ id: snowflake(13), name: 'Debates', guild: guildA, type: ChannelType.GuildCategory, memberGrants: { [REQUESTER]: READ } });
  const current = fakeChannel({ id: snowflake(11), name: 'geral', guild: guildA, memberGrants: { [REQUESTER]: READ }, messages: currentMessages });
  const voz = fakeChannel({ id: snowflake(12), name: 'voz', guild: guildA, type: ChannelType.GuildVoice, memberGrants: { [REQUESTER]: READ } });
  const debatesGerais = fakeChannel({ id: snowflake(14), name: 'debates-gerais', guild: guildA, parent: category, memberGrants: { [REQUESTER]: READ } });
  const debate = fakeChannel({ id: snowflake(21), name: 'debate', guild: guildB, memberGrants: { [OTHER]: READ }, messages: [fakeMessage(1, { text: 'debate do outro servidor', author: OTHER, name: 'Bia' })] });
  const secret = fakeChannel({ id: snowflake(22), name: 'segredo', guild: guildB, botGrant: 0n, memberGrants: { [OTHER]: READ } });
  const avisos = fakeChannel({ id: snowflake(31), name: 'avisos', guild: guildC, memberGrants: { [REQUESTER]: READ }, messages: [fakeMessage(2, { text: 'aviso importante' })] });
  const staff = fakeChannel({ id: snowflake(32), name: 'staff', guild: guildC, memberGrants: { [REQUESTER]: PermissionFlagsBits.ViewChannel } });
  const dm = fakeChannel({ id: snowflake(41), name: 'dm', guild: null, type: ChannelType.DM, messages: [fakeMessage(3, { text: 'conversa privada' })] });
  const client = fakeClient({
    guilds: [guildA, guildB, guildC],
    channels: [current, voz, category, debatesGerais, debate, secret, avisos, staff, dm],
  });
  return { client, current, debate, secret, avisos, staff, dm, guildA, guildB, guildC };
}

function scopeFor(world, { requester = REQUESTER, isAdmin = false, beforeId } = {}) {
  return createHistoryScope({ client: world.client, channel: world.current, requesterId: requester, isAdmin, beforeId, botId: BOT_ID });
}

async function run(scope, name, args) {
  return JSON.parse(await scope.call(name, args));
}

// Mensagens de teste: ids crescentes em ordem cronológica.
function sampleMessages() {
  return [
    fakeMessage(1, { text: 'Sem relação', day: '2026-11-30T12:00:00Z' }),
    fakeMessage(2, { text: 'Aborto é um direito', day: '2026-12-01T15:00:00Z' }),
    fakeMessage(3, { text: 'Resposta do bot sobre aborto', bot: true, day: '2026-12-01T16:00:00Z' }),
    fakeMessage(4, { text: 'Falando de legalização', name: 'Bia', author: OTHER, day: '2026-12-02T01:00:00Z' }),
    fakeMessage(5, { text: '', attachments: ['foto.png'], day: '2026-12-03T12:00:00Z' }),
    fakeMessage(6, { text: '   ', day: '2026-12-03T13:00:00Z' }),
  ];
}

test('matchesQuery ignora acentos e maiúsculas', () => {
  assert.equal(matchesQuery('Aborto é um direito', 'aborto'), true);
  assert.equal(matchesQuery('Ação direta', 'ACAO'), true);
  assert.equal(matchesQuery('Ação direta', 'ação'), true);
});

test('matchesQuery aceita palavra parecida com uma letra de diferença (5+ letras)', () => {
  assert.equal(matchesQuery('precisamos legalizar já', 'legalisar'), true);
  assert.equal(matchesQuery('cara', 'casa'), false);
});

test('matchesQuery aceita trecho de palavra e exige todas as palavras, em qualquer ordem', () => {
  assert.equal(matchesQuery('discussão sobre aborto', 'abort'), true);
  assert.equal(matchesQuery('aborto legal', 'legal aborto'), true);
  assert.equal(matchesQuery('discussão sobre aborto', 'aborto legal'), false);
  assert.equal(matchesQuery('texto qualquer', ''), false);
});

test('HISTORY_TOOLS descreve as quatro ferramentas com schema fechado', () => {
  assert.deepEqual(HISTORY_TOOLS.map(tool => tool.name), ['list_servers', 'list_channels', 'history_list', 'history_read']);
  for (const tool of HISTORY_TOOLS) {
    assert.equal(typeof tool.description, 'string');
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(tool.inputSchema.additionalProperties, false);
  }
});

test('list_servers mostra só os servidores em que o requerente é membro, marcando o atual', async () => {
  const world = makeWorld();
  const scope = scopeFor(world);
  const result = await run(scope, 'list_servers', {});
  assert.deepEqual(result.servers, [
    { guildId: world.guildA.id, name: 'Comunidade Libertária', current: true },
    { guildId: world.guildC.id, name: 'Restrito' },
  ]);
});

test('list_servers do admin mostra todos os servidores do bot e aceita filtro por nome', async () => {
  const world = makeWorld();
  const scope = scopeFor(world, { isAdmin: true });
  const all = await run(scope, 'list_servers', {});
  assert.equal(all.servers.length, 3);
  const filtered = await run(scope, 'list_servers', { query: 'libertaria' });
  assert.deepEqual(filtered.servers.map(server => server.guildId), [world.guildA.id]);
});

test('list_channels lista canais de texto legíveis, sem voz nem categoria, com categoria pai', async () => {
  const world = makeWorld();
  const scope = scopeFor(world);
  const result = await run(scope, 'list_channels', { guildId: world.guildA.id });
  assert.equal(result.guildName, 'Comunidade Libertária');
  assert.deepEqual(result.channels, [
    { channelId: snowflake(11), name: 'geral', type: 'texto' },
    { channelId: snowflake(14), name: 'debates-gerais', type: 'texto', parent: 'Debates' },
  ]);
});

test('list_channels de servidor sem membership é negado; admin vê canais que o bot lê, sem os que o bot não lê', async () => {
  const world = makeWorld();
  await assert.rejects(
    scopeFor(world).call('list_channels', { guildId: world.guildB.id }),
    /Servidor não encontrado ou sem acesso\./,
  );
  const admin = await run(scopeFor(world, { isAdmin: true }), 'list_channels', { guildId: world.guildB.id });
  assert.deepEqual(admin.channels.map(channel => channel.name), ['debate']);
});

test('history_list pagina do mais novo para o mais antigo e devolve nextBeforeId até o fim', async () => {
  const messages = Array.from({ length: 250 }, (_, i) => fakeMessage(i + 1));
  const world = makeWorld(messages);
  const scope = scopeFor(world);
  const first = await run(scope, 'history_list', { limit: 3 });
  assert.deepEqual(first.messages.map(message => message.messageId), [snowflake(250), snowflake(249), snowflake(248)]);
  assert.equal(first.nextBeforeId, snowflake(248));
  assert.equal(first.channelId, world.current.id);
  assert.equal(first.channel, 'Comunidade Libertária #geral');
  assert.equal(first.timezone, 'America/Sao_Paulo');

  const second = await run(scope, 'history_list', { limit: 3, beforeId: first.nextBeforeId });
  assert.deepEqual(second.messages.map(message => message.messageId), [snowflake(247), snowflake(246), snowflake(245)]);

  const rest = await run(scope, 'history_list', { limit: 20, beforeId: snowflake(10) });
  assert.deepEqual(rest.messages.map(message => message.messageId), Array.from({ length: 9 }, (_, i) => snowflake(9 - i)));
  assert.equal(rest.nextBeforeId, null);
});

test('history_list para na cota de 500 mensagens examinadas e informa nextBeforeId', async () => {
  const messages = Array.from({ length: 1200 }, (_, i) => fakeMessage(i + 1, { text: 'conversa comum' }));
  const world = makeWorld(messages);
  const scope = scopeFor(world);
  const result = await run(scope, 'history_list', { query: 'inexistente', limit: 5 });
  assert.deepEqual(result.messages, []);
  assert.equal(result.nextBeforeId, snowflake(701));
  assert.equal(world.current.fetchCalls.length, 5);
  assert.ok(world.current.fetchCalls.every(options => options.limit === 100));
});

test('history_list termina com nextBeforeId nulo quando a última página é curta', async () => {
  const messages = Array.from({ length: 150 }, (_, i) => fakeMessage(i + 1, { text: 'conversa comum' }));
  const world = makeWorld(messages);
  const result = await run(scopeFor(world), 'history_list', { query: 'inexistente' });
  assert.deepEqual(result.messages, []);
  assert.equal(result.nextBeforeId, null);
  assert.equal(world.current.fetchCalls.length, 2);
});

test('history_list filtra por query, author e data, e pula mensagens vazias', async () => {
  const world = makeWorld(sampleMessages());
  const scope = scopeFor(world);

  const byQuery = await run(scope, 'history_list', { query: 'aborto' });
  assert.deepEqual(byQuery.messages.map(message => message.messageId), [snowflake(3), snowflake(2)]);
  assert.equal(byQuery.messages[0].author, 'você (o bot)');
  assert.equal(byQuery.nextBeforeId, null);

  const byAuthor = await run(scope, 'history_list', { author: 'ANA' });
  assert.deepEqual(byAuthor.messages.map(message => message.messageId), [snowflake(5), snowflake(2), snowflake(1)]);
  assert.deepEqual(byAuthor.messages[0].attachments, ['foto.png']);
  assert.equal(byAuthor.messages[0].text, '');

  // 2026-12-02 01:00 UTC é 2026-12-01 22:00 em São Paulo, então entra no dia 12-01.
  const byDate = await run(scope, 'history_list', { dateFrom: '2026-12-01', dateTo: '2026-12-01' });
  assert.deepEqual(byDate.messages.map(message => message.messageId), [snowflake(4), snowflake(3), snowflake(2)]);
  assert.equal(byDate.messages[0].sentAt, '2026-12-01 22:00');
  assert.equal(byDate.nextBeforeId, null);
});

test('history_list com limit menor que as correspondências devolve nextBeforeId da última examinada', async () => {
  const world = makeWorld(sampleMessages());
  const scope = scopeFor(world);
  const first = await run(scope, 'history_list', { query: 'aborto', limit: 1 });
  assert.deepEqual(first.messages.map(message => message.messageId), [snowflake(3)]);
  assert.equal(first.nextBeforeId, snowflake(3));
  const second = await run(scope, 'history_list', { query: 'aborto', limit: 1, beforeId: first.nextBeforeId });
  assert.deepEqual(second.messages.map(message => message.messageId), [snowflake(2)]);
});

test('history_list no canal atual começa antes do beforeId do lote; beforeId explícito tem prioridade', async () => {
  const world = makeWorld(sampleMessages());
  const scope = scopeFor(world, { beforeId: snowflake(4) });
  const defaulted = await run(scope, 'history_list', {});
  assert.deepEqual(defaulted.messages.map(message => message.messageId), [snowflake(3), snowflake(2), snowflake(1)]);

  const explicitChannel = await run(scope, 'history_list', { channelId: world.current.id });
  assert.deepEqual(explicitChannel.messages.map(message => message.messageId), [snowflake(3), snowflake(2), snowflake(1)]);

  const explicitBefore = await run(scope, 'history_list', { beforeId: snowflake(3) });
  assert.deepEqual(explicitBefore.messages.map(message => message.messageId), [snowflake(2), snowflake(1)]);
});

test('history_list e history_read: canal de outro servidor sem membership é negado, mesmo com id válido', async () => {
  const world = makeWorld(sampleMessages());
  const scope = scopeFor(world);
  await assert.rejects(scope.call('history_list', { channelId: world.debate.id }), { message: DENIED });
  await assert.rejects(scope.call('history_read', { channelId: world.debate.id, messageId: snowflake(1) }), { message: DENIED });
});

test('canal de outro servidor com permissão do membro é liberado', async () => {
  const world = makeWorld(sampleMessages());
  const scope = scopeFor(world);
  const result = await run(scope, 'history_list', { channelId: world.avisos.id });
  assert.deepEqual(result.messages.map(message => message.text), ['aviso importante']);
  assert.equal(result.channel, 'Restrito #avisos');
});

test('membro sem ReadMessageHistory é negado; canal que o bot não lê é negado até para admin', async () => {
  const world = makeWorld(sampleMessages());
  await assert.rejects(scopeFor(world).call('history_list', { channelId: world.staff.id }), { message: DENIED });
  await assert.rejects(scopeFor(world, { isAdmin: true }).call('history_list', { channelId: world.secret.id }), { message: DENIED });
});

test('admin lê canal de servidor em que o requerente não é membro', async () => {
  const world = makeWorld(sampleMessages());
  const scope = scopeFor(world, { isAdmin: true });
  const result = await run(scope, 'history_list', { channelId: world.debate.id });
  assert.deepEqual(result.messages.map(message => message.text), ['debate do outro servidor']);
});

test('DM diferente da conversa atual é negada, inclusive para admin; a DM atual é liberada', async () => {
  const world = makeWorld(sampleMessages());
  await assert.rejects(scopeFor(world, { isAdmin: true }).call('history_list', { channelId: world.dm.id }), { message: DENIED });
  const dmScope = createHistoryScope({ client: world.client, channel: world.dm, requesterId: REQUESTER, botId: BOT_ID });
  const result = await run(dmScope, 'history_list', {});
  assert.equal(result.channel, 'DM');
  assert.deepEqual(result.messages.map(message => message.text), ['conversa privada']);
});

test('canal inexistente ou inacessível gera a mensagem padrão', async () => {
  const world = makeWorld(sampleMessages());
  await assert.rejects(
    scopeFor(world).call('history_list', { channelId: snowflake(999) }),
    { message: 'Canal não encontrado ou inacessível.' },
  );
});

test('history_read devolve trecho com offset e nextOffset, e erro para mensagem fora do canal', async () => {
  const long = `${'x'.repeat(5000)}${'y'.repeat(1000)}`;
  const world = makeWorld([fakeMessage(7, { text: long, replyTo: 3, attachments: ['doc.pdf'] })]);
  const scope = scopeFor(world);
  const first = await run(scope, 'history_read', { messageId: snowflake(7) });
  assert.equal(first.text.length, 4000);
  assert.equal(first.totalCharacters, 6000);
  assert.equal(first.offset, 0);
  assert.equal(first.nextOffset, 4000);
  assert.equal(first.replyTo, snowflake(3));
  assert.deepEqual(first.attachments, ['doc.pdf']);

  const second = await run(scope, 'history_read', { messageId: snowflake(7), offset: 4000, limit: 8000 });
  assert.equal(second.text.length, 2000);
  assert.equal(second.nextOffset, null);

  await assert.rejects(scope.call('history_read', { messageId: snowflake(999) }), { message: 'Mensagem não encontrada neste canal.' });
});

test('argumentos inválidos geram erro em português', async () => {
  const world = makeWorld(sampleMessages());
  const scope = scopeFor(world);
  const cases = [
    ['history_list', { channelId: '123' }, /Argumento inválido: channelId/],
    ['history_list', { unknown: 1 }, /campo desconhecido "unknown"/],
    ['history_list', { limit: 50 }, /limit deve ser um inteiro entre 1 e 20/],
    ['history_list', { limit: '5' }, /limit deve ser um inteiro/],
    ['history_list', { beforeId: 12 }, /beforeId deve ser um id numérico/],
    ['history_list', { dateFrom: '2026-02-30' }, /dateFrom deve ser uma data YYYY-MM-DD válida/],
    ['history_list', { dateFrom: '2026-12-05', dateTo: '2026-12-01' }, /dateFrom deve ser anterior ou igual a dateTo/],
    ['history_list', { query: '   ' }, /query não pode ficar vazio/],
    ['history_read', {}, /messageId é obrigatório/],
    ['history_read', { messageId: snowflake(1), offset: -1 }, /offset deve ser um inteiro/],
    ['list_channels', {}, /guildId é obrigatório/],
    ['list_servers', { guildId: snowflake(1) }, /campo desconhecido "guildId"/],
    ['history_list', [], /envie os argumentos como objeto/],
    ['apagar_tudo', {}, /Ferramenta desconhecida: apagar_tudo/],
  ];
  for (const [name, args, pattern] of cases) {
    await assert.rejects(scope.call(name, args), pattern, `${name} ${JSON.stringify(args)}`);
  }
});
