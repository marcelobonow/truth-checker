import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FEEDBACK_EMOJIS,
  shouldReact,
  reactReceived,
  markWorking,
  markDone,
  markError,
  markCancelled,
  queuePosition,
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

test('FEEDBACK_EMOJIS: mapa exato por estado', () => {
  assert.deepEqual(FEEDBACK_EMOJIS, {
    received: '👀',
    working: '⏳',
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

test('reactReceived e markWorking adicionam 👀 / ⏳', async () => {
  const received = fakeMessage();
  await reactReceived(received);
  assert.deepEqual(received._rec.reacted, ['👀']);

  const working = fakeMessage();
  await markWorking(working);
  assert.deepEqual(working._rec.reacted, ['⏳']);
});

test('react rejeitando (permissão/rate limit/mensagem apagada) não lança em nenhuma transição', async () => {
  const boom = async () => { throw new Error('Missing Permissions'); };
  await assert.doesNotReject(reactReceived(fakeMessage({ reactImpl: boom })));
  await assert.doesNotReject(markWorking(fakeMessage({ reactImpl: boom })));
  await assert.doesNotReject(markDone(fakeMessage({ reactImpl: boom })));
  await assert.doesNotReject(markError(fakeMessage({ reactImpl: boom })));
  await assert.doesNotReject(markCancelled(fakeMessage({ reactImpl: boom })));
  // mensagem nula/estranha também não lança
  await assert.doesNotReject(reactReceived(null));
  await assert.doesNotReject(markDone(undefined));
  await assert.doesNotReject(markError({}));
});

test('markDone remove SÓ as reações do bot (r.me) e adiciona ✅, sem removeAll', async () => {
  const mine1 = fakeReaction('👀', { me: true });
  const theirs = fakeReaction('🔥', { me: false });
  const mine2 = fakeReaction('⏳', { me: true });
  const message = fakeMessage({ reactions: [mine1, theirs, mine2] });

  await markDone(message, 'bot-1');

  assert.deepEqual(message._rec.reacted, ['✅']);
  assert.deepEqual(mine1._rec.usersRemovedWith, ['bot-1']);
  assert.deepEqual(mine2._rec.usersRemovedWith, ['bot-1']);
  assert.deepEqual(theirs._rec.usersRemovedWith, []); // reação de outra pessoa intocada
  assert.equal(theirs._rec.removeCalls, 0);
  assert.equal(message._rec.removeAllCalls, 0); // NUNCA removeAll
});

test('markError e markCancelled trocam pelas suas reações removendo só as do bot', async () => {
  const errMsg = fakeMessage({ reactions: [fakeReaction('👀', { me: true }), fakeReaction('👍', { me: false })] });
  await markError(errMsg, 'bot-1');
  assert.deepEqual(errMsg._rec.reacted, ['⚠️']);
  assert.equal(errMsg._rec.removeAllCalls, 0);

  const cancelMsg = fakeMessage({ reactions: [fakeReaction('⏳', { me: true })] });
  await markCancelled(cancelMsg, 'bot-1');
  assert.deepEqual(cancelMsg._rec.reacted, ['🛑']);
  assert.equal(cancelMsg._rec.removeAllCalls, 0);
});

test('markDone usa client.user.id quando botId é omitido; e aceita cache como array', async () => {
  const mine = fakeReaction('👀', { me: true });
  const message = fakeMessage({ reactions: [mine], clientUserId: 'bot-do-client' });
  await markDone(message); // sem botId
  assert.deepEqual(mine._rec.usersRemovedWith, ['bot-do-client']);
  assert.deepEqual(message._rec.reacted, ['✅']);

  const mine2 = fakeReaction('👀', { me: true });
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
  const falhando = fakeReaction('👀', {
    me: true,
    usersRemoveImpl: () => { throw new Error('Unknown Message'); },
    removeImpl: () => { throw new Error('Unknown Message'); },
  });
  const okMine = fakeReaction('⏳', { me: true });
  const message = fakeMessage({ reactions: [falhando, okMine] });

  await assert.doesNotReject(markDone(message, 'bot-1'));
  assert.deepEqual(okMine._rec.usersRemovedWith, ['bot-1']);
  assert.deepEqual(message._rec.reacted, ['✅']);
});

test('markDone tira o 👀 mesmo quando ele ainda não está no cache (resolve por emoji)', async () => {
  const eyes = fakeReaction('👀', { me: true });
  const message = fakeMessage({ reactions: [] }); // cache vazio: 👀 adicionado há pouco ainda não chegou
  message.reactions.resolve = (emoji) => (emoji === '👀' ? eyes : null);
  await markDone(message, 'bot-1');
  assert.deepEqual(eyes._rec.usersRemovedWith, ['bot-1']);
  assert.deepEqual(message._rec.reacted, ['✅']);
  assert.equal(message._rec.removeAllCalls, 0);
});

test('reações.remove() (atalho) é usado quando users.remove não existe', async () => {
  const mine = fakeReaction('👀', { me: true });
  delete mine.users; // só o atalho remove() disponível
  const message = fakeMessage({ reactions: [mine] });
  await markError(message, 'bot-1');
  assert.equal(mine._rec.removeCalls, 1);
  assert.deepEqual(message._rec.reacted, ['⚠️']);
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
