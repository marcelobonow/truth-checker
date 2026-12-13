// Feedback na conversa (feature A): o bot manda uma mensagem ⏳ (placeholder
// editável) quando o lote entra em geração e edita ESSA mensagem com a
// resposta; na mensagem do usuário fica só a reação de desfecho (✅/⚠️/🛑),
// para a pessoa saber que o bot respondeu mesmo sem mensagem nova no canal
// (a resposta editada não gera notificação). Tudo aqui é best-effort: falha
// nunca pode derrubar nem atrasar o processamento do lote — por isso nenhum
// export lança (placeholder que falhou volta null e o envio cai no reply
// normal).
//
// As transições de fim removem SÓ as reações do próprio bot
// (`reactions.cache` com `r.me`) e adicionam a sua; nunca
// `reactions.removeAll()`, que apagaria reações de outras pessoas.
//
// Reação EXPRESSIVA (src/reactions.js: 😂 automático, "reaja com 🍆",
// diretiva [reagir: ...] do modelo) é outra camada: fica AO LADO do ✅. As
// transições ignoram as demais reações do bot — a expressiva anterior fica,
// e nenhuma reação de outra pessoa é tocada.

export const FEEDBACK_EMOJIS = {
  // Mensagem placeholder do bot enquanto gera (editada com a resposta).
  placeholder: '⏳',
  done: '✅',
  error: '⚠️',
  cancelled: '🛑',
};

// Só quem é alvo (whitelist/cargo/DM atendida) ou quem mencionou o bot recebe
// feedback; conversa ambiente de terceiros não ganha placeholder nem reação.
export function shouldReact({ isTarget, mentionsBot } = {}) {
  return Boolean(isTarget || mentionsBot);
}

async function safeReact(message, emoji) {
  try {
    await message?.react(emoji);
  } catch {
    // silêncio proposital: feedback é cosmético, nunca bloqueia o lote
  }
}

// Remove SÓ as reações de desfecho do bot (✅/⚠️/🛑) e adiciona `emoji`.
// A limpeza não depende só do cache local (que pode não ter a reação ainda):
// remove explicitamente os desfechos via reactions.resolve(emoji) e, como
// reforço, as do cache marcadas com `me` que forem de desfecho. Expressiva
// (😂, 🍆...) e reação de outra pessoa nunca são tocadas. Cada remoção é
// isolada: uma que falhar não impede as outras nem a adição final.
async function swapBotReaction(message, emoji, botId) {
  const myId = botId ?? message?.client?.user?.id ?? null;
  const reactions = message?.reactions;
  const removeMine = async (reaction) => {
    if (!reaction) return;
    try {
      if (typeof reaction.users?.remove === 'function' && myId) {
        await reaction.users.remove(myId);
        return;
      }
    } catch { /* tenta o atalho abaixo */ }
    try {
      await reaction.remove();
    } catch { /* best-effort: uma falha não impede as outras */ }
  };
  const outcomes = [FEEDBACK_EMOJIS.done, FEEDBACK_EMOJIS.error, FEEDBACK_EMOJIS.cancelled];
  // Explícito por emoji de desfecho, mesmo fora do cache.
  if (reactions && typeof reactions.resolve === 'function') {
    for (const outcome of outcomes) {
      if (outcome === emoji) continue;
      try {
        await removeMine(reactions.resolve(outcome));
      } catch { /* best-effort */ }
    }
  }
  try {
    const cache = reactions?.cache;
    const all = !cache
      ? []
      : typeof cache.values === 'function'
        ? [...cache.values()]
        : typeof cache[Symbol.iterator] === 'function'
          ? [...cache].map((entry) => (Array.isArray(entry) ? entry[1] : entry))
          : Object.values(cache);
    const outcomeSet = new Set(outcomes);
    for (const reaction of all) {
      if (!reaction?.me) continue;
      if (!outcomeSet.has(reaction.emoji?.name)) continue; // expressiva fica
      await removeMine(reaction);
    }
  } catch {
    // cache ausente/ilegível: a remoção explícita acima já cobriu o desfecho
  }
  await safeReact(message, emoji);
}

// Fim: troca as reações de desfecho do bot pela do lote. `botId` é aceito
// para o chamador explicitar quem é o bot (client.user.id); a remoção usa
// `r.me` do cache, então o id só é usado como fallback quando disponível.
export async function markDone(message, botId) {
  await swapBotReaction(message, FEEDBACK_EMOJIS.done, botId);
}

export async function markError(message, botId) {
  await swapBotReaction(message, FEEDBACK_EMOJIS.error, botId);
}

export async function markCancelled(message, botId) {
  await swapBotReaction(message, FEEDBACK_EMOJIS.cancelled, botId);
}

// Reação expressiva (ver src/reactions.js): adiciona sem tocar nas demais —
// pode coexistir com ✅ na mesma mensagem. Best-effort como todo o arquivo:
// emoji vazio/nulo é ignorado e falha não lança.
export async function addExpressiveReaction(message, emoji) {
  if (!emoji) return;
  await safeReact(message, emoji);
}

// Mensagem ⏳ do bot enquanto gera: reply à mensagem do lote (com fallback
// para o canal se o reply falhar). `components` (ex.: botão Parar) vai junto
// quando informado. Devolve a mensagem criada (para ser editada com a
// resposta) ou null se não conseguiu mandar — nesse caso o chamador envia a
// resposta como reply normal. Nunca lança.
export async function createPlaceholder(message, components) {
  if (!message) return null;
  const payload = { content: FEEDBACK_EMOJIS.placeholder, allowedMentions: { parse: [] } };
  if (components) payload.components = components;
  try {
    return await message.reply(payload);
  } catch {
    try {
      return await message.channel?.send(payload);
    } catch {
      return null;
    }
  }
}

// Edita o placeholder com apayload final da resposta. Devolve true se
// editou; false (sem lançar) se não há placeholder ou a edição falhou —
// aí o chamador cai no envio normal como reply.
export async function editPlaceholder(placeholder, payload) {
  if (!placeholder || typeof placeholder.edit !== 'function') return false;
  try {
    await placeholder.edit(payload);
    return true;
  } catch {
    return false;
  }
}

// Apaga o placeholder (NO_REPLY, cancelamento antes da resposta, cota
// esgotada): a conversa não deve ficar com um ⏳ órfão. Best-effort.
export async function discardPlaceholder(placeholder) {
  try {
    await placeholder?.delete?.();
  } catch { /* best-effort */ }
}

// Texto curto de posição na fila (para logs/avisos):
//  - rodando agora: 'gerando agora'
//  - atrás de `queueSize` gerações na fila serial: 'na fila (posição N)',
//    onde N = queueSize (a geração em andamento é a posição 1 da fila; quem
//    espera atrás dela está, no mínimo, na posição 2 — ver uso no index.js)
//  - ainda na janela de silêncio do batcher (lote não fechou): 'aguardando lote fechar'
//  - caso contrário: '' (nada para dizer)
export function queuePosition({ queueSize = 0, batcherSize = 0, isRunning = false } = {}) {
  if (isRunning) return 'gerando agora';
  if (queueSize > 0) return `na fila (posição ${queueSize})`;
  if (batcherSize > 0) return 'aguardando lote fechar';
  return '';
}
