import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FEEDBACK_EMOJIS,
  shouldReact,
  markDone,
  markError,
  markCancelled,
  queuePosition,
  addExpressiveReaction,
  createPlaceholder,
  editPlaceholder,
  discardPlaceholder,
  activityStatus,
  progressText,
  createProgressReporter,
  queueStatus,
  streamingText,
  createQueuedPlaceholder,
} from '../src/feedback.js';

// Mock mínimo no formato do discord.js: message.react(emoji),
// message.reactions.cache (valores com .me/.emoji/.users.remove/.remove) e
// message.reactions.removeAll (para provar que NUNCA é chamado).
function fakeReaction(emoji, { me = false, removeImpl, usersRemoveImpl } = {}) {
  const rec = { usersRemovedWith: [], removeCalls: 0 };
  const reaction = {
    emoji: { name: emoji },
    me,
    users: {
      remove: async (userId) => {
        rec.usersRemovedWith.push(userId);
        if (usersRemoveImpl) return usersRemoveImpl(userId);
        return undefined;
      },
    },
    remove: async () => {
      rec.removeCalls += 1;
      if (removeImpl) return removeImpl();
      return undefined;
    },
    _rec: rec,
  };
  return reaction;
}

function fakeMessage({ reactions = [], reactImpl, clientUserId = 'bot-1' } = {}) {
  const rec = { reacted: [], removeAllCalls: 0 };
  const message = {
    react: async (emoji) => {
      rec.reacted.push(emoji);
      if (reactImpl) return reactImpl(emoji);
      return undefined;
    },
    reactions: {
      cache: new Map(reactions.map((r, i) => [r.emoji.name, r])),
      removeAll: async () => { rec.removeAllCalls += 1; },
    },
    client: { user: { id: clientUserId } },
    _rec: rec,
  };
  return message;
}

test('FEEDBACK_EMOJIS: só placeholder ⏳ e desfechos, sem 👀/⏳ de progresso', () => {
  assert.deepEqual(FEEDBACK_EMOJIS, {
    placeholder: '⏳',
    done: '✅',
    error: '⚠️',
    cancelled: '🛑',
  });
});

test('shouldReact: true só para isTarget ou mentionsBot', () => {
  assert.equal(shouldReact({ isTarget: true, mentionsBot: false }), true);
  assert.equal(shouldReact({ isTarget: false, mentionsBot: true }), true);
  assert.equal(shouldReact({ isTarget: true, mentionsBot: true }), true);
  assert.equal(shouldReact({ isTarget: false, mentionsBot: false }), false);
  assert.equal(shouldReact({}), false);
  assert.equal(shouldReact(), false);
});

test('react rejeitando (permissão/rate limit/mensagem apagada) não lança em nenhuma transição', async () => {
  const boom = async () => { throw new Error('Missing Permissions'); };
  await assert.doesNotReject(markDone(fakeMessage({ reactImpl: boom })));
  await assert.doesNotReject(markError(fakeMessage({ reactImpl: boom })));
  await assert.doesNotReject(markCancelled(fakeMessage({ reactImpl: boom })));
  await assert.doesNotReject(addExpressiveReaction(fakeMessage({ reactImpl: boom }), '🍆'));
  // mensagem nula/estranha também não lança
  await assert.doesNotReject(markDone(undefined));
  await assert.doesNotReject(markError({}));
  await assert.doesNotReject(addExpressiveReaction(null, '😂'));
});

test('markDone remove SÓ desfechos do bot e adiciona ✅, sem removeAll', async () => {
  const mineError = fakeReaction('⚠️', { me: true });
  const theirs = fakeReaction('🔥', { me: false });
  const mineDone = fakeReaction('✅', { me: true });
  const message = fakeMessage({ reactions: [mineError, theirs, mineDone] });

  await markDone(message, 'bot-1');

  assert.deepEqual(message._rec.reacted, ['✅']);
  assert.deepEqual(mineError._rec.usersRemovedWith, ['bot-1']);
  assert.deepEqual(mineDone._rec.usersRemovedWith, ['bot-1']);
  assert.deepEqual(theirs._rec.usersRemovedWith, []); // reação de outra pessoa intocada
  assert.equal(theirs._rec.removeCalls, 0);
  assert.equal(message._rec.removeAllCalls, 0); // NUNCA removeAll
});

test('markDone NÃO apaga reação expressiva do bot (😂/🍆 ficam ao lado do ✅)', async () => {
  const expressive = fakeReaction('🍆', { me: true });
  const laugh = fakeReaction('😂', { me: true });
  const message = fakeMessage({ reactions: [expressive, laugh] });

  await markDone(message, 'bot-1');

  assert.deepEqual(message._rec.reacted, ['✅']);
  assert.deepEqual(expressive._rec.usersRemovedWith, []);
  assert.deepEqual(laugh._rec.usersRemovedWith, []);
  assert.equal(expressive._rec.removeCalls, 0);
  assert.equal(message._rec.removeAllCalls, 0);
});

test('markError e markCancelled trocam pelas suas reações removendo só desfechos do bot', async () => {
  const errMsg = fakeMessage({ reactions: [fakeReaction('✅', { me: true }), fakeReaction('👍', { me: false })] });
  await markError(errMsg, 'bot-1');
  assert.deepEqual(errMsg._rec.reacted, ['⚠️']);
  assert.equal(errMsg._rec.removeAllCalls, 0);

  const cancelMsg = fakeMessage({ reactions: [fakeReaction('✅', { me: true })] });
  await markCancelled(cancelMsg, 'bot-1');
  assert.deepEqual(cancelMsg._rec.reacted, ['🛑']);
  assert.equal(cancelMsg._rec.removeAllCalls, 0);
});

test('markDone usa client.user.id quando botId é omitido; e aceita cache como array', async () => {
  const mine = fakeReaction('⚠️', { me: true });
  const message = fakeMessage({ reactions: [mine], clientUserId: 'bot-do-client' });
  await markDone(message); // sem botId
  assert.deepEqual(mine._rec.usersRemovedWith, ['bot-do-client']);
  assert.deepEqual(message._rec.reacted, ['✅']);

  const mine2 = fakeReaction('⚠️', { me: true });
  const bare = {
    react: async (emoji) => { bare._emoji = emoji; },
    reactions: { cache: [mine2] }, // array, sem .values()
    client: { user: { id: 'bot-2' } },
  };
  await markDone(bare, 'bot-2');
  assert.deepEqual(mine2._rec.usersRemovedWith, ['bot-2']);
  assert.equal(bare._emoji, '✅');
});

test('remoção que falha não impede a nova reação nem as demais remoções', async () => {
  const falhando = fakeReaction('⚠️', {
    me: true,
    usersRemoveImpl: () => { throw new Error('Unknown Message'); },
    removeImpl: () => { throw new Error('Unknown Message'); },
  });
  const okMine = fakeReaction('🛑', { me: true });
  const message = fakeMessage({ reactions: [falhando, okMine] });

  await assert.doesNotReject(markDone(message, 'bot-1'));
  assert.deepEqual(okMine._rec.usersRemovedWith, ['bot-1']);
  assert.deepEqual(message._rec.reacted, ['✅']);
});

test('markDone tira o desfecho anterior mesmo fora do cache (resolve por emoji)', async () => {
  const warning = fakeReaction('⚠️', { me: true });
  const message = fakeMessage({ reactions: [] }); // cache vazio: reação ainda não chegou
  message.reactions.resolve = (emoji) => (emoji === '⚠️' ? warning : null);
  await markDone(message, 'bot-1');
  assert.deepEqual(warning._rec.usersRemovedWith, ['bot-1']);
  assert.deepEqual(message._rec.reacted, ['✅']);
  assert.equal(message._rec.removeAllCalls, 0);
});

test('reações.remove() (atalho) é usado quando users.remove não existe', async () => {
  const mine = fakeReaction('✅', { me: true });
  delete mine.users; // só o atalho remove() disponível
  const message = fakeMessage({ reactions: [mine] });
  await markError(message, 'bot-1');
  assert.equal(mine._rec.removeCalls, 1);
  assert.deepEqual(message._rec.reacted, ['⚠️']);
});

test('addExpressiveReaction adiciona sem tocar no resto; emoji vazio é ignorado', async () => {
  const message = fakeMessage({ reactions: [fakeReaction('✅', { me: true })] });
  await addExpressiveReaction(message, '🍆');
  assert.deepEqual(message._rec.reacted, ['🍆']);
  await addExpressiveReaction(message, null);
  await addExpressiveReaction(message, '');
  assert.deepEqual(message._rec.reacted, ['🍆']); // nada a mais
});

test('createPlaceholder: reply ⏳ com menções suprimidas; falha no reply cai no canal', async () => {
  const sent = { id: 'ph-1' };
  const viaReply = {
    reply: async (payload) => { viaReply._payload = payload; return sent; },
    channel: { send: async () => { throw new Error('não deve chegar aqui'); } },
  };
  assert.equal(await createPlaceholder(viaReply), sent);
  assert.deepEqual(viaReply._payload, { content: '⏳', allowedMentions: { parse: [] } });

  const viaChannel = { id: 'ph-2' };
  const replyBoom = {
    reply: async () => { throw new Error('Unknown Message'); },
    channel: { send: async (payload) => { replyBoom._payload = payload; return viaChannel; } },
  };
  assert.equal(await createPlaceholder(replyBoom), viaChannel);
  assert.deepEqual(replyBoom._payload, { content: '⏳', allowedMentions: { parse: [] } });
});

test('createPlaceholder envia os components (botão Parar) junto com o ⏳', async () => {
  const row = { type: 1, components: [] };
  const msg = {
    reply: async (payload) => { msg._payload = payload; return { id: 'ph-3' }; },
    channel: { send: async () => { throw new Error('não deve chegar aqui'); } },
  };
  await createPlaceholder(msg, [row]);
  assert.deepEqual(msg._payload, { content: '⏳', allowedMentions: { parse: [] }, components: [row] });
});

test('createPlaceholder/editPlaceholder/discardPlaceholder nunca lançam e respeitam o contrato', async () => {
  assert.equal(await createPlaceholder(null), null);
  const doomed = {
    reply: async () => { throw new Error('Missing Access'); },
    channel: { send: async () => { throw new Error('Missing Access'); } },
  };
  assert.equal(await createPlaceholder(doomed), null);

  const placeholder = {
    edits: [],
    edit: async (payload) => { placeholder.edits.push(payload); },
    delete: async () => { placeholder.deleted = true; },
  };
  assert.equal(await editPlaceholder(placeholder, { content: 'resposta' }), true);
  assert.deepEqual(placeholder.edits, [{ content: 'resposta' }]);
  await discardPlaceholder(placeholder);
  assert.equal(placeholder.deleted, true);

  assert.equal(await editPlaceholder(null, {}), false);
  assert.equal(await editPlaceholder({}, {}), false);
  const broken = { edit: async () => { throw new Error('Unknown Message'); }, delete: async () => { throw new Error('x'); } };
  assert.equal(await editPlaceholder(broken, {}), false);
  await assert.doesNotReject(discardPlaceholder(broken));
  await assert.doesNotReject(discardPlaceholder(null));
});

test('activityStatus: traduz ferramenta em frase humana resumida, sem detalhe técnico', () => {
  assert.equal(activityStatus('procurando na web: "node 24 lts"'), 'Estou procurando na internet sobre “node 24 lts”');
  assert.equal(activityStatus('pesquisando na web: "preço do dólar"'), 'Estou procurando na internet sobre “preço do dólar”');
  assert.equal(activityStatus('pesquisando na web'), 'Estou procurando na internet');
  assert.equal(activityStatus('lendo página: https://www.nodejs.org/docs'), 'Estou lendo nodejs.org');
  assert.equal(activityStatus('lendo página: não é url'), 'Estou lendo uma página da internet');
  assert.equal(activityStatus('executando comando: npm test'), 'Estou executando um comando');
  assert.equal(activityStatus('lendo arquivo: C:/x/a.js'), 'Estou lendo um arquivo');
  assert.equal(activityStatus('editando arquivo: C:/x/a.js'), 'Estou editando um arquivo');
  assert.equal(activityStatus('gerando resposta'), 'Estou escrevendo a resposta');
  assert.equal(activityStatus('lendo mensagens antigas: "deploy"'), 'Estou procurando nas mensagens antigas');
  assert.equal(activityStatus('consultando memória de links: "node"'), 'Estou consultando minha memória de links');
  assert.equal(activityStatus('listando servidores do Discord'), 'Estou olhando os servidores do Discord');
  assert.equal(activityStatus('usando discord/history_list'), 'Estou procurando nas mensagens antigas');
  assert.equal(activityStatus('usando ferramenta web_search'), 'Estou procurando na internet');
  assert.equal(activityStatus('usando ferramenta Glob'), 'Estou usando uma ferramenta');
  assert.equal(activityStatus('ferramenta negada: monitor_command'), 'Uma ferramenta foi negada; estou seguindo sem ela');
  assert.equal(activityStatus('limite de uso: rejected (five_hour)'), 'Encontrei um limite de uso; estou aguardando um pouco');
  assert.equal(activityStatus(''), null);
  assert.equal(activityStatus(null), null);
  assert.equal(activityStatus('   '), null);
});

test('activityStatus: consulta longa é cortada sem vazar pontuação duplicada', () => {
  const long = 'x'.repeat(200);
  const status = activityStatus(`procurando na web: "${long}"`);
  assert.match(status, /^Estou procurando na internet sobre “x+…”$/);
  assert.ok(status.length < 130);
});

test('progressText: ⏳ + status em uma linha, sem reticência duplicada', () => {
  assert.equal(progressText(''), '⏳');
  assert.equal(progressText(null), '⏳');
  assert.equal(progressText('Estou procurando na internet'), '⏳ Estou procurando na internet…');
  assert.equal(progressText('Estou lendo nodejs.org…'), '⏳ Estou lendo nodejs.org…');
  assert.equal(progressText('Estou lendo nodejs.org...'), '⏳ Estou lendo nodejs.org…');
});

test('createProgressReporter: edita o placeholder com o botão Parar e ignora texto repetido', async () => {
  const row = { type: 1, components: [] };
  const edits = [];
  const placeholder = { edit: async (payload) => { edits.push(payload); } };
  const reporter = createProgressReporter(placeholder, { components: [row], minIntervalMs: 0 });
  await reporter.reportActivity('procurando na web: "node 24 lts"');
  await reporter.reportActivity('procurando na web: "node 24 lts"');
  assert.deepEqual(edits, [{ content: '⏳ Estou procurando na internet sobre “node 24 lts”…', allowedMentions: { parse: [] }, components: [row] }]);
  await reporter.reportStatus('Estou analisando a imagem');
  assert.equal(edits.length, 2);
  assert.equal(edits[1].content, '⏳ Estou analisando a imagem…');
});

test('createProgressReporter: rajada dentro do intervalo vira só a última edição no flush', async () => {
  const edits = [];
  let t = 1000;
  const placeholder = { edit: async (payload) => { edits.push(payload); } };
  const reporter = createProgressReporter(placeholder, { minIntervalMs: 60_000, now: () => t });
  await reporter.reportStatus('Estou lendo um arquivo');
  t += 1;
  await reporter.reportStatus('Estou editando um arquivo');
  t += 1;
  await reporter.reportStatus('Estou escrevendo a resposta');
  assert.equal(edits.length, 1);
  await reporter.flush();
  assert.equal(edits.length, 2);
  assert.equal(edits[1].content, '⏳ Estou escrevendo a resposta…');
});

test('createProgressReporter: sem placeholder ou com edição falhando, fica mudo sem lançar', async () => {
  const absent = createProgressReporter(null);
  await assert.doesNotReject(absent.reportStatus('Estou lendo um arquivo'));
  await assert.doesNotReject(absent.reportActivity('gerando resposta'));
  assert.equal(absent.dead, true);

  let calls = 0;
  const broken = { edit: async () => { calls += 1; throw new Error('Unknown Message'); } };
  const reporter = createProgressReporter(broken, { minIntervalMs: 0 });
  await assert.doesNotReject(reporter.reportStatus('Estou lendo um arquivo'));
  assert.equal(reporter.dead, true);
  await reporter.reportStatus('Estou editando um arquivo');
  assert.equal(calls, 1); // aposentou após a 1ª falha: não martela a API
});

test('createProgressReporter stop(): cancela o status agendado (nada vaza após a resposta)', async () => {
  const edits = [];
  let t = 5000;
  const placeholder = { edit: async (payload) => { edits.push(payload); } };
  const reporter = createProgressReporter(placeholder, { minIntervalMs: 60_000, now: () => t });
  await reporter.reportStatus('Estou lendo um arquivo');
  t += 1;
  await reporter.reportStatus('Estou escrevendo a resposta'); // fica agendado
  await reporter.stop();
  assert.equal(reporter.dead, true);
  assert.equal(edits.length, 1);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(edits.length, 1); // o agendado nunca editou a mensagem final
});

test('queuePosition: textos pt-BR curtos por estado', () => {
  assert.equal(queuePosition({ queueSize: 0, batcherSize: 0, isRunning: true }), 'gerando agora');
  assert.equal(queuePosition({ queueSize: 3, batcherSize: 0, isRunning: false }), 'na fila (posição 3)');
  assert.equal(queuePosition({ queueSize: 1, batcherSize: 0, isRunning: false }), 'na fila (posição 1)');
  assert.equal(queuePosition({ queueSize: 0, batcherSize: 2, isRunning: false }), 'aguardando lote fechar');
  assert.equal(queuePosition({ queueSize: 0, batcherSize: 0, isRunning: false }), '');
  assert.equal(queuePosition({}), '');
  assert.equal(queuePosition(), '');
  // rodando tem prioridade sobre fila/lote
  assert.equal(queuePosition({ queueSize: 5, batcherSize: 5, isRunning: true }), 'gerando agora');
  // fila tem prioridade sobre lote fechando
  assert.equal(queuePosition({ queueSize: 2, batcherSize: 5, isRunning: false }), 'na fila (posição 2)');
});

test('activityStatus: raciocínio do modelo vira "Estou pensando"', () => {
  assert.equal(activityStatus('pensando'), 'Estou pensando');
});

test('queueStatus: posição na fila em pt-BR; sem fila é null', () => {
  assert.equal(queueStatus(1), 'Na fila: 1 pedido antes do seu');
  assert.equal(queueStatus(3), 'Na fila: 3 pedidos antes do seu');
  assert.equal(queueStatus(0), null);
  assert.equal(queueStatus(-1), null);
  assert.equal(queueStatus(undefined), null);
});

test('streamingText: prévia + rodapé pequeno; longa é cortada; bloco de código aberto é fechado', () => {
  assert.equal(streamingText('Olá, tudo'), 'Olá, tudo\n-# ⏳ escrevendo…');
  const long = streamingText('a'.repeat(5000));
  assert.ok(long.length <= 2000, `cabe no Discord (${long.length})`);
  assert.match(long, /a…\n-# ⏳ escrevendo…$/);
  assert.equal(streamingText('veja:\n```js\nconst x = 1'), 'veja:\n```js\nconst x = 1\n```\n-# ⏳ escrevendo…');
  assert.equal(streamingText('```js\nx\n```\nfim'), '```js\nx\n```\nfim\n-# ⏳ escrevendo…');
});

test('createProgressReporter reportText: edita com a prévia; status depois volta a ser status', async () => {
  const edits = [];
  const placeholder = { edit: async (payload) => { edits.push(payload.content); } };
  const reporter = createProgressReporter(placeholder, { minIntervalMs: 0 });
  await reporter.reportText('Primeira');
  await reporter.reportText('Primeira parte');
  await reporter.reportText('Primeira parte'); // repetido: não edita
  await reporter.reportText('   '); // vazio: não edita
  await reporter.reportActivity('procurando na web: "x"');
  assert.deepEqual(edits, [
    'Primeira\n-# ⏳ escrevendo…',
    'Primeira parte\n-# ⏳ escrevendo…',
    '⏳ Estou procurando na internet sobre “x”…',
  ]);
});

function fakeTarget() {
  const rec = { replies: [], edits: [], deleted: 0 };
  const placeholder = {
    edit: async (payload) => { rec.edits.push(payload); },
    delete: async () => { rec.deleted += 1; },
  };
  const message = {
    reply: async (payload) => { rec.replies.push(payload); return placeholder; },
    channel: { send: async () => { throw new Error('não deve chegar aqui'); } },
  };
  return { message, placeholder, rec };
}

test('createQueuedPlaceholder: nasce na hora, mostra a posição e entrega o ⏳ na vez', async () => {
  const row = { type: 1, components: [] };
  const { message, placeholder, rec } = fakeTarget();
  const feedback = createQueuedPlaceholder(message, { components: [row] });
  feedback.setAhead(0);
  feedback.setAhead(2);
  feedback.setAhead(2); // igual: não edita
  feedback.setAhead(1);
  await new Promise((resolve) => setTimeout(resolve, 5)); // as edições saem enquanto espera
  const taken = await feedback.take();
  assert.equal(taken.placeholder, placeholder);
  assert.equal(taken.queued, true);
  assert.deepEqual(rec.replies, [{ content: '⏳', allowedMentions: { parse: [] }, components: [row] }]);
  assert.deepEqual(rec.edits.map((e) => e.content), ['⏳ Na fila: 2 pedidos antes do seu…', '⏳ Na fila: 1 pedido antes do seu…']);
  assert.deepEqual(rec.edits[0].components, [row]);
  feedback.setAhead(5); // depois do take: ignorado
  await feedback.discard(); // já entregue: não apaga
  assert.equal(rec.edits.length, 2);
  assert.equal(rec.deleted, 0);
});

test('createQueuedPlaceholder: sem fila não marca queued; discard apaga antes da vez; force apaga depois', async () => {
  const a = fakeTarget();
  const idle = createQueuedPlaceholder(a.message);
  idle.setAhead(0);
  assert.deepEqual(await idle.take(), { placeholder: a.placeholder, queued: false });

  const b = fakeTarget();
  const cancelled = createQueuedPlaceholder(b.message);
  cancelled.setAhead(3);
  await cancelled.discard();
  assert.equal(b.rec.deleted, 1);
  assert.equal(cancelled.taken, true);

  const c = fakeTarget();
  const failed = createQueuedPlaceholder(c.message);
  failed.setAhead(0);
  await failed.take();
  await failed.discard({ force: true });
  assert.equal(c.rec.deleted, 1);

  // Nunca criado (lote sem setAhead) ou reply falhando: take devolve null, nada lança.
  const never = createQueuedPlaceholder(a.message);
  assert.deepEqual(await never.take(), { placeholder: null, queued: false });
  const doomed = createQueuedPlaceholder({ reply: async () => { throw new Error('x'); }, channel: { send: async () => { throw new Error('x'); } } });
  doomed.setAhead(1);
  assert.deepEqual(await doomed.take(), { placeholder: null, queued: true });
  await assert.doesNotReject(doomed.discard({ force: true }));
});

test('createQueuedPlaceholder: take descarta posição ainda não editada (vez chegou antes)', async () => {
  const { message, rec } = fakeTarget();
  const feedback = createQueuedPlaceholder(message);
  feedback.setAhead(0);
  feedback.setAhead(1);
  const taken = await feedback.take(); // mesma volta: a edição pendente não sai
  assert.equal(taken.queued, true);
  assert.equal(rec.edits.length, 0);
});
