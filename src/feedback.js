// Feedback imediato na mensagem do usuário (feature A): reações 👀 → ⏳ →
// ✅/⚠️/🛑 e texto curto de posição na fila. Tudo aqui é best-effort: reação
// falhando (sem permissão, mensagem apagada, rate limit) nunca pode derrubar
// nem atrasar o processamento do lote — por isso nenhum export lança.
//
// As transições de fim (done/error/cancelled) removem SÓ as reações do
// próprio bot (`reactions.cache` com `r.me`) e adicionam a sua; nunca
// `reactions.removeAll()`, que apagaria reações de outras pessoas.

export const FEEDBACK_EMOJIS = {
  received: '👀',
  working: '⏳',
  done: '✅',
  error: '⚠️',
  cancelled: '🛑',
};

// Só quem é alvo (whitelist/cargo/DM atendida) ou quem mencionou o bot recebe
// feedback; conversa ambiente de terceiros não ganha reação.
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

// Remove só as reações do bot e adiciona `emoji`. A limpeza não depende só
// do cache local (que pode não ter a reação 👀/⏳ ainda): remove explicitamente
// os emojis de progresso via reactions.resolve(emoji).users.remove(botId) e,
// como reforço, qualquer reação do cache marcada com `me`. Cada remoção é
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
  // Explícito por emoji de progresso (👀/⏳), mesmo fora do cache.
  if (reactions && typeof reactions.resolve === 'function') {
    for (const progress of [FEEDBACK_EMOJIS.received, FEEDBACK_EMOJIS.working]) {
      if (progress === emoji) continue;
      try {
        await removeMine(reactions.resolve(progress));
      } catch { /* best-effort */ }
    }
  }
  try {
    const cache = reactions?.cache;
    const mine = !cache
      ? []
      : typeof cache.values === 'function'
        ? [...cache.values()]
        : typeof cache[Symbol.iterator] === 'function'
          ? [...cache].map((entry) => (Array.isArray(entry) ? entry[1] : entry))
          : Object.values(cache);
    for (const reaction of mine) {
      if (!reaction?.me) continue;
      await removeMine(reaction);
    }
  } catch {
    // cache ausente/ilegível: a remoção explícita acima já cobriu o progresso
  }
  await safeReact(message, emoji);
}

// Chegou e foi aceita para o lote.
export async function reactReceived(message) {
  await safeReact(message, FEEDBACK_EMOJIS.received);
}

// Entrou na geração de verdade (processBatch, logo após lock/antes do modelo).
export async function markWorking(message) {
  await safeReact(message, FEEDBACK_EMOJIS.working);
}

// Fim: troca as reações do bot pela de desfecho. `botId` é aceito para o
// chamador explicitar quem é o bot (client.user.id); a remoção usa `r.me` do
// cache, então o id só é usado como fallback quando disponível.
export async function markDone(message, botId) {
  await swapBotReaction(message, FEEDBACK_EMOJIS.done, botId);
}

export async function markError(message, botId) {
  await swapBotReaction(message, FEEDBACK_EMOJIS.error, botId);
}

export async function markCancelled(message, botId) {
  await swapBotReaction(message, FEEDBACK_EMOJIS.cancelled, botId);
}

// Texto curto para acompanhar a reação enquanto o lote espera:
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
