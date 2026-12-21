// Feedback na conversa (feature A): o bot manda uma mensagem ⏳ (placeholder
// editável) quando o lote entra em geração e edita ESSA mensagem com a
// resposta; enquanto gera, um narrador (createProgressReporter) edita o ⏳
// com frases humanas do que está fazendo, via humanizeActivity sobre a
// atividade que o backend já descreve para o log; na mensagem do usuário
// fica só a reação de desfecho (✅/⚠️/🛑),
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
// resposta como reply normal. Nunca lança. `content` troca o ⏳ puro (ex.:
// já nascer com a posição na fila).
export async function createPlaceholder(message, components, content = FEEDBACK_EMOJIS.placeholder) {
  if (!message) return null;
  const payload = { content, allowedMentions: { parse: [] } };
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

// Narração de progresso no ⏳: o backend já traduz cada evento do stream
// numa frase de log via describeEvent (ex.: procurando na web: "…"). Aqui
// essa frase vira status humano e resumido para a pessoa acompanhar o que
// o bot está fazendo enquanto gera — sem nomes de ferramenta, comandos,
// caminhos de arquivo ou URLs completas (só o domínio, quando ajuda).
function shortDetail(text, max = 80) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!clean || clean === 'undefined' || clean === 'null') return '';
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function siteOf(url) {
  try {
    return new URL(String(url)).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

const MCP_STATUS = {
  history_list: 'Estou procurando nas mensagens antigas',
  history_read: 'Estou lendo mensagens antigas',
  list_servers: 'Estou olhando os servidores do Discord',
  list_channels: 'Estou olhando os canais do Discord',
  memory_links_list: 'Estou consultando minha memória de links',
  memory_links_read: 'Estou consultando minha memória de links',
};

// Traduz a frase de atividade do backend (describeEvent) para o status
// mostrado no ⏳. Entrada desconhecida ou vazia vira null (nada a narrar).
export function activityStatus(activity) {
  const text = String(activity ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  let m;
  if (text === 'gerando resposta') return 'Estou escrevendo a resposta';
  if (text === 'pensando') return 'Estou pensando';
  if (text.startsWith('limite de uso')) return 'Encontrei um limite de uso; estou aguardando um pouco';
  if (text.startsWith('provedor do modelo falhou')) return 'O provedor do modelo falhou; estou tentando de novo';
  if (text.startsWith('ferramenta negada')) return 'Uma ferramenta foi negada; estou seguindo sem ela';
  if ((m = text.match(/^procurando na web:\s*"(.*)"$/)) || (m = text.match(/^pesquisando na web:\s*"(.*)"$/))) {
    const query = shortDetail(m[1]);
    return query ? `Estou procurando na internet sobre “${query}”` : 'Estou procurando na internet';
  }
  if (/^pesquisando na web$/.test(text)) return 'Estou procurando na internet';
  if ((m = text.match(/^lendo página:\s*(.+)$/))) {
    const site = siteOf(m[1]);
    return site ? `Estou lendo ${site}` : 'Estou lendo uma página da internet';
  }
  if (text.startsWith('executando comando')) return 'Estou executando um comando';
  if (text.startsWith('lendo arquivo')) return 'Estou lendo um arquivo';
  if (text.startsWith('editando arquivo')) return 'Estou editando um arquivo';
  if (text.startsWith('consultando memória de links') || text.startsWith('lendo memória de links')) return 'Estou consultando minha memória de links';
  if (/^lendo mensagens antigas/.test(text) || /^procurando nas mensagens antigas/.test(text)) return 'Estou procurando nas mensagens antigas';
  if (text.startsWith('listando servidores')) return 'Estou olhando os servidores do Discord';
  if (text.startsWith('listando canais')) return 'Estou olhando os canais do Discord';
  // Chamada MCP genérica (codex: "usando discord/history_list"; demais
  // backends usam "usando ferramenta X"): o sufixo diz a ferramenta real,
  // o resto não vira status — nada de nome de ferramenta na conversa.
  if ((m = text.match(/^usando (?:ferramenta\s+)?(?:[\w-]+\/)?(\S+)$/))) {
    const tool = m[1].replace(/^mcp__discord__/, '');
    if (MCP_STATUS[tool]) return MCP_STATUS[tool];
    if (tool === 'web_search' || tool === 'WebSearch') return 'Estou procurando na internet';
    if (tool === 'web_fetch' || tool === 'WebFetch') return 'Estou lendo uma página da internet';
  }
  if (text.startsWith('usando ferramenta') || text.startsWith('usando ')) return 'Estou usando uma ferramenta';
  return null;
}

// Texto do ⏳ durante a geração: ampulheta + status em uma linha curta.
export function progressText(status) {
  const clean = String(status ?? '').replace(/\s+/g, ' ').trim().replace(/[….]+$/, '');
  if (!clean) return FEEDBACK_EMOJIS.placeholder;
  const short = clean.length > 180 ? `${clean.slice(0, 179)}…` : clean;
  return `${FEEDBACK_EMOJIS.placeholder} ${short}…`;
}

// Status do ⏳ enquanto o lote espera a vez na fila serial: `ahead` gerações
// na frente (a que está rodando conta). Zero ou inválido: null (sem fila).
export function queueStatus(ahead) {
  const n = Number(ahead);
  if (!Number.isInteger(n) || n <= 0) return null;
  return `Na fila: ${n} ${n === 1 ? 'pedido' : 'pedidos'} antes do seu`;
}

// Prévia da resposta sendo escrita (streaming): o texto parcial, cortado para
// caber numa mensagem do Discord (2000) com folga para o rodapé, e uma linha
// pequena "⏳ escrevendo…" no fim. Bloco de código aberto no corte é fechado
// para o rodapé não cair dentro dele. A resposta final substitui tudo isso.
const STREAM_PREVIEW_MAX = 1_900;
export function streamingText(text) {
  let body = String(text ?? '').trimEnd();
  if (body.length > STREAM_PREVIEW_MAX) body = `${body.slice(0, STREAM_PREVIEW_MAX - 1)}…`;
  if (((body.match(/```/g) ?? []).length % 2) === 1) body += '\n```';
  return `${body}\n-# ${FEEDBACK_EMOJIS.placeholder} escrevendo…`;
}

// Narrador do placeholder: edita o ⏳ com o status atual conforme o bot
// trabalha (reportActivity a partir do describeEvent, reportStatus para
// etapas fora do stream, como analisar uma imagem, reportText para a prévia
// do texto que o modelo está escrevendo), com throttle para não
// martelar a API do Discord em rajadas de eventos, deduplicação de texto
// repetido e serialização das edições. Mantém `components` (botão Parar)
// em toda edição. Best-effort como o resto do arquivo: placeholder
// ausente, edição que falha ou texto repetido nunca lançam — na primeira
// falha o narrador se aposenta em silêncio e a resposta final segue o
// fluxo normal.
export function createProgressReporter(placeholder, { components, minIntervalMs = 1_500, now = Date.now } = {}) {
  let dead = !placeholder || typeof placeholder.edit !== 'function';
  let lastText = '';
  let pendingText = null;
  let lastEditAt = -Infinity; // a 1ª edição sai na hora, sem esperar o intervalo
  let timer = null;
  let chain = Promise.resolve();

  const runEdit = (text) => {
    lastText = text;
    lastEditAt = now();
    chain = chain.then(async () => {
      if (dead) return;
      const payload = { content: text, allowedMentions: { parse: [] } };
      if (components) payload.components = components;
      if (!(await editPlaceholder(placeholder, payload))) dead = true;
    });
    return chain;
  };

  const schedule = () => {
    if (timer || dead || !pendingText) return;
    const wait = Math.max(0, minIntervalMs - (now() - lastEditAt));
    timer = setTimeout(() => {
      timer = null;
      const text = pendingText;
      pendingText = null;
      if (text) void runEdit(text);
    }, wait);
    timer.unref?.();
  };

  // Conteúdo pronto da próxima edição: o mais recente vence (status ou
  // prévia do texto); repetido do que já está na tela é ignorado.
  function report(text) {
    if (dead || !text) return Promise.resolve();
    if (text === lastText || text === pendingText) return chain;
    pendingText = text;
    if (timer) return chain;
    if (now() - lastEditAt >= minIntervalMs) {
      const next = pendingText;
      pendingText = null;
      return runEdit(next);
    }
    schedule();
    return chain;
  }

  const reportStatus = (status) => (status ? report(progressText(status)) : Promise.resolve());

  return {
    reportStatus,
    reportActivity(activity) {
      const status = activityStatus(activity);
      return status ? reportStatus(status) : Promise.resolve();
    },
    // Prévia do texto que o modelo está escrevendo (já sem diretivas; ver
    // streamingPreview em bridge.js). Vazio não edita.
    reportText(text) {
      return String(text ?? '').trim() ? report(streamingText(text)) : Promise.resolve();
    },
    // Encerra a narração: cancela o status agendado e espera qualquer
    // edição em voo terminar. Chamado antes da edição final/apagamento do
    // placeholder para um status atrasado nunca sobrescrever a resposta.
    async stop() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      pendingText = null;
      dead = true;
      await chain;
    },
    // Entrega na hora o status pendente (ex.: fim de uma etapa longa);
    // quem chama no fim da geração não precisa disto — a edição final da
    // resposta substitui o ⏳ de qualquer forma.
    async flush() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (pendingText) {
        const text = pendingText;
        pendingText = null;
        await runEdit(text);
      }
      await chain;
    },
    get dead() { return dead; },
  };
}

// ⏳ antecipado: postado assim que o lote fecha (antes de esperar a vez na
// fila serial), para a pessoa ver na hora que o bot pegou o pedido. Enquanto
// espera, setAhead(n) mostra "Na fila: n pedidos antes do seu" (0 = ⏳ puro);
// as edições são serializadas e deduplicadas. Quando a vez chega, take()
// encerra as atualizações, espera a última edição e entrega o placeholder
// (Message ou null) a quem vai gerar — junto com `queued`, se ele chegou a
// mostrar posição. discard() apaga o ⏳ se ninguém o pegou ainda (lote
// cancelado/descartado antes da vez); discard({ force: true }) apaga mesmo
// depois do take() (quem gerava falhou sem chegar a responder). Best-effort
// como o resto: nunca lança.
export function createQueuedPlaceholder(message, { components } = {}) {
  let created = null; // Promise<Message|null>, criada no primeiro setAhead
  let chain = Promise.resolve();
  let shown = null;
  let queued = false;
  let closed = false;

  const contentFor = (ahead) => {
    const status = queueStatus(ahead);
    return status ? progressText(status) : FEEDBACK_EMOJIS.placeholder;
  };

  return {
    setAhead(ahead) {
      if (closed) return;
      const content = contentFor(ahead);
      if (content !== FEEDBACK_EMOJIS.placeholder) queued = true;
      if (!created) {
        shown = content;
        created = createPlaceholder(message, components, content);
        chain = created.then(() => {});
        return;
      }
      if (content === shown) return;
      shown = content;
      chain = chain.then(async () => {
        if (closed) return;
        const payload = { content, allowedMentions: { parse: [] } };
        if (components) payload.components = components;
        await editPlaceholder(await created, payload);
      });
    },
    async take() {
      closed = true;
      await chain;
      return { placeholder: created ? await created : null, queued };
    },
    async discard({ force = false } = {}) {
      if (closed && !force) return;
      const { placeholder } = await this.take();
      await discardPlaceholder(placeholder);
    },
    get taken() { return closed; },
  };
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
