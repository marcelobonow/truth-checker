import { test } from 'node:test';
import assert from 'node:assert/strict';
import { firstEmojiToken, emojiForWord, requestedReaction, isLaughyMessage, parseReactDirective } from '../src/reactions.js';

test('firstEmojiToken: emoji literal, custom do Discord e compostos sem corte', () => {
  assert.equal(firstEmojiToken('oi 🍆 aqui'), '🍆');
  assert.equal(firstEmojiToken('reaja com <:banana:123456> isso'), '<:banana:123456>');
  assert.equal(firstEmojiToken('👍🏽 beleza'), '👍🏽'); // tom de pele junto, não cortado
  assert.equal(firstEmojiToken('🇧🇷'), '🇧🇷'); // bandeira (par de regionais) inteira
  assert.equal(firstEmojiToken('👨‍👩‍👧 família'), '👨‍👩‍👧'); // sequência ZWJ inteira
  assert.equal(firstEmojiToken('sem emoji'), null);
  assert.equal(firstEmojiToken(''), null);
  assert.equal(firstEmojiToken(null), null);
});

test('emojiForWord: palavra pedida vira emoji (sem acento/caixa)', () => {
  assert.equal(emojiForWord('uma berinjela'), '🍆');
  assert.equal(emojiForWord('CORAÇÃO'), '❤️');
  assert.equal(emojiForWord('nada conhecido aqui'), null);
});

test('requestedReaction: pedido explícito com emoji literal ou palavra', () => {
  assert.equal(requestedReaction('reaja com 🍆 essa mensagem'), '🍆');
  assert.equal(requestedReaction('reaja com uma berinjela'), '🍆');
  assert.equal(requestedReaction('@bot reagir com 😂'), '😂');
  assert.equal(requestedReaction('react with 👍🏽'), '👍🏽');
  assert.equal(requestedReaction('reage com fogo'), '🔥');
});

test('requestedReaction: sem pedido (ou passado do verbo) devolve null', () => {
  assert.equal(requestedReaction('olha essa mensagem 🍆'), null);
  assert.equal(requestedReaction('ele reagiu com 😂 ontem'), null); // "reagiu" não é pedido
  assert.equal(requestedReaction('reagiu a isso'), null);
  assert.equal(requestedReaction(''), null);
  assert.equal(requestedReaction(null), null);
});

test('isLaughyMessage: risada óbvia vira 😂; texto normal/pergunta não', () => {
  assert.equal(isLaughyMessage('kkkkkkk'), true);
  assert.equal(isLaughyMessage('😂😂'), true);
  assert.equal(isLaughyMessage('rsrsrs'), true);
  assert.equal(isLaughyMessage('engraçado que ele usa emoji'), true);
  assert.equal(isLaughyMessage('isso não é engraçado'), false);
  assert.equal(isLaughyMessage('oi, tudo bem?'), false);
  assert.equal(isLaughyMessage('você pode me ajudar com isso?'), false);
  assert.equal(isLaughyMessage('😂'), false); // um emoji só não basta
  assert.equal(isLaughyMessage('🍆'), false);
  assert.equal(isLaughyMessage(''), false);
});

test('isLaughyMessage: pedido explícito não conta como risada (o pedido vence)', () => {
  assert.equal(isLaughyMessage('reaja com 🍆 kkkk'), false);
});

test('parseReactDirective: remove a diretiva do texto e devolve emoji/#n', () => {
  assert.deepEqual(parseReactDirective('[reagir: 😂]\nQue engraçado'), { reactTo: null, emoji: '😂', text: 'Que engraçado' });
  assert.deepEqual(parseReactDirective('[reagir: #2 🍆] texto'), { reactTo: 2, emoji: '🍆', text: 'texto' });
  assert.deepEqual(parseReactDirective('[reagir: berinjela]'), { reactTo: null, emoji: '🍆', text: '' });
  assert.deepEqual(parseReactDirective('[reagir: 😂] NO_REPLY'), { reactTo: null, emoji: '😂', text: 'NO_REPLY' });
  assert.deepEqual(parseReactDirective('só texto'), { reactTo: null, emoji: null, text: 'só texto' });
  // diretiva fora do começo (depois de 3+ linhas) é texto, não diretiva
  assert.deepEqual(
    parseReactDirective('l1\nl2\nl3\nl4\n[reagir: 😂] tarde'),
    { reactTo: null, emoji: null, text: 'l1\nl2\nl3\nl4\n[reagir: 😂] tarde' },
  );
});
