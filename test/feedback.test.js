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
