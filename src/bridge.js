import * as claude from './claude.js';
import { NO_REPLY } from './prompts.js';
import { parseReactDirective } from './reactions.js';
import { formatImage } from './images.js';
import { formatFile } from './files.js';
import { rewriteLinks } from './links.js';

// Regras de roteamento (ver docs/superpowers/specs, §2 e §3).

// Modo full: só ids de TARGET_USER_IDS (cargo não basta) em servidor de
// FULL_ACCESS_GUILD_IDS. Todo o resto é web.
export function resolveMode({ guildId, authorId }, config) {
  return config.targetUserIds.includes(authorId) && config.fullAccessGuildIds.includes(guildId) ? 'full' : 'web';
}

// Atendido pelo bot: id na whitelist (TARGET_USER_IDS) ou algum cargo em
// TARGET_ROLE_IDS. `roleIds`: cargos do autor no servidor (vazio em DM).
export function isTarget({ authorId, roleIds = [] }, config) {
  return config.targetUserIds.includes(authorId) || roleIds.some((id) => config.targetRoleIds.includes(id));
}

// Por que a mensagem não será analisada (texto para o log), ou null se for.
export function skipReason(meta, config) {
  const { isBot, guildId, channelId, parentChannelId, mentionsBot } = meta;
  const allowedBot = isBot && (config.respondToBotIds ?? []).includes(meta.authorId);
  if (isBot && !allowedBot) return 'autor é bot';
  if (!guildId) return 'fora de servidor (DM)';
  if (
    config.watchChannelIds.length > 0
    && !config.watchChannelIds.includes(channelId)
    && (!parentChannelId || !config.watchChannelIds.includes(parentChannelId))
  ) return 'canal fora de WATCH_CHANNEL_IDS';
  if (allowedBot) return null;
  if (isTarget(meta, config)) return null;
  if (!mentionsBot) return 'usuário fora da whitelist e sem menção ao bot';
  return config.mentionAnyone ? null : 'usuário fora da whitelist (MENTION_ANYONE desligado)';
}

export function shouldHandle(meta, config) {
  return skipReason(meta, config) === null;
}

// A mensagem se dirige explicitamente ao bot: por menção ou por reply a uma
// resposta dele. Usado pelo modo MENTIONS_AND_REPLIES_ONLY.
export function isDirectMessageToBot({ mentionsBot, replyToBot }) {
  return Boolean(mentionsBot || replyToBot);
}

// Texto de verdade na mensagem (conteúdo bruto, com <@id>): menções de
// usuário/cargo/canal sozinhas não contam. Mensagem só com imagem não é
// analisada; "@bot" + imagem passa por outra regra (imagens em index.js).
export function hasText(rawContent) {
  return (rawContent ?? '').replace(/<[@#][!&]?\d+>/g, '').trim().length > 0;
}

// "@Nome" escrito como texto (mensagem copiada/colada ou digitada sem escolher
// no autocomplete): o Discord não registra menção, mas a intenção é a mesma.
// Formatação Markdown antes do @ (por exemplo, "**@Nome**") também conta: é
// comum ao copiar uma mensagem. `names`: nome de usuário e apelido do bot no
// servidor. Texto bruto, onde a menção real aparece como <@id> e não confunde.
export function mentionsByName(rawContent, names) {
  const text = normalizeMentionText(rawContent);
  return names
    .filter(Boolean)
    .map(normalizeMentionText)
    .some((name) => new RegExp(String.raw`(^|[\s\p{P}\p{S}])@${escapeRegExp(name)}(?![\p{L}\p{N}_-])`, 'iu').test(text));
}

// Texto copiado de outros clientes pode trazer zero-width spaces, NBSP ou um
// hífen Unicode que parece o hífen comum. Eles não devem impedir alguém de
// endereçar o bot pelo nome visível.
function normalizeMentionText(value) {
  return (value ?? '')
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
    .replace(/[\u2010-\u2015\u2212]/g, '-');
}

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Sessão por servidor e modo: '<guild>' (full) e '<guild>:web' para whitelist
// e cargos; '<guild>:public' para quem só menciona o bot (MENTION_ANYONE).
// Conversa privada (sem guildId): uma sessão por usuário, 'dm:<userId>'.
export function sessionKey({ guildId, isTarget, mode, userId }) {
  if (!guildId) return `dm:${userId}`;
  if (!isTarget) return `${guildId}:public`;
  return mode === 'full' ? guildId : `${guildId}:web`;
}

// Resposta do "/status": tamanho da sessão atual (mensagens/limite) e
// inatividade, para decidir se vale a pena `/reset` antes de continuar.
// `queued` (opcional): gerações na fila serial, contando a em andamento;
// `waiting` (opcional): lotes ainda na janela de silêncio, antes de entrar na fila.
export function formatStatus(info, { maxMessages, maxContextTokens, queued, waiting, running }, now = Date.now()) {
  let text;
  if (!info) {
    text = 'Online. Nenhuma sessão ativa neste servidor.';
  } else {
    const idleMin = Math.floor((now - info.lastUsed) / 60_000);
    const limit = maxMessages > 0 ? `/${maxMessages}` : '';
    const k = (n) => `${Math.round(n / 1000)}k`;
    const tokens = `${k(info.contextTokens ?? 0)}${maxContextTokens > 0 ? `/${k(maxContextTokens)}` : ''} tokens`;
    text = `Online. Sessão: ${info.messages}${limit} mensagens, ${tokens}, inativa há ${idleMin}min.`;
  }
  if (queued == null) return text;
  const active = running != null ? Math.min(queued, Math.max(1, running)) : 1;
  const fila = queued === 0 ? 'Fila: vazia' : `Fila: ${queued} ${queued === 1 ? 'geração' : 'gerações'} (${active} em andamento)`;
  const espera = waiting > 0 ? `; ${waiting} ${waiting === 1 ? 'lote' : 'lotes'} esperando fechar` : '';
  return `${text} ${fila}${espera}.`;
}

// Contexto do canal: as últimas `channel` mensagens + as últimas `author`
// mensagens de cada pessoa em `authorIds` (quem escreveu e quem foi citado),
// unidas sem duplicar, em ordem cronológica.
// `history` pode vir em qualquer ordem; mensagens vazias e as do próprio lote ficam de fora.
export function selectContext(history, { channel, author, authorId, authorIds = [authorId], excludeIds }) {
  const usable = history
    .filter((m) => m.content.trim() && !excludeIds.includes(m.id))
    .sort((a, b) => a.timestamp - b.timestamp);
  // slice(-0) devolveria o histórico inteiro; limite 0 (ou negativo) = nada dessa fonte.
  const lastOfChannel = channel > 0 ? usable.slice(-channel) : [];
  const lastOfAuthors = author > 0
    ? authorIds.flatMap((id) => usable.filter((m) => m.authorId === id).slice(-author))
    : [];
  const chosen = new Map([...lastOfAuthors, ...lastOfChannel].map((m) => [m.id, m]));
  return [...chosen.values()].sort((a, b) => a.timestamp - b.timestamp);
}

// Cabeçalho de metadados + pessoas citadas + contexto recente (opcional) +
// mensagens do lote (formato descrito no system prompt). `indexed` (lotes da
// whitelist): lista os citados com id e numera o contexto (#n) para o Claude
// poder pedir reply numa mensagem específica.
// Mensagens de contexto mais antigas que isso (em relação à mensagem que
// disparou o lote) ganham um prefixo de hora, para o Claude perceber que
// pode não ser mais a mesma conversa.
const STALE_CONTEXT_MS = 10 * 60_000;

const formatTime = (ts) => {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

// Texto do autor fora da citação que só tem marcação (ex.: "@bot" sozinho em
// reply a uma pergunta). Remove menções reais <@id> e "@Nome" escritos no texto.
function isMentionOnly(content) {
  const rest = String(content ?? '')
    .replace(/<[@#][!&]?\d+>/g, ' ')
    .replace(/(^|[\s(])@[\p{L}\p{N}_.-]+/gu, '$1 ')
    .trim();
  return rest.length === 0;
}

// Reply que só marca o bot (ou só responde ao bot) e não escreve nada fora da
// citação: o pedido é a mensagem citada. Cobre reply à própria mensagem
// (pergunta anterior do autor), à mensagem de outra pessoa ou à do bot.
export function isQuoteRequest(item) {
  if (!item?.quoted?.content?.trim()) return false;
  if (!(item.mentionsBot || item.replyToBot)) return false;
  return isMentionOnly(item.content);
}

// `forceReply` pode sobrescrever o padrão de menção/reply; o modo estrito usa
// esses sinais só como filtro de entrada, sem obrigar uma resposta.
export function buildUserMessage({ guildName, channelName, authorName, items, context = [], mentions = [], indexed = false, referenceTimestamp = Date.now(), userPrompt, forceReply = items.some((i) => i.replyToBot || i.mentionsBot), ephemeralBlocks = [] }) {
  let header = `[discord] servidor: ${guildName} | canal: #${channelName} | autor: ${authorName} | responder: ${forceReply ? 'sempre' : 'se couber'}`;
  if (indexed && mentions.length > 0) {
    header += `\npessoas citadas: ${mentions.map((m) => `${m.name} → <@${m.id}>`).join(', ')}`;
  }
  if (userPrompt) header += `\npreferência personalizada do autor (configurada via /prompt): ${JSON.stringify(userPrompt)}`;
  for (const block of ephemeralBlocks ?? []) {
    const text = String(block ?? '').trim();
    if (text) header += `\n${text}`;
  }
  // o que é do autor: anexos e descrições das imagens entram antes do texto
  const own = items.map((item) => [...(item.files ?? []).map(formatFile), ...(item.images ?? []).map(formatImage), rewriteLinks(item.content)].filter(Boolean).join(' '));
  // citação: do próprio bot (pode ser antiga ou de outra sessão), do próprio
  // autor, ou de outra pessoa. Quando fora da citação só há a marcação, diz
  // explicitamente que o pedido é a mensagem citada.
  const quoteOf = (item) => {
    if (!item.quoted) return '';
    const quoted = rewriteLinks(item.quoted.content);
    const request = isQuoteRequest(item);
    if (item.replyToBot) return `(em resposta à sua mensagem${request ? ', que é o pedido' : ''}: "${quoted}") `;
    if (item.quoted.self) return `(em resposta a uma mensagem sua anterior${request ? ', que é o pedido' : ''}: "${quoted}") `;
    const who = request ? `${item.quoted.author}, cuja mensagem é o pedido` : item.quoted.author;
    return `(em resposta a ${who}: "${quoted}") `;
  };
  const lines = items.map((item, i) => quoteOf(item) + own[i]);
  const body = lines.length === 1 ? lines[0] : lines.map((line, i) => `${i + 1}. ${line}`).join('\n');
  // Lembrete no fim: a sessão é compartilhada e o lote espera alguns segundos,
  // então há mensagens de outras pessoas antes e depois; deixa explícito a
  // quem e a quê responder.
  const lastItem = items.at(-1);
  const lastPreview = isQuoteRequest(lastItem) ? rewriteLinks(lastItem.quoted.content) : own.at(-1);
  const reminder = `>> responda a ${authorName}: só às mensagens novas acima (a última: "${preview(lastPreview)}"). Mensagens de outras pessoas, no contexto ou em rodadas anteriores, são pano de fundo, não o que você responde.`;
  if (context.length === 0) return [header, body, reminder].join('\n');

  const contextLines = context.map((m, i) => {
    const stale = m.timestamp != null && referenceTimestamp - m.timestamp > STALE_CONTEXT_MS;
    const time = stale ? `[${formatTime(m.timestamp)}] ` : '';
    return `- ${time}${indexed ? `#${i + 1} ` : ''}${m.authorName}: ${rewriteLinks(m.content)}`;
  });
  return [header, 'contexto recente do canal (mais antigo primeiro):', ...contextLines, 'mensagens novas:', body, reminder].join('\n');
}

const preview = (text, max = 80) => {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

// "[responder: #n]" no começo de uma das primeiras linhas da resposta: pedido
// de reply na mensagem #n do contexto (1-based). Devolve o índice e o texto
// sem a diretiva e sem o que veio antes dela (alguns modelos anunciam "a
// resposta para postar é:" antes; isso não vai para o Discord).
// "[reagir: ...]" (src/reactions.js) pode vir na mesma linha ou logo depois:
// pedido de reação expressiva, com o índice opcional da mensagem do contexto
// (#n). As duas diretivas são removidas do texto postado.
const DIRECTIVE_RE = /^\s*\[responder:\s*#(\d+)\]\s*\n?/i;
const DIRECTIVE_MAX_LINE = 3; // linhas de preâmbulo toleradas antes da diretiva

export function parseDirective(text, { allowReplyTarget = true } = {}) {
  const lines = text.split('\n');
  for (let i = 0; i < Math.min(lines.length, DIRECTIVE_MAX_LINE + 1); i++) {
    const rest = lines.slice(i).join('\n');
    const m = rest.match(DIRECTIVE_RE);
    if (m) {
      const after = rest.slice(m[0].length).replace(/^\s+/, '');
      const parsed = parseReactDirective(after);
      if (allowReplyTarget) {
        return { replyTo: Number(m[1]), reactTo: parsed.reactTo, reactEmoji: parsed.emoji, text: parsed.text };
      }
      // Não-alvo não pode mandar reply à mensagem #n do contexto: o índice é
      // ignorado, mas a diretiva é removida do texto postado (`parsed` já
      // limpou um [reagir] logo depois dela; aqui cai o resto da linha).
      const cleaned = parsed.text.replace(DIRECTIVE_RE, '').replace(/^\s+/, '');
      return { replyTo: null, reactTo: parsed.reactTo, reactEmoji: parsed.emoji, text: cleaned };
    }
  }
  const parsed = parseReactDirective(text);
  return { replyTo: null, reactTo: parsed.reactTo, reactEmoji: parsed.emoji, text: parsed.text };
}

export function isNoReply(text) {
  return text.trim().replace(/^[`\s]+|[`\s.!]+$/g, '') === NO_REPLY;
}

// Prévia do texto parcial (streaming) que pode ir ao Discord enquanto o modelo
// escreve, ou null enquanto ainda não dá para saber o que mostrar sem vazar o
// protocolo: diretiva [responder: #n]/[reagir: …] chegando aos pedaços
// (colchete aberto sem fechar) ou um NO_REPLY sendo digitado ("NO_", "`NO_REP").
// O texto já sai sem as diretivas completas, como na resposta final.
export function streamingPreview(text, { allowReplyTarget = true } = {}) {
  const raw = String(text ?? '');
  if (!raw.trim()) return null;
  const body = parseDirective(raw, { allowReplyTarget }).text.trim();
  if (!body) return null;
  if (body.startsWith('[') && !body.includes(']')) return null;
  const bare = body.replace(/^[`\s]+/, '').replace(/[`\s.!]+$/, '');
  if (NO_REPLY.startsWith(bare)) return null;
  return body;
}

// Motivo para começar uma sessão nova em vez de retomar (ou null).
export function sessionResetReason(info, { maxMessages, maxContextTokens = 0, idleMs }, now) {
  if (!info) return null;
  if (maxMessages > 0 && info.messages >= maxMessages) return 'mensagens';
  if (maxContextTokens > 0 && (info.contextTokens ?? 0) >= maxContextTokens) return 'tokens';
  if (idleMs > 0 && now - info.lastUsed > idleMs) return 'inatividade';
  return null;
}

// Uma execução do claude na sessão `key`, com retomada; se a sessão salva não
// existir mais, apaga e tenta uma vez do zero. `messageCount` (mensagens do
// lote + contexto) alimenta o reinício automático por volume/inatividade.
// `model` (escolha do usuário, /model) sobrepõe o modelo do config; `effort`
// idem para o esforço (a escolha pode fixar um por modelo; null = sem --effort,
// mesmo com EFFORT do modo setado).
export async function askClaude({ key, mode, prompt, store, config, backend = claude, runner = backend.run, onEvent, messageCount = 0, now = Date.now(), signal, model, effort, ephemeralContext, forkSession = false, ephemeralSession = false, runtimeOverrides = null }) {
  const cwd = mode === 'full' ? config.workDir : config.webDir;
  const isEphemeral = Boolean(ephemeralSession || forkSession);
  const sessionReset = !isEphemeral && config.session ? sessionResetReason(store.info?.(key), config.session, now) : null;
  if (sessionReset) store.clear(key);
  let attempt = 0;
  const run = (sessionId, useFork = false) => {
    const attemptNumber = ++attempt;
    return runner({
      ...backend.buildRequest({
        mode,
        sessionId,
        forkSession: useFork,
        workDir: cwd,
        extraPrompt: config.extraPrompt?.[mode],
        model: model ?? config.model?.[mode],
        effort: effort === undefined ? config.effort?.[mode] : effort,
        maxTurns: config.maxTurns?.[mode],
        runtime: {
          contextTokens: sessionId ? store.info?.(key)?.contextTokens : undefined,
          messages: sessionId ? (store.info?.(key)?.messages ?? 0) : 0,
          messageCount,
          sessionLimits: config.session,
          commandCodeUsage: runtimeOverrides?.commandCodeUsage ?? config.commandCodeUsage ?? null,
          oldMessageTools: runtimeOverrides?.oldMessageTools ?? config.oldMessageTools ?? false,
          mcpUrl: runtimeOverrides?.mcpUrl ?? config.mcpUrl,
          mcpConfigPath: runtimeOverrides?.mcpConfigPath ?? config.mcpConfigPath,
          ephemeralContext,
        },
        prompt,
      }),
      cwd,
      bin: config.bin,
      timeoutMs: config.timeoutMs,
      idleTimeoutMs: config.idleTimeoutMs,
      onEvent: onEvent ? (event) => onEvent(event, { attempt: attemptNumber }) : undefined,
      signal,
    });
  };

  const sessionId = ephemeralSession && !forkSession ? undefined : store.get(key);
  const canFork = Boolean(forkSession && sessionId);
  let result;
  try {
    result = await run(sessionId, canFork);
  } catch (err) {
    if (err.name === 'AbortError' || !sessionId || !backend.isSessionMissing(err)) throw err;
    if (!isEphemeral) store.clear(key);
    result = await run(undefined, false);
  }

  if (result.sessionId && !isEphemeral) {
    store.set(key, result.sessionId);
    store.touch?.(key, messageCount, now, result.contextTokens);
  }
  return { ...result, sessionReset, attemptNumber: attempt };
}

// ---- Feedback imediato: retry com classificação de erro, mensagem amigável ----
// (feature A: adições ao fim do arquivo; buildUserMessage não muda)

export const GENERIC_ERROR_MESSAGE = '⚠️ Deu um erro ao gerar a resposta. Tente de novo em instantes; se persistir, avise um admin.';

export const IDLE_ERROR_MESSAGE = '⚠️ O modelo parou de responder no meio da geração e eu interrompi para não segurar a fila. Tente de novo; se repetir, escolha outro modelo no `/model`.';

export const FREE_LIMIT_ERROR_MESSAGE = '⚠️ Esse modelo atingiu o limite de uso do plano gratuito. Escolha outro modelo no `/model` ou tente novamente mais tarde.';

export const RATE_LIMIT_ERROR_MESSAGE = '⚠️ O provedor do modelo atingiu o limite temporário de uso (rate limit). Tente novamente em instantes ou troque de modelo no `/model`.';

export const AUTH_ERROR_MESSAGE = '⚠️ Falha de autenticação no provedor do modelo. Avise um admin para verificar o login/chave ou escolha outro modelo no `/model`.';

export const MODEL_UNAVAILABLE_ERROR_MESSAGE = '⚠️ O modelo selecionado não está disponível no momento. Escolha outro modelo no `/model`.';

export const TIMEOUT_ERROR_MESSAGE = '⚠️ O modelo demorou tempo demais para responder e a requisição expirou. Tente de novo ou escolha outro modelo no `/model`.';

export const PROVIDER_ERROR_MESSAGE = '⚠️ O provedor do modelo está com falha no momento; tentei algumas vezes e não deu. Tente de novo em instantes ou escolha outro modelo no `/model`.';

const FREE_LIMIT_RE = /provider\.free-limit|free\s+(usage\s+)?limit(\s+reached)?|free[-\s_]?tier\s+limit/i;
const RATE_LIMIT_RE = /rate[-\s_]?limit|too\s+many\s+requests|quota\s+exceeded|usage\s+limit|credit\s+balance|insufficient[_\s]+quota/i;
const AUTH_ERROR_RE = /\bunauthorized\b|invalid\s+api\s+key|authentication\s+failed|not\s+authenticated/i;
const MODEL_UNAVAILABLE_RE = /model\s+not\s+found|unknown\s+model|model\s+[^\n]{0,60}does\s+not\s+exist|modelo\s+n[ãa]o\s+encontrado/i;
const TIMEOUT_ERROR_RE = /excedeu\s+o\s+tempo\s+limite|timed?\s*out|deadline\s+exceeded/i;

function errorText(err) {
  return `${err?.message ?? ''}\n${err?.stderr ?? ''}`;
}

export function isFreeLimitError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.data?.errorName === 'provider.free-limit') return true;
  return FREE_LIMIT_RE.test(errorText(err));
}

function formatRetryAfter(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return null;
  const totalSeconds = Math.ceil(value / 1000);
  if (totalSeconds < 60) return `~${totalSeconds} s`;
  const totalMinutes = Math.ceil(totalSeconds / 60);
  if (totalMinutes < 60) return `~${totalMinutes} min`;
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  return mins > 0 ? `~${hours} h ${mins} min` : `~${hours} h`;
}

// Texto amigável para mostrar ao usuário em qualquer falha de geração. Nunca
// expõe o erro cru (stderr/código do CLI/tokens) ao Discord: classifica a causa
// conhecida em mensagens claras e cai no texto genérico para o restante.
export function formatFriendlyError(err) {
  if (err?.code === 'IDLE_TIMEOUT') return IDLE_ERROR_MESSAGE;
  if (isFreeLimitError(err)) {
    const wait = formatRetryAfter(err?.data?.retryAfterMs);
    return wait
      ? `⚠️ Esse modelo atingiu o limite de uso do plano gratuito (libera em ${wait}). Escolha outro modelo no \`/model\` ou tente novamente depois.`
      : FREE_LIMIT_ERROR_MESSAGE;
  }
  const text = errorText(err);
  const status = numericStatus(err?.data?.status) ?? numericStatus(err?.response?.status) ?? numericStatus(err?.code);
  if (status === 429 || RATE_LIMIT_RE.test(text)) {
    const wait = formatRetryAfter(err?.data?.retryAfterMs);
    return wait
      ? `⚠️ O provedor do modelo atingiu o limite temporário de uso (tente novamente em ${wait}) ou troque de modelo no \`/model\`.`
      : RATE_LIMIT_ERROR_MESSAGE;
  }
  if (status === 401 || status === 403 || AUTH_ERROR_RE.test(text)) return AUTH_ERROR_MESSAGE;
  if (MODEL_UNAVAILABLE_RE.test(text)) return MODEL_UNAVAILABLE_ERROR_MESSAGE;
  if (err?.code === 'PROVIDER_RETRY') return PROVIDER_ERROR_MESSAGE;
  if (TIMEOUT_ERROR_RE.test(text)) return TIMEOUT_ERROR_MESSAGE;
  return GENERIC_ERROR_MESSAGE;
}

const TRANSIENT_HTTP_STATUSES = new Set([408, 409, 425, 429, 500, 502, 503, 504]);
const TRANSIENT_NETWORK_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ECONNREFUSED', 'ENOTFOUND', 'EPIPE']);
// (RegExp via construtor: literal não pode conter quebra de linha.)
const TRANSIENT_TEXT_RE = new RegExp([
  String.raw`time\s?out`, String.raw`timed\s+out`, String.raw`deadline\s+exceeded`,
  String.raw`tempo\s+limite`, String.raw`excedeu\s+o\s+tempo`, String.raw`demorou\s+demais`,
  String.raw`rate[-\s_]?limit`, String.raw`too\s+many\s+requests`, String.raw`limite\s+de\s+requisi`, String.raw`requisi[çc][õo]es\s+excedid`,
  'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ECONNREFUSED', 'ENOTFOUND', 'EPIPE',
  String.raw`socket\s+hang\s+up`, String.raw`fetch\s+failed`, 'getaddrinfo',
  String.raw`network\s+(error|failure|unreachable)`, String.raw`falha\s+de\s+rede`, String.raw`erro\s+de\s+rede`,
  String.raw`connection\s+(reset|refused|closed|error|failed|timed\s+out)`, String.raw`conex[ãa]o\s+(resetada|recusada|fechada|perdida)`,
  String.raw`service\s+unavailable`, String.raw`bad\s+gateway`, String.raw`temporarily\s+unavailable`, String.raw`service\s+temporarily`,
  'overloaded', String.raw`server\s+is\s+(busy|overloaded)`, String.raw`tente\s+de\s+novo\s+em\s+instantes`,
  String.raw`http[^\d]{0,10}(408|409|425|429|500|502|503|504)\b`, String.raw`status\s*(408|409|425|429|500|502|503|504)\b`,
].join('|'), 'i');

const numericStatus = (value) => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
  return null;
};

// Erro vale uma nova tentativa? AbortError NUNCA (cancelamento é decisão, não
// falha). Transitório: status HTTP de retry no `code` numérico ou em
// `response.status`, código de rede transitório no `code` string, ou texto de
// timeout/rate-limit/rede em `message`+`stderr` (o runner do CLI embrulha a
// saída nesses campos).
export function isTransientError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.name === 'AbortError') return false;
  // Modelo que travou sem atividade ou bateu no limite do plano gratuito não
  // ganha nova tentativa: repetir só seguraria a fila sem chance de sucesso.
  // PROVIDER_RETRY: o CLI já repetiu várias vezes antes de desistirmos.
  if (err.code === 'IDLE_TIMEOUT' || err.code === 'PROVIDER_RETRY') return false;
  if (isFreeLimitError(err)) return false;
  const codeStatus = numericStatus(err.code);
  if (codeStatus != null && TRANSIENT_HTTP_STATUSES.has(codeStatus)) return true;
  const responseStatus = numericStatus(err.response?.status);
  if (responseStatus != null && TRANSIENT_HTTP_STATUSES.has(responseStatus)) return true;
  if (typeof err.code === 'string' && TRANSIENT_NETWORK_CODES.has(err.code.toUpperCase())) return true;
  const text = `${err.message ?? ''}\n${err.stderr ?? ''}`;
  return TRANSIENT_TEXT_RE.test(text);
}

function abortError() {
  const err = new Error('operação abortada');
  err.name = 'AbortError';
  return err;
}

const defaultSleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) {
    reject(abortError());
    return;
  }
  const onAbort = () => {
    clearTimeout(timer);
    reject(abortError());
  };
  const timer = setTimeout(() => {
    signal?.removeEventListener?.('abort', onAbort);
    resolve();
  }, ms);
  signal?.addEventListener?.('abort', onAbort, { once: true });
});

// Espera entre tentativas respeitando o signal: já abortado não espera, e
// abortar durante a espera (padrão ou sleep injetado que só resolve) vira
// AbortError em vez de uma nova tentativa.
async function sleepRespectingSignal(ms, signal, sleep) {
  if (signal?.aborted) throw abortError();
  await sleep(ms, signal);
  if (signal?.aborted) throw abortError();
}

// `askClaude` com retry automático em erro transitório (no máximo `maxRetries`
// tentativas extras, com `retryDelayMs` de espera entre elas). AbortError e
// erro permanente propagam na primeira. O resultado e o erro final ganham
// `attempts` = número de chamadas a `askClaude` (a retentativa interna de
// sessão do askClaude conta como parte da mesma tentativa).
export async function askWithRetry({ maxRetries = 1, retryDelayMs = 1500, sleep = defaultSleep, signal, ...params }) {
  let attempts = 0;
  for (;;) {
    attempts += 1;
    try {
      const result = await askClaude({ ...params, signal });
      return { ...result, attempts };
    } catch (err) {
      try { err.attempts = attempts; } catch { /* erro primitivo/congelado: propaga igual */ }
      if (!err || err.name === 'AbortError' || !isTransientError(err) || attempts > maxRetries) throw err;
      try {
        await sleepRespectingSignal(retryDelayMs, signal, sleep);
      } catch (sleepErr) {
        // Cancelado durante a espera: o erro final é o AbortError, com attempts.
        try { sleepErr.attempts = attempts; } catch { /* idem */ }
        throw sleepErr;
      }
    }
  }
}

// Bloco da preferência pessoal do autor para acrescentar ao prompt quando o
// chamador quiser reforçá-la fora do cabeçalho. '' se não houver preferência.
export function userPromptBlock(userPrompt) {
  if (userPrompt == null || String(userPrompt).trim() === '') return '';
  return `[memória do autor — preferência pessoal via /prompt, só para este autor nesta rodada]: ${JSON.stringify(userPrompt)}`;
}
