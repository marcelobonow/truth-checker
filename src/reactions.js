// Reações expressivas: o bot "participa" da conversa com um emoji na
// mensagem, além do feedback (mensagem ⏳ editada + ✅ de feedback.js).
//   - pedido explícito: "@bot reaja com 🍆" / "reaja com uma berinjela"
//     -> reage na hora, com o emoji literal ou o da palavra;
//   - risada local: "kkkkkk", "😂😂", "engraçado q ele usa emoji" -> 😂,
//     sem chamar modelo (custo zero);
//   - diretiva do modelo: "[reagir: 😂]" / "[reagir: #2 🍆]" no começo da
//     saída (ver prompts.js), inclusive sozinha com NO_REPLY.
// Tudo aqui é texto puro/testável; quem posta é feedback.js
// (addExpressiveReaction), sempre best-effort.

import { normalize } from './heuristic.js';

export const LAUGH_EMOJI = '😂';

const CUSTOM_EMOJI_RE = /<a?:\w+:\d+>/g;
const EMOJI_TEST_RE = /[\p{Extended_Pictographic}\p{Emoji_Presentation}]/u;

// Palavra (já normalizada: minúscula, sem acento) -> emoji, para pedidos
// sem o emoji literal ("reaja com uma berinjela" -> 🍆). Lista curta de
// propósito: o resto o modelo resolve pela diretiva [reagir: ...].
const WORD_EMOJIS = [
  ['berinjela', '🍆'],
  ['banana', '🍌'],
  ['maca', '🍎'],
  ['morango', '🍓'],
  ['uva', '🍇'],
  ['fogo', '🔥'],
  ['joinha', '👍'],
  ['polegar', '👍'],
  ['coracao', '❤️'],
  ['coraçao', '❤️'],
  ['olhos', '👀'],
  ['olho', '👀'],
  ['risada', '😂'],
  ['rir', '😂'],
  ['chorar', '😢'],
  ['triste', '😢'],
  ['merda', '💩'],
  ['cocô', '💩'],
  ['coco', '💩'],
  ['palma', '👏'],
  ['palmas', '👏'],
  ['aplaudir', '👏'],
  ['estrela', '⭐'],
  ['sol', '☀️'],
  ['lua', '🌙'],
  ['cafe', '☕'],
  ['copo', '🥤'],
];

// Primeiro emoji do texto: custom do Discord (<:nome:id>/<a:nome:id>) ou o
// primeiro grapheme Unicode (👍🏽, 🇧🇷, 👨‍👩‍👧 ficam inteiros). O que aparecer
// antes no texto vence. null se não houver emoji nenhum.
export function firstEmojiToken(text) {
  const raw = String(text ?? '');
  if (!raw) return null;
  let best = null;
  for (const match of raw.matchAll(CUSTOM_EMOJI_RE)) {
    best = { emoji: match[0], index: match.index };
    break;
  }
  try {
    const segments = new Intl.Segmenter('pt-BR', { granularity: 'grapheme' }).segment(raw);
    for (const { segment, index } of segments) {
      if (index >= (best?.index ?? Infinity)) break;
      if (EMOJI_TEST_RE.test(segment)) { best = { emoji: segment, index }; break; }
    }
  } catch {
    // Intl.Segmenter indisponível: o custom acima ainda vale.
  }
  return best?.emoji ?? null;
}

// Emoji da primeira palavra conhecida no texto ("uma berinjela" -> 🍆).
export function emojiForWord(text) {
  const normalized = normalize(text);
  if (!normalized) return null;
  const words = new Set(normalized.split(' '));
  for (const [word, emoji] of WORD_EMOJIS) {
    if (words.has(normalize(word))) return emoji;
  }
  return null;
}

// Pedido explícito de reação no texto do autor: "reaja com 😂 essa
// mensagem", "reagir com uma berinjela", "react with 🍆". Passado do
// verbo ("reagiu", "reagindo a isso 😂") não conta como pedido. Devolve o
// emoji (literal do texto depois do verbo, ou o da palavra pedida) ou null.
// Imperativo/presente de "reagir": reaja/reajam (você), reage/reages (tu/ele),
// reagem (eles) e o infinitivo. Passado e gerúndio (reagiu, reagindo) ficam fora.
const REACT_VERB_RE = /\b(?:reagir|reage|reages|reagem|reaja|reajam|rea[cç][aã]o)\b|\breact(?:\s+with)?\b/i;

export function requestedReaction(content) {
  const raw = String(content ?? '');
  const verb = raw.match(REACT_VERB_RE);
  if (!verb) return null;
  const after = raw.slice(verb.index + verb[0].length);
  return firstEmojiToken(after) ?? emojiForWord(after);
}

const LAUGH_RE = /^(?:k+|(?:rs)+|(?:ha)+|(?:hue)+|lol+)$/;
const STRONG_LAUGH_RE = /^(?:k{4,}|(?:rs){2,}|(?:ha){3,}|(?:hue){2,}|hue{2,}|lol+)$/;
const LAUGH_EMOJIS = new Set(['😂', '🤣', '💀', '😆', '😹', '☠️']);

// Mensagem obviamente engraçada/boba o bastante para um 😂 imediato, sem
// modelo: risada sozinha ou forte no texto, só emojis de risada, ou o
// comentário "engraçado..." (sem negação). Pergunta e texto normal não.
export function isLaughyMessage(content) {
  const raw = String(content ?? '').trim();
  if (!raw) return false;
  if (requestedReaction(raw)) return false;
  const stripped = raw.replace(CUSTOM_EMOJI_RE, ' ').replace(/[\p{Extended_Pictographic}\p{Emoji_Presentation}]/gu, ' ');
  const text = normalize(stripped);
  const words = text ? text.split(' ') : [];
  if (words.length === 0) {
    // Só emoji: ri se forem 2+ emojis, todos de risada.
    const tokens = [...raw.matchAll(CUSTOM_EMOJI_RE)].map((m) => m[0]);
    const graphemes = [];
    try {
      for (const { segment } of new Intl.Segmenter('pt-BR', { granularity: 'grapheme' }).segment(raw)) {
        if (EMOJI_TEST_RE.test(segment)) graphemes.push(segment);
      }
    } catch { /* sem Segmenter, só os custom contam */ }
    const all = [...tokens, ...graphemes];
    return all.length >= 2 && all.every((emoji) => LAUGH_EMOJIS.has(emoji) || CUSTOM_EMOJI_RE.test(emoji));
  }
  if (words.length === 1 && LAUGH_RE.test(words[0])) return true;
  if (words.some((word) => STRONG_LAUGH_RE.test(word))) return true;
  if (/\bengracad[oa]\b/.test(text) && !/\bnao\b[^.]{0,20}\bengracad/.test(text) && !/\bsem graca\b/.test(text)) return true;
  return false;
}

// Diretiva "[reagir: ...]" no começo da saída do modelo, nas primeiras
// linhas (como [responder: #n] em bridge.js): "[reagir: 😂]",
// "[reagir: #2 🍆]", "[reagir: berinjela]" (palavra vira emoji). Pode vir
// na mesma linha da diretiva de responder. Devolve { reactTo, emoji, text }
// com a diretiva já removida do texto; sem diretiva, o texto volta intacto.
const REACT_DIRECTIVE_RE = /\[reagir:\s*([^\]]+?)\s*\]/i;
const DIRECTIVE_MAX_LINE = 3;

export function parseReactDirective(text) {
  const source = String(text ?? '');
  const lines = source.split('\n');
  for (let i = 0; i < Math.min(lines.length, DIRECTIVE_MAX_LINE + 1); i++) {
    const match = lines[i].match(REACT_DIRECTIVE_RE);
    if (!match) continue;
    const inner = match[1];
    const reactTo = inner.match(/#(\d+)/)?.[1];
    const emoji = firstEmojiToken(inner) ?? emojiForWord(inner);
    const cleanedLine = lines[i].replace(REACT_DIRECTIVE_RE, '').replace(/^\s+/, '');
    const rest = [cleanedLine, ...lines.slice(i + 1)].join('\n').replace(/^\s+/, '');
    return { reactTo: reactTo ? Number(reactTo) : null, emoji, text: rest };
  }
  return { reactTo: null, emoji: null, text: source };
}
