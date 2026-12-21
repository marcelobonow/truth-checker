import './environment.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ActionRowBuilder, ApplicationCommandOptionType, CheckboxBuilder, Client, Events, GatewayIntentBits, InteractionContextType, Partials, LabelBuilder, MessageFlags, ModalBuilder, Status, TextInputBuilder, TextInputStyle } from 'discord.js';
import { createSessionStore } from './sessions.js';
import { createQueue } from './queue.js';
import { createBatcher } from './batcher.js';
import { createInflight } from './inflight.js';
import { splitMessage } from './split.js';
import { resolveMode, isTarget, skipReason, sessionKey, buildUserMessage, isNoReply, selectContext, parseDirective, sessionResetReason, hasText, mentionsByName, isDirectMessageToBot, isQuoteRequest, streamingPreview } from './bridge.js';
import { selectBackend } from './backend.js';
import { judge, compileDictionary } from './heuristic.js';
import { parseDictionary } from './dicionario.js';
import { fetchUsage, formatUsage, fetchCommandCodeUsage, formatCommandCodeUsage, getCommandCodeUsageCached } from './usage.js';
import { collectImages, analyzeImages } from './images.js';
import { collectFiles, readFiles, rejectedNonImages } from './files.js';
import { createModelStore, DEFAULT_MODEL_CHOICE, normalizeChoices, choiceValue, choiceName, searchChoices } from './models.js';
import { filterByOutputCost, formatAvailableModels, modelsToChoices, quotaPrice } from './model-catalog.js';
import { createUserSettingsStore } from './user-settings.js';
import { createUserPromptStore, MAX_USER_PROMPT_LENGTH } from './user-prompts.js';
import { createUserQuotaStore, estimateCostUsd, readQuotaSettings, USER_TIERS } from './user-quotas.js';
import { createDisabledMonitor, createMonitor } from './monitor.js';
import { createBackendMetricHandler } from './monitor-events.js';
import { logger } from './logger.js';
import { createHistoryScope } from './history.js';
import { startMcpServer } from './mcp-server.js';
import { writeMcpConfig } from './commandcode.js';
import { writeClaudeMcpConfig } from './claude.js';
import { createMemoryStore, selectCaptureWindow, captureMessages as storeCaptureMessages, formatProfileForPrompt, dayKeyOf, analyzeDay } from './memory.js';
import { createMemoryScope } from './memory-scope.js';
import { shouldReact, markDone, markError, markCancelled, queuePosition, addExpressiveReaction, createPlaceholder, editPlaceholder, discardPlaceholder, createProgressReporter, createQueuedPlaceholder } from './feedback.js';
import { requestedReaction, isLaughyMessage, LAUGH_EMOJI } from './reactions.js';
import { quotaEmbed, statusEmbed, metricsEmbed, modelListEmbed, userModelListEmbed, promptListEmbed, helpEmbed, memoriaEmbed, noticeEmbed, serversEmbed, quotaListEmbed, idEmbed, settingsSavedEmbed, memoryUpdatedEmbed, modelConfirmationEmbed, stopButtonsRow, threadButtonsRow, modelSelectMenu, threadNameFor } from './ui.js';
import { askWithRetry, formatFriendlyError, userPromptBlock } from './bridge.js';
import { TARGET_USER_IDS, TARGET_ROLE_IDS, FULL_ACCESS_GUILD_IDS, MENTION_ANYONE, MENTIONS_AND_REPLIES_ONLY, BOT_NAME_ALIASES, JUDGE, CONTEXT, SESSION, RESET_ON_START, IMAGES, FILES, MEMORY, REACTIONS } from './settings.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const env = process.env;
const ADMIN_USER_ID = env.ADMIN_USER_ID?.trim() || null;
const PROMPT_MODAL_ID = 'user-prompt-editor';
const PROMPT_INPUT_ID = 'prompt-text';
const SETTINGS_MODAL_ID = 'user-settings';
const SETTINGS_WAIT_INPUT_ID = 'wait-messages';
const SETTINGS_REACTIONS_INPUT_ID = 'expressive-reactions';
// Intervalo mínimo entre dois avisos de DM para o mesmo usuário free.
const DM_FREE_COOLDOWN_MS = 10 * 60_000;
const DM_FREE_MESSAGE = 'A conversa no privado é exclusiva para usuários **VIP** e **Premium**. Para liberar, adquira um plano ou fale com **tuctuctuc.** no Discord.';

const list = (value) => (value ?? '').split(',').map((s) => s.trim()).filter(Boolean);
function fatal(err) {
  console.error(err.message);
  process.exit(1);
}
function required(name) {
  if (!env[name]) {
    console.error(`Faltou ${name} no .env (veja .env.example)`);
    process.exit(1);
  }
  return env[name];
}

// CLI que gera as respostas (BACKEND no .env) e os modelos do backend ativo
const BACKEND = env.BACKEND?.trim();
if (!BACKEND) fatal('Faltou BACKEND no .env (claude | commandcode | codex | opencode)');
const { backend, settings: { MODEL, EFFORT, WEB_MAX_TURNS, MODEL_CHOICES = [], MODEL_REFRESH_HOURS = 6, MODEL_MAX_OUTPUT_USD = null } } = await selectBackend(BACKEND).catch(fatal);
// Modelos que os usuários podem escolher (/model). O valor da escolha (o que o
// Discord devolve e o banco guarda) é "model" ou "model:effort", permitindo o
// mesmo modelo em esforços diferentes.
// - Backend com listModels (Command Code): a lista vem do CLI ao iniciar e a
//   cada MODEL_REFRESH_HOURS; /model e /model-default usam autocomplete e
//   MODEL_CHOICES vira só a lista de destaques (campo vazio).
// - Demais backends: MODEL_CHOICES é a allowlist, em choices fixas; lista
//   vazia desliga /model, /model-list e /user-model-list (docs/model-selector.md).
const dynamicModels = typeof backend.listModels === 'function';
const featuredChoices = normalizeChoices(MODEL_CHOICES);
let modelChoices = dynamicModels ? [] : featuredChoices;
// Lista dinâmica: um item por modelo ({ id, label, group, efforts }), usada no
// autocomplete do campo "modelo"; o "esforco" sugere os efforts do escolhido.
let availableModels = [];
// Preço de todos os modelos da lista (inclusive os escondidos pelo teto de
// saída), por id em minúsculas: desconto da cota pelo modelo usado.
let modelPrices = new Map();
let entryByValue = new Map(modelChoices.map((entry) => [choiceValue(entry), entry]));
if (entryByValue.size !== modelChoices.length) {
  fatal(new Error('MODEL_CHOICES com valores repetidos (mesmo modelo e esforço)'));
}
if (!dynamicModels && modelChoices.length > 24) {
  fatal(new Error('MODEL_CHOICES com mais de 24 modelos: o Discord aceita 25 choices e um é o "padrão"'));
}
const modelCommandsEnabled = dynamicModels || modelChoices.length > 0;
// Lista dinâmica: entradas do catálogo, com o `nome` dos destaques que existirem.
function setAvailableModels(allModels) {
  modelPrices = new Map(allModels.map((model) => [model.id.toLowerCase(), quotaPrice(model)]).filter(([, price]) => price));
  const models = filterByOutputCost(allModels, MODEL_MAX_OUTPUT_USD);
  availableModels = models;
  const names = new Map(featuredChoices.filter((e) => e.nome).map((e) => [choiceValue(e), e.nome]));
  modelChoices = modelsToChoices(models).map((entry) => ({ ...entry, nome: names.get(choiceValue(entry)) ?? entry.nome }));
  entryByValue = new Map(modelChoices.map((entry) => [choiceValue(entry), entry]));
}
let bin;
try {
  bin = backend.resolveBin(env);
} catch (err) {
  fatal(err);
}

// Instruções extras anexadas ao system prompt, o primeiro que existir:
// prompt.<modo>.<backend>.md (ex.: prompt.web.commandcode.md), prompt.<modo>.md, prompt.md
function loadPrompt(mode) {
  for (const name of [`prompt.${mode}.${backend.name}.md`, `prompt.${mode}.md`, 'prompt.md']) {
    const file = path.join(ROOT, name);
    if (fs.existsSync(file)) return { file: name, text: fs.readFileSync(file, 'utf8') };
  }
  return { file: null, text: '' };
}
const prompts = { web: loadPrompt('web'), full: loadPrompt('full') };
// O modo estrito não usa juiz nem dicionário; fora dele, termos do juiz são
// compilados uma vez na inicialização.
const dictionary = MENTIONS_AND_REPLIES_ONLY ? [] : compileDictionary(parseDictionary());

const config = {
  targetUserIds: TARGET_USER_IDS.map(String),
  targetRoleIds: TARGET_ROLE_IDS.map(String),
  fullAccessGuildIds: FULL_ACCESS_GUILD_IDS.map(String),
  watchChannelIds: list(env.WATCH_CHANNEL_IDS),
  respondToBotIds: list(env.RESPOND_TO_BOT_IDS),
  mentionAnyone: Boolean(MENTION_ANYONE),
  mentionsAndRepliesOnly: Boolean(MENTIONS_AND_REPLIES_ONLY),
  workDir: env.WORK_DIR || ROOT,
  webDir: backend.webDir(ROOT),
  bin,
  timeoutMs: Number(env.CLAUDE_TIMEOUT_MS) || 600_000,
  // Teto SEM atividade do CLI (nenhum evento, delta de texto ou de raciocínio):
  // corta o modelo travado sem esperar o teto absoluto acima. 0 desliga.
  idleTimeoutMs: env.CLAUDE_IDLE_TIMEOUT_MS?.trim() ? Math.max(0, Number(env.CLAUDE_IDLE_TIMEOUT_MS) || 0) : 120_000,
  batchDelayMs: Number(env.BATCH_DELAY_MS) || 2_000,
  maxConcurrency: Math.max(1, Number(env.MAX_CONCURRENT_GENERATIONS) || 3),
  extraPrompt: { web: prompts.web.text, full: prompts.full.text },
  model: { vision: MODEL.vision || undefined },
  effort: { web: EFFORT.web || undefined, full: EFFORT.full || undefined, vision: EFFORT.vision || undefined },
  maxTurns: { web: WEB_MAX_TURNS || undefined },
  judge: MENTIONS_AND_REPLIES_ONLY ? null : (JUDGE || null),
  images: IMAGES,
  files: FILES,
  // imagens baixadas para análise (apagadas depois); é o cwd da chamada de
  // visão, o que limita a ferramenta de leitura a esta pasta
  imagesDir: path.join(ROOT, 'imagens'),
  session: { maxMessages: SESSION.maxMessages, maxContextTokens: SESSION.maxContextTokens, idleMs: SESSION.idleMinutes * 60_000 },
};
// O Discord repete TypingStart a cada ~10 s enquanto a pessoa digita: o prazo
// após "digitando" precisa cobrir esse intervalo, senão o lote fecha no meio.
config.typingDelayMs = Math.max(config.batchDelayMs, 12_000);
const token = required('DISCORD_TOKEN');
fs.mkdirSync(config.webDir, { recursive: true });
if (config.images.max > 0) fs.mkdirSync(config.imagesDir, { recursive: true });
if (config.targetUserIds.length === 0) {
  console.error('Preencha TARGET_USER_IDS em src/users.js (modelo: src/users.example.js)');
  process.exit(1);
}

const store = createSessionStore(path.join(ROOT, 'sessions.json'), { onError: (msg) => logger.warn(msg) });
// Escolhas de modelo por usuário (docs/model-selector.md): SQLite local que NÃO
// entra no RESET_ON_START — preferência, não contexto de conversa.
let modelStore = null;
if (modelCommandsEnabled) {
  try {
    modelStore = createModelStore(path.join(ROOT, 'models.db'), { onError: (msg) => logger.warn(msg) });
  } catch (err) {
    fatal(new Error(`não consegui abrir models.db: ${err.message}`));
  }
}
function applyDefaultModel(entry) {
  for (const mode of ['web', 'full']) {
    config.model[mode] = entry?.model;
    config.effort[mode] = entry?.effort ?? null;
  }
}
// Aplica o padrão global salvo; se ele saiu da lista, troca pelo padrão
// inicial (ou o primeiro da lista) e grava. Roda ao iniciar e a cada
// atualização da lista dinâmica.
function ensureDefaultModel({ exitOnError = false } = {}) {
  if (!modelStore || modelChoices.length === 0) return;
  const savedDefault = modelStore.getDefault(backend.name);
  let entry = entryByValue.get(savedDefault);
  if (!entry) {
    // Migração inicial preserva o antigo padrão; depois, só o banco decide.
    const initialChoice = backend.name === 'commandcode'
      ? 'deepseek/deepseek-v4.1-flash:low'
      : backend.name === 'opencode'
        ? 'opencode/big-pickle'
        : 'sonnet';
    entry = entryByValue.get(initialChoice) ?? featuredChoices.map((e) => entryByValue.get(choiceValue(e))).find(Boolean) ?? modelChoices[0];
    if (!modelStore.setDefault(backend.name, choiceValue(entry))) {
      const err = new Error('não consegui salvar o modelo padrão em models.db');
      if (exitOnError) fatal(err);
      logger.warn(err.message);
    }
    if (savedDefault) logger.warn({ escolha: savedDefault, modelo: choiceName(entry) }, 'padrão fora da lista atual: substituído');
  }
  applyDefaultModel(entry);
}
// Lista dinâmica: consulta o CLI; se falhar, mantém a lista anterior (a da
// memória ou, ao iniciar, a última salva no models.db).
async function refreshModels() {
  try {
    const { models, catalogFound } = await backend.listModels({ bin });
    if (!catalogFound) logger.warn('catálogo de modelos do Command Code não encontrado: modelos sem esforço ajustável');
    setAvailableModels(models);
    modelStore.setAvailable(backend.name, models);
    logger.info(`lista de modelos atualizada: ${availableModels.length} de ${models.length} modelos (teto de saída: ${MODEL_MAX_OUTPUT_USD ?? 'nenhum'}), ${modelChoices.length} escolhas`);
  } catch (err) {
    logger.warn(`não consegui atualizar a lista de modelos (${err.message}); mantendo a anterior (${modelChoices.length} escolhas)`);
  }
  ensureDefaultModel();
}
if (dynamicModels && modelStore) {
  const saved = modelStore.getAvailable(backend.name);
  if (saved) setAvailableModels(saved);
  await refreshModels();
  if (MODEL_REFRESH_HOURS > 0) setInterval(refreshModels, MODEL_REFRESH_HOURS * 3_600_000).unref?.();
} else {
  ensureDefaultModel({ exitOnError: true });
}
let userPromptStore;
try {
  userPromptStore = createUserPromptStore(path.join(ROOT, 'user-prompts.db'), { onError: (msg) => logger.warn(msg) });
} catch (err) {
  fatal(new Error(`não consegui abrir user-prompts.db: ${err.message}`));
}
let userSettingsStore;
try {
  userSettingsStore = createUserSettingsStore(path.join(ROOT, 'user-settings.db'), { onError: (msg) => logger.warn(msg) });
} catch (err) {
  fatal(new Error(`não consegui abrir user-settings.db: ${err.message}`));
}
let quotaSettings;
let userQuotaStore;
try {
  quotaSettings = readQuotaSettings(env);
  userQuotaStore = createUserQuotaStore(path.join(ROOT, 'user-quotas.db'), quotaSettings.limits);
} catch (err) {
  fatal(new Error(`não consegui iniciar o controle de cotas: ${err.message}`));
}
// Memórias por pessoa + links do servidor (memory.db): ver captureForMemory/processBatch.
let memoryStore = null;
if (MEMORY.enabled) {
  try {
    memoryStore = createMemoryStore(path.join(ROOT, 'memory.db'), { onError: (msg) => logger.warn(msg) });
  } catch (err) {
    logger.warn(`não consegui abrir memory.db; memórias desativadas: ${err.message}`);
  }
}
// Servidor MCP de mensagens antigas + memória de links (modo web, três backends): ver processBatch.
let mcpServer = null;
try {
  mcpServer = await startMcpServer({ onError: (m) => logger.warn(m) });
} catch (err) {
  logger.warn(`servidor MCP do Discord não iniciou (${err.message}); o modo web segue sem mensagens antigas`);
}
if (!mcpServer && backend.name === 'commandcode') writeMcpConfig(config.webDir, null);
config.oldMessageTools = mcpServer !== null;
if (RESET_ON_START) {
  const n = store.clearAll();
  if (n > 0) logger.info(`sessões anteriores apagadas ao iniciar (${n})`);
}
const queue = createQueue({ maxConcurrency: config.maxConcurrency });
// Chaves de sessão com geração primária em andamento: se outro usuário mandar
// prompt ao mesmo tempo no mesmo canal, roda em paralelo via fork/efêmera sem
// travar na fila e sem corromper a sessão principal.
const activeSessionKeys = new Set();
// Pré-aquecimento em background do processo ACP e do cache de uso (elimina cold start da 1ª msg).
if (typeof backend.warmup === 'function') {
  void backend.warmup({ bin: config.bin, cwd: config.webDir, mode: 'web', extraPrompt: config.extraPrompt.web })
    .catch((err) => logger.warn(`pré-aquecimento ACP falhou (${err.message}); seguirá sob demanda`));
}
if (backend.name === 'commandcode') {
  getCommandCodeUsageCached({ onError: (err) => logger.warn(`não consegui consultar o uso do Command Code (${err.message})`) });
}
const inflight = createInflight();
// Chaves com cancelamento pedido pelo usuário ainda na janela do batcher:
// quando o lote fechar, é descartado em vez de gerar (ver onFlush abaixo).
const cancelledKeys = new Set();
// "digitando" desde a chegada (janela do lote), por chave canal:autor.
const batchTyping = new Map();
// Teto do "digitando" da espera do lote: o lote fecha bem antes disso; se
// passar, algo não chamou stopBatchTyping e o indicador ficaria eterno.
const BATCH_TYPING_MAX_MS = 5 * 60_000;
function startBatchTyping(key, channel) {
  if (batchTyping.has(key) || !channel) return;
  const startedAt = Date.now();
  const tick = () => {
    if (Date.now() - startedAt > BATCH_TYPING_MAX_MS) {
      logger.warn({ chave: key }, 'digitando do lote passou do teto sem o lote fechar: parando');
      stopBatchTyping(key);
      return;
    }
    channel.sendTyping().catch(() => {});
  };
  tick();
  const timer = setInterval(tick, 8_000);
  batchTyping.set(key, timer);
}
function stopBatchTyping(key) {
  const timer = batchTyping.get(key);
  if (timer) { clearInterval(timer); batchTyping.delete(key); }
}
// Cada sessão é compartilhada no servidor, mas o contexto é do canal. O
// marcador, portanto, precisa ser por sessão e canal: uma conversa em outro
// canal não pode fazer o bot achar que já viu as mensagens deste aqui.
const sentUpTo = new Map();
const contextMarkerKey = (session, channelId) => `${session}\u0000${channelId}`;
const clearContextMarkers = (session) => {
  for (const marker of sentUpTo.keys()) {
    if (marker.startsWith(`${session}\u0000`)) sentUpTo.delete(marker);
  }
};
const batcher = createBatcher({
  delayMs: config.batchDelayMs,
  onFlush: (key, items) => {
    stopBatchTyping(key);
    if (cancelledKeys.delete(key)) {
      logger.info({ canal: whereOf(items.at(-1).message) }, 'lote descartado por cancelamento do usuário');
      for (const item of items) void markCancelled(item.message, client.user?.id);
      return;
    }
    const run = inflight.start(key, items, {
      messageIds: items.map((i) => i.message.id),
      authorId: items[0].message.author.id,
      channelId: items[0].message.channelId,
      guildId: items[0].message.guildId,
    });
    // ⏳ na hora em que o lote fecha, antes de anexos e da vez na fila, para
    // quem vai receber resposta certa (menção/reply ao bot, ou alvo quando o
    // juiz local está desligado). Alvo sem menção com juiz ligado continua
    // ganhando o ⏳ só depois do juiz, para não piscar em toda conversa.
    const lastItem = items.at(-1);
    const forced = items.some((i) => i.replyToBot || i.mentionsBot);
    const feedback = shouldReact({ isTarget: lastItem.target, mentionsBot: forced }) && (forced || !config.judge)
      ? createQueuedPlaceholder(lastItem.message, { components: [stopButtonsRow()] })
      : null;
    feedback?.setAhead(0);
    // Cancelado antes da vez (Parar, /parar, mensagem nova do autor): o ⏳
    // sai na hora; depois que a geração pega o ⏳, quem cuida é o processBatch.
    run.signal.addEventListener('abort', () => void feedback?.discard(), { once: true });
    Promise.all(items.map((item) => item.ready))
      .then(() => {
        const last = lastItem.message;
        logger.info({ canal: whereOf(last), autor: displayName(last), naFila: queue.size() }, 'lote pronto: entrando na fila de respostas');
        return queue.add(() => processBatch(items, run, feedback), { onAhead: (ahead) => feedback?.setAhead(ahead) });
      })
      .catch((err) => {
        // Anexos que falharam ou processBatch que lançou antes de responder
        // (o caminho da geração trata os próprios erros e não chega aqui).
        logger.error({ err }, 'erro ao preparar ou processar o lote');
        void feedback?.discard({ force: true });
      })
      .finally(() => inflight.finish(key, run));
  },
  onError: (err) => logger.error({ err }, 'erro no lote'),
});

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildMessageTyping, GatewayIntentBits.DirectMessages, GatewayIntentBits.DirectMessageTyping],
  // Canais de DM chegam parciais: sem isto o discord.js descarta as mensagens privadas.
  partials: [Partials.Channel],
});

let monitor;
try {
  monitor = createMonitor(path.join(ROOT, 'monitor.db'), { onError: (message) => logger.warn(message) });
} catch (err) {
  logger.warn(`não consegui abrir monitor.db; métricas desativadas: ${err.message}`);
  monitor = createDisabledMonitor();
}
let gatewayWasReady = false;
let shuttingDown = false;

function sampleConnection() {
  if (!monitor.enabled) return;
  const shards = [...client.ws.shards.values()];
  const connected = shards.length > 0 && shards.every((shard) => shard.status === Status.Ready);
  const heartbeatsValid = connected && shards.every((shard) => shard.ping >= 0 && shard.lastPingTimestamp >= 0);
  monitor.sampleConnection({
    sampledAt: Date.now(),
    connected,
    pingMs: heartbeatsValid ? shards.reduce((sum, shard) => sum + shard.ping, 0) / shards.length : null,
    heartbeatAt: heartbeatsValid ? Math.min(...shards.map((shard) => shard.lastPingTimestamp)) : null,
  });
  refreshConnectionEpisode(shards, Date.now());
  if (gatewayWasReady && !shuttingDown) {
    for (const shard of shards) {
      if (shard.status !== Status.Ready) monitor.openOutage({ shardId: shard.id, cause: 'sample_disconnected' });
    }
  }
}

function refreshConnectionEpisode(shards = [...client.ws.shards.values()], observedAt = Date.now()) {
  if (!gatewayWasReady || shuttingDown) return;
  const connected = shards.length > 0 && shards.every((shard) => shard.status === Status.Ready);
  if (connected) monitor.finishConnectionEpisode({ endedAt: observedAt, reason: 'gateway_ready' });
  else if (!monitor.startConnectionEpisode({ startedAt: observedAt, cause: 'gateway_unavailable' })) {
    monitor.advanceConnectionEpisode({ observedAt });
  }
}

const monitorSampler = setInterval(sampleConnection, 30_000);
monitorSampler.unref?.();
sampleConnection();

// Limpeza dos dados brutos do monitor além da retenção (2 semanas; ver
// MONITOR_RETENTION_MS em monitor.js). Roda na subida — é o que corta o
// acúmulo histórico de uma vez — e depois a cada 24h.
function pruneMonitor() {
  const result = monitor.pruneOld();
  if (result?.total > 0) {
    logger.info({ removidos: result.removed, total: result.total }, 'monitor.db: dados brutos antigos removidos');
  }
}
pruneMonitor();
const monitorPruner = setInterval(pruneMonitor, 24 * 60 * 60 * 1000);
monitorPruner.unref?.();

// Destilação diária das memórias (23h America/Sao_Paulo por padrão): modelo
// barato resume o dia de cada pessoa num perfil curto. Manual via /memoria atualizar.
let lastMemoryAnalysisDay = null;
const memoryTimer = setInterval(async () => {
  if (!memoryStore || shuttingDown) return;
  try {
    const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Sao_Paulo', hour: '2-digit', hourCycle: 'h23' }).format(new Date()));
    const today = dayKeyOf(Date.now());
    if (hour >= MEMORY.analyzeHourLocal && lastMemoryAnalysisDay !== today) {
      lastMemoryAnalysisDay = today;
      const result = await queue.add(() => runMemoryAnalysis(today));
      logger.info({ dia: today, ...result }, 'análise diária de memória concluída');
    }
  } catch (err) {
    logger.warn({ err }, 'falha no timer de memória');
  }
}, 60_000);
memoryTimer.unref?.();

client.on('shardReconnecting', (shardId) => {
  if (gatewayWasReady && !shuttingDown) monitor.openOutage({ shardId, cause: 'reconnecting' });
  refreshConnectionEpisode();
});
client.on('shardDisconnect', (_closeEvent, shardId) => {
  if (gatewayWasReady && !shuttingDown) monitor.openOutage({ shardId, cause: 'disconnect' });
  refreshConnectionEpisode();
});
client.on('shardReady', (shardId) => {
  monitor.closeOutage({ shardId, reason: 'ready' });
  refreshConnectionEpisode();
});
client.on('shardResume', (shardId) => {
  monitor.closeOutage({ shardId, reason: 'resume' });
  refreshConnectionEpisode();
});

// Comandos que também funcionam na conversa privada com o bot.
const GUILD_AND_DM = [InteractionContextType.Guild, InteractionContextType.BotDM];

// Registro global: mudanças podem levar até ~1h para aparecer no autocomplete.
const COMMANDS = [
  { name: 'tuc-help', description: 'Lista todos os comandos do bot', contexts: GUILD_AND_DM },
  { name: 'servidores', description: 'Admin: mostra os servidores em que o bot está', contexts: [InteractionContextType.Guild] },
  {
    name: 'sair',
    description: 'Admin: remove o bot de um servidor',
    contexts: [InteractionContextType.Guild],
    options: [{
      type: ApplicationCommandOptionType.String,
      name: 'servidor',
      description: 'Servidor de onde o bot deve sair (busque pelo nome ou ID)',
      required: true,
      autocomplete: true,
    }],
  },
  { name: 'reset', description: 'Reinicia a sessão do bot neste servidor (ou da conversa privada)', contexts: GUILD_AND_DM },
  {
    name: 'parar',
    description: 'Cancela sua geração em andamento ou na fila neste canal',
    contexts: GUILD_AND_DM,
    options: [{
      type: ApplicationCommandOptionType.User, name: 'usuario', description: 'Admin: cancela a geração desta pessoa neste canal', required: false,
    }],
  },
  {
    name: 'memoria',
    description: 'Vê, apaga ou atualiza o que o bot lembra de você',
    contexts: GUILD_AND_DM,
    options: [
      {
        type: ApplicationCommandOptionType.Subcommand, name: 'ver', description: 'Mostra seu perfil lembrado (admin: o da pessoa marcada)',
        options: [{ type: ApplicationCommandOptionType.User, name: 'usuario', description: 'Admin: pessoa cuja memória mostrar', required: false }],
      },
      { type: ApplicationCommandOptionType.Subcommand, name: 'apagar', description: 'Apaga seu perfil lembrado, capturas e links seus' },
      { type: ApplicationCommandOptionType.Subcommand, name: 'esquecer-usuario', description: 'Admin: apaga a memória desta pessoa', options: [{ type: ApplicationCommandOptionType.User, name: 'usuario', description: 'Pessoa a esquecer', required: true }] },
      { type: ApplicationCommandOptionType.Subcommand, name: 'listar', description: 'Admin: lista quem tem perfil lembrado' },
      {
        type: ApplicationCommandOptionType.Subcommand, name: 'atualizar', description: 'Admin: roda a análise de memória de um dia',
        options: [{ type: ApplicationCommandOptionType.String, name: 'dia', description: 'Dia YYYY-MM-DD (vazio = hoje)', required: false }],
      },
    ],
  },
  { name: 'status', description: 'Admin: mostra o uso do plano, a sessão e a fila de gerações', contexts: [InteractionContextType.Guild] },
  { name: 'quota', description: 'Mostra sua categoria, o uso no mês e o saldo da sua cota', contexts: GUILD_AND_DM },
  { name: 'metrics', description: 'Mostra desconexões e uso de tokens da última semana', contexts: [InteractionContextType.Guild] },
  {
    name: 'id',
    description: 'Mostra o ID de um usuário ou cargo',
    contexts: [InteractionContextType.Guild],
    options: [
      { type: ApplicationCommandOptionType.User, name: 'usuario', description: 'Usuário para consultar', required: false },
      { type: ApplicationCommandOptionType.Role, name: 'cargo', description: 'Cargo para consultar', required: false },
    ],
  },
  ...(modelCommandsEnabled ? [
    {
      name: 'model',
      description: 'Escolhe o modelo que o bot usa com você (ou volta ao padrão)',
      contexts: GUILD_AND_DM,
      options: [{
        type: ApplicationCommandOptionType.String,
        name: 'modelo',
        description: 'Modelo da lista, ou "padrão" para voltar ao modelo configurado',
        required: true,
        ...(dynamicModels ? { autocomplete: true } : {
          choices: [
            { name: `${DEFAULT_MODEL_CHOICE} (usa o modelo padrão global)`, value: DEFAULT_MODEL_CHOICE },
            ...modelChoices.map((entry) => ({ name: choiceName(entry), value: choiceValue(entry) })),
          ],
        }),
      }, ...(dynamicModels ? [{
        type: ApplicationCommandOptionType.String,
        name: 'esforco',
        description: 'Esforço aceito pelo modelo escolhido (vazio = padrão do modelo)',
        required: false,
        autocomplete: true,
      }] : []),],
    },
    { name: 'model-list', description: 'Mostra todos os modelos que você pode escolher no /model', contexts: GUILD_AND_DM },
    { name: 'user-model-list', description: 'Lista quem escolheu um modelo diferente do padrão', contexts: [InteractionContextType.Guild] },
    {
      name: 'model-default',
      description: 'Admin: altera o modelo padrão global em todos os servidores',
      contexts: [InteractionContextType.Guild],
      options: [{
        type: ApplicationCommandOptionType.String,
        name: 'modelo',
        description: 'Modelo que passa a ser o padrão global',
        required: true,
        ...(dynamicModels ? { autocomplete: true } : {
          choices: modelChoices.map((entry) => ({ name: choiceName(entry), value: choiceValue(entry) })),
        }),
      }, ...(dynamicModels ? [{
        type: ApplicationCommandOptionType.String,
        name: 'esforco',
        description: 'Esforço aceito pelo modelo escolhido (vazio = padrão do modelo)',
        required: false,
        autocomplete: true,
      }] : []),],
    },
  ] : []),
  {
    name: 'prompt',
    description: 'Abre o editor do seu prompt personalizado',
    contexts: GUILD_AND_DM,
  },
  { name: 'settings', description: 'Mostra e altera suas configurações do bot', contexts: GUILD_AND_DM },
  { name: 'prompt-list', description: 'Mostra os prompts personalizados completos', contexts: [InteractionContextType.Guild] },
  {
    name: 'status-list',
    description: 'Admin: consulta a cota de um usuário ou lista os 20 maiores consumos do mês',
    contexts: [InteractionContextType.Guild],
    options: [{ type: ApplicationCommandOptionType.User, name: 'usuario', description: 'Usuário a consultar' }],
  },
  {
    name: 'uso-set',
    description: 'Admin: define o uso do mês (US$) de um usuário ou de todos (ex.: 0 para zerar)',
    contexts: [InteractionContextType.Guild],
    options: [
      { type: ApplicationCommandOptionType.Number, name: 'valor', description: 'Uso do mês em US$ (0 zera)', required: true, min_value: 0 },
      { type: ApplicationCommandOptionType.User, name: 'usuario', description: 'Usuário a alterar (vazio = todos os usuários cadastrados)' },
    ],
  },
  {
    name: 'status-set',
    description: 'Admin: altera a categoria de cota de um usuário',
    contexts: [InteractionContextType.Guild],
    options: [
      { type: ApplicationCommandOptionType.User, name: 'usuario', description: 'Usuário que terá a categoria alterada', required: true },
      {
        type: ApplicationCommandOptionType.String,
        name: 'categoria',
        description: 'Nova categoria de cota',
        required: true,
        choices: USER_TIERS.map((tier) => ({ name: tier, value: tier })),
      },
    ],
  },
];

client.once(Events.ClientReady, async (c) => {
  gatewayWasReady = true;
  for (const shard of client.ws.shards.values()) monitor.closeOutage({ shardId: shard.id, reason: 'ready' });
  sampleConnection();
  c.user.setPresence({ status: 'online' });
  logger.info(`conectado como ${c.user.tag}`);
  try {
    await c.application.commands.set(COMMANDS);
    logger.info(`slash commands registrados: ${COMMANDS.map((cmd) => `/${cmd.name}`).join(', ')}`);
  } catch (err) {
    logger.error({ err }, 'falha ao registrar slash commands');
  }
  logger.info({
    backend: backend.name,
    bin: config.bin,
    usuarios: config.targetUserIds,
    cargos: config.targetRoleIds,
    acessoTotal: config.fullAccessGuildIds,
    canais: config.watchChannelIds.length ? config.watchChannelIds : 'todos',
    mencaoDeQualquerUm: config.mentionAnyone,
    soMencoesEReplies: config.mentionsAndRepliesOnly,
    workDir: config.workDir,
    loteMs: config.batchDelayMs,
    promptExtra: { web: prompts.web.file, full: prompts.full.file },
    modelo: config.model,
    esforco: config.effort,
    juiz: config.judge ? { ...config.judge, termos: dictionary.length } : null,
    imagens: config.images.max > 0 ? { ...config.images, modelo: config.model.vision ?? config.model.web ?? 'padrão do CLI' } : null,
    arquivos: config.files.max > 0 ? config.files : null,
    webMaxTurns: WEB_MAX_TURNS,
    sessao: SESSION,
  }, 'configuração');
});

// Modelo com preço zero de entrada e saída na lista do CLI.
function isFreeModel(model) {
  const price = model ? modelPrices.get(model.toLowerCase()) : null;
  return Boolean(price) && price.input === 0 && price.output === 0;
}

// Pode conversar com o bot no privado: admin ou categoria paga (VIP/Premium).
function canUseDm(userId) {
  return userId === ADMIN_USER_ID || userQuotaStore.inspect(userId).tier !== 'free';
}
// Permissão de uso: no servidor, whitelist (id ou cargo); no privado, categoria paga.
function canUse(interaction) {
  return interaction.guildId
    ? isTarget({ authorId: interaction.user.id, roleIds: roleIds(interaction.member) }, config)
    : canUseDm(interaction.user.id);
}

// Modal do /settings: uma opção por campo, já com o valor atual.
function settingsModal(userId) {
  const { waitMessages, expressiveReactions } = userSettingsStore.get(userId);
  return new ModalBuilder()
    .setCustomId(SETTINGS_MODAL_ID)
    .setTitle('Suas configurações')
    .addLabelComponents(new LabelBuilder()
      .setLabel('Esperar mais mensagens antes de responder')
      .setDescription(`Marcado: espera ${config.batchDelayMs / 1000}s sem mensagens novas suas e responde todas juntas.`)
      .setCheckboxComponent(new CheckboxBuilder().setCustomId(SETTINGS_WAIT_INPUT_ID).setDefault(waitMessages)))
    .addLabelComponents(new LabelBuilder()
      .setLabel('Bot reagir com emoji (😂, 🍆...)')
      .setDescription('Marcado: o bot ri de mensagem boba e obedece pedidos como "reaja com 🍆" (além do ✅ quando responde).')
      .setCheckboxComponent(new CheckboxBuilder().setCustomId(SETTINGS_REACTIONS_INPUT_ID).setDefault(expressiveReactions)));
}

// Reações expressivas valem para o autor do lote: ligadas no servidor
// (REACTIONS) e na preferência do usuário (/settings, padrão ligado).
const reactionsEnabledFor = (userId) => Boolean(REACTIONS?.enabled) && userSettingsStore.get(userId).expressiveReactions;
const autoLaughEnabledFor = (userId) => reactionsEnabledFor(userId) && Boolean(REACTIONS?.autoLaugh);

// Reação expressiva imediata na chegada da mensagem: pedido explícito
// ("reaja com 🍆", vale o emoji literal ou o da palavra pedida) ou risada
// local (😂 para "kkkkkk"/"😂😂"/"engraçado..."). Sem modelo, sem cota.
function maybeExpressiveOnArrival(item) {
  if (!reactionsEnabledFor(item.message.author.id)) return;
  const requested = requestedReaction(item.content);
  if (requested) {
    void addExpressiveReaction(item.message, requested);
    logger.info({ canal: whereOf(item.message), autor: displayName(item.message) }, `reação pedida na chegada: ${requested}`);
    return;
  }
  if (autoLaughEnabledFor(item.message.author.id) && isLaughyMessage(item.content)) {
    void addExpressiveReaction(item.message, LAUGH_EMOJI);
    logger.info({ canal: whereOf(item.message), autor: displayName(item.message) }, 'risada na chegada: 😂');
  }
}

// Prazo do lote do autor: o padrão, ou 0 (fecha já) se desligou a espera.
const batchDelayFor = (userId) => (userSettingsStore.get(userId).waitMessages ? config.batchDelayMs : 0);

// Modelo que responde ao usuário, como no processBatch: a escolha do /model,
// ou o padrão global quando não há escolha ou ela saiu da lista atual.
function formatActiveModel(userId) {
  const savedChoice = modelStore?.get(userId);
  const userEntry = entryByValue.get(savedChoice);
  if (userEntry) return `Modelo ativo: \`${choiceName(userEntry)}\` (escolhido por você no \`/model\`)`;
  const defaultEntry = entryByValue.get(modelStore?.getDefault(backend.name));
  const name = defaultEntry ? choiceName(defaultEntry) : (config.model.web ?? 'padrão do CLI');
  const note = savedChoice ? `; sua escolha \`${savedChoice}\` não está mais na lista` : '';
  return `Modelo ativo: \`${name}\` (padrão${note})`;
}

// Valor da escolha do /model e /model-default: na lista dinâmica, "modelo" e
// "esforco" vêm em campos separados e viram "model:effort" (ou só "model").
function selectedChoice(interaction) {
  const model = interaction.options.getString('modelo', true);
  const effort = dynamicModels ? interaction.options.getString('esforco')?.trim() : null;
  return effort && model !== DEFAULT_MODEL_CHOICE ? `${model}:${effort}` : model;
}

// Cancela a geração do autor neste canal: aborta mesmo travada (fila/gerando)
// e marca a chave para o lote ainda no batcher ser descartado ao fechar.
function cancelGenerationFor(key, authorId) {
  const items = inflight.cancelForUser(key);
  if (items) {
    stopBatchTyping(key);
    for (const item of items) void markCancelled(item.message, client.user?.id);
    logger.info({ canal: key, autor: authorId }, `geração cancelada pelo usuário (${items.length} mensagens)`);
    return true;
  }
  if (batchTyping.has(key)) {
    cancelledKeys.add(key);
    stopBatchTyping(key);
    return true;
  }
  return false;
}

client.on(Events.InteractionCreate, async (interaction) => {
  if (interaction.isModalSubmit() && interaction.customId === SETTINGS_MODAL_ID) {
    const ephemeral = { flags: MessageFlags.Ephemeral };
    if (!canUse(interaction)) {
      await interaction.reply({ content: interaction.guildId ? 'Sem permissão.' : DM_FREE_MESSAGE, ...ephemeral });
      return;
    }
    const waitMessages = interaction.fields.getCheckbox(SETTINGS_WAIT_INPUT_ID);
    const expressiveReactions = interaction.fields.getCheckbox(SETTINGS_REACTIONS_INPUT_ID);
    if (!userSettingsStore.setWaitMessages(interaction.user.id, waitMessages)
      || !userSettingsStore.setExpressiveReactions(interaction.user.id, expressiveReactions)) {
      await interaction.reply({ content: '⚠️ Não consegui salvar as configurações.', ...ephemeral });
      return;
    }
    logger.info({ autor: interaction.user.displayName, esperar: waitMessages, reacoes: expressiveReactions }, 'configurações salvas');
    await interaction.reply({ embeds: [settingsSavedEmbed({ waitMessages, expressiveReactions })], ...ephemeral });
    return;
  }
  if (interaction.isModalSubmit()) {
    if (interaction.customId !== PROMPT_MODAL_ID) return;
    const ephemeral = { flags: MessageFlags.Ephemeral };
    if (!canUse(interaction)) {
      await interaction.reply({ content: interaction.guildId ? 'Sem permissão.' : DM_FREE_MESSAGE, ...ephemeral });
      return;
    }
    const prompt = interaction.fields.getTextInputValue(PROMPT_INPUT_ID);
    if (prompt && (!prompt.trim() || Array.from(prompt).length > MAX_USER_PROMPT_LENGTH)) {
      await interaction.reply({ content: `O prompt deve ter entre 1 e ${MAX_USER_PROMPT_LENGTH} caracteres.`, ...ephemeral });
      return;
    }
    // Serializa a mudança com as gerações: uma execução antiga não pode salvar
    // uma sessão depois da mudança e fazê-la parecer nova.
    await interaction.deferReply(ephemeral);
    const { saved, changed } = await queue.add(() => {
      if (userPromptStore.get(interaction.user.id) === (prompt || undefined)) return { saved: true, changed: false };
      const saved = prompt ? userPromptStore.set(interaction.user.id, prompt) : userPromptStore.clear(interaction.user.id);
      return { saved, changed: saved };
    });
    await interaction.editReply(!saved
      ? { content: '⚠️ Não consegui salvar seu prompt.' }
      : { embeds: [noticeEmbed({
        title: !changed ? 'Prompt mantido' : prompt ? 'Prompt salvo' : 'Prompt removido',
        tone: 'success',
        description: !changed ? 'Seu prompt personalizado ficou como estava.'
          : prompt ? 'Vale a partir da sua próxima resposta, sem reiniciar a sessão.'
            : 'Vale a partir da sua próxima resposta.',
      })] });
    return;
  }
  if (interaction.isAutocomplete() && (interaction.commandName === 'model' || interaction.commandName === 'model-default')) {
    const focused = interaction.options.getFocused(true);
    if (focused.name === 'esforco') {
      // Esforços do modelo já escolhido no campo "modelo"; nenhum se ele não aceita.
      const model = availableModels.find((m) => m.id === interaction.options.getString('modelo'));
      const query = focused.value.trim().toLocaleLowerCase('pt-BR');
      await interaction.respond((model?.efforts ?? [])
        .filter((effort) => effort.toLocaleLowerCase('pt-BR').includes(query))
        .slice(0, 25)
        .map((effort) => ({ name: effort, value: effort })));
      return;
    }
    // Lista dinâmica: um item por modelo (até 25 sugestões; no /model o
    // "padrão" vem primeiro quando combina com o que foi digitado).
    const withDefault = interaction.commandName === 'model'
      && DEFAULT_MODEL_CHOICE.includes(focused.value.trim().toLocaleLowerCase('pt-BR'));
    const modelEntries = availableModels.map((m) => ({ model: m.id, nome: `${m.label} · ${m.id}` }));
    const featuredModels = [...new Set(featuredChoices.map((e) => e.model))];
    const found = searchChoices(modelEntries, focused.value, { featured: featuredModels, limit: withDefault ? 24 : 25 });
    await interaction.respond([
      ...(withDefault ? [{ name: `${DEFAULT_MODEL_CHOICE} (usa o modelo padrão global)`, value: DEFAULT_MODEL_CHOICE }] : []),
      ...found.map((entry) => ({ name: entry.nome.slice(0, 100), value: entry.model })),
    ]);
    return;
  }
  if (interaction.isAutocomplete()) {
    if (interaction.commandName !== 'sair') return;
    if (!ADMIN_USER_ID || interaction.user.id !== ADMIN_USER_ID) {
      await interaction.respond([]);
      return;
    }
    const query = interaction.options.getFocused().trim().toLocaleLowerCase('pt-BR');
    const choices = client.guilds.cache
      .filter((guild) => !query || guild.name.toLocaleLowerCase('pt-BR').includes(query) || guild.id.includes(query))
      .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'))
      .first(25)
      .map((guild) => ({ name: `${guild.name} (${guild.id})`.slice(0, 100), value: guild.id }));
    await interaction.respond(choices);
    return;
  }
  if (interaction.isButton() && interaction.customId === 'cancel-generation') {
    const ephemeral = { flags: MessageFlags.Ephemeral };
    const channelId = interaction.channelId;
    const authorId = interaction.user.id;
    const key = `${channelId}:${authorId}`;
    const cancelled = cancelGenerationFor(key, authorId);
    await interaction.reply({ content: cancelled ? '🛑 Geração cancelada.' : 'Não há geração sua em andamento neste canal.', ...ephemeral }).catch(() => {});
    return;
  }
  if (interaction.isButton() && interaction.customId === 'start-thread') {
    const ephemeral = { flags: MessageFlags.Ephemeral };
    const message = interaction.message;
    if (!message?.startThread || message.channel?.isThread?.()) {
      await interaction.reply({ content: 'Não dá para abrir thread a partir desta mensagem.', ...ephemeral }).catch(() => {});
      return;
    }
    await interaction.deferReply(ephemeral).catch(() => {});
    try {
      const topic = (message.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
      const authorName = message.author?.displayName ?? message.author?.username ?? 'conversa';
      const thread = await message.startThread({ name: threadNameFor(topic, authorName), autoArchiveDuration: 1440 });
      await interaction.editReply(`🧵 Thread criada: <#${thread.id}>`);
      logger.info({ canal: whereOf(message), autor: interaction.user.displayName }, 'thread iniciada pelo botão');
    } catch (err) {
      logger.warn({ err }, 'falha ao iniciar thread pelo botão');
      await interaction.editReply('Não consegui criar a thread agora. Tente o menu da mensagem (Criar thread).').catch(() => {});
    }
    return;
  }
  if (interaction.isStringSelectMenu() && interaction.customId === 'choose-model') {
    const ephemeral = { flags: MessageFlags.Ephemeral };
    if (!canUse(interaction)) {
      await interaction.reply({ content: interaction.guildId ? 'Sem permissão.' : DM_FREE_MESSAGE, ...ephemeral }).catch(() => {});
      return;
    }
    const value = interaction.values?.[0];
    const entry = entryByValue.get(value);
    const reset = value === DEFAULT_MODEL_CHOICE;
    if (!value || (!reset && !entry)) {
      await interaction.reply({ content: 'Esse modelo não está mais disponível. Use /model para escolher outro.', ...ephemeral }).catch(() => {});
      return;
    }
    const saved = reset ? modelStore?.clear(interaction.user.id) : modelStore?.set(interaction.user.id, value);
    await interaction.reply(saved === false
      ? { content: '⚠️ Não consegui salvar sua escolha.', ...ephemeral }
      : reset
        ? { embeds: [noticeEmbed({ title: 'Modelo padrão', tone: 'success', description: 'Voltei ao modelo padrão.' })], ...ephemeral }
        : { embeds: [modelConfirmationEmbed({ modelName: choiceName(entry) })], ...ephemeral });
    return;
  }
  if (!interaction.isChatInputCommand()) return;
  const ephemeral = { flags: MessageFlags.Ephemeral };
  if (interaction.commandName === 'tuc-help') {
    const commands = COMMANDS.filter((cmd) => interaction.guildId || cmd.contexts.includes(InteractionContextType.BotDM));
    await interaction.reply({ embeds: [helpEmbed(commands)], ...ephemeral });
    return;
  }
  const isAdmin = interaction.user.id === ADMIN_USER_ID;
  if (['status', 'status-list', 'status-set', 'uso-set'].includes(interaction.commandName) && !isAdmin) {
    await interaction.reply({ content: 'Sem permissão.', ...ephemeral });
    return;
  }
  if (interaction.commandName === 'quota') {
    const q = userQuotaStore.inspect(interaction.user.id);
    const menu = modelCommandsEnabled ? modelSelectMenu({ choices: modelChoices.slice(0, 25), placeholder: 'Trocar modelo rápido (opcional)' }) : null;
    const payload = {
      embeds: [quotaEmbed({ tier: q.tier, spentUsd: q.spentUsd, limitUsd: q.limitUsd, isAdmin, activeModel: formatActiveModel(interaction.user.id).replace(/^Modelo ativo:\s*/, '') })],
      ...ephemeral,
    };
    if (menu) payload.components = [new ActionRowBuilder().addComponents(menu)];
    await interaction.reply(payload);
    return;
  }
  if (interaction.commandName === 'status-list') {
    const user = interaction.options.getUser('usuario');
    const allowedMentions = { parse: [] };
    if (!user) {
      const rows = userQuotaStore.list().map((row) => ({ ...row, isAdmin: row.userId === ADMIN_USER_ID }));
      await interaction.reply({ embeds: [quotaListEmbed(rows)], allowedMentions, ...ephemeral });
      return;
    }
    const q = userQuotaStore.inspect(user.id);
    await interaction.reply({ embeds: [quotaListEmbed([{ userId: user.id, ...q, isAdmin: user.id === ADMIN_USER_ID }], { title: 'Cota do usuário' })], allowedMentions, ...ephemeral });
    return;
  }
  if (interaction.commandName === 'uso-set') {
    const user = interaction.options.getUser('usuario');
    const usd = interaction.options.getNumber('valor', true);
    if (!Number.isFinite(usd) || usd < 0) {
      await interaction.reply({ content: 'O valor precisa ser maior ou igual a zero.', ...ephemeral });
      return;
    }
    await interaction.deferReply(ephemeral);
    let changed;
    try {
      // Pela fila: não intercala com o addUsage de uma geração em andamento.
      changed = await queue.add(() => userQuotaStore.setUsage(user?.id ?? null, usd));
    } catch (err) {
      logger.error({ err, userId: user?.id ?? 'todos' }, 'falha ao alterar uso da cota');
      await interaction.editReply('Não consegui alterar o uso da cota.');
      return;
    }
    logger.info({ adminId: interaction.user.id, userId: user?.id ?? 'todos', usd, alterados: changed }, 'uso da cota alterado');
    if (user) {
      const q = userQuotaStore.inspect(user.id);
      await interaction.editReply({ embeds: [quotaListEmbed([{ userId: user.id, ...q, isAdmin: user.id === ADMIN_USER_ID }], { title: 'Uso atualizado' })], allowedMentions: { parse: [] } });
    } else {
      await interaction.editReply({ embeds: [noticeEmbed({
        title: 'Uso atualizado', tone: 'success',
        description: `Uso do mês definido em US$ ${usd.toFixed(2).replace('.', ',')} para ${changed} ${changed === 1 ? 'usuário' : 'usuários'}.`,
      })] });
    }
    return;
  }
  if (interaction.commandName === 'status-set') {
    const user = interaction.options.getUser('usuario', true);
    const tier = interaction.options.getString('categoria', true);
    if (user.id === ADMIN_USER_ID) {
      await interaction.reply({ content: 'A conta de admin tem cota ilimitada.', ...ephemeral });
      return;
    }
    if (!USER_TIERS.includes(tier)) {
      await interaction.reply({ content: 'Categoria inválida.', ...ephemeral });
      return;
    }
    await interaction.deferReply(ephemeral);
    try {
      await queue.add(() => userQuotaStore.setTier(user.id, tier));
    } catch (err) {
      logger.error({ err, userId: user.id }, 'falha ao salvar categoria de cota');
      await interaction.editReply('Não consegui salvar a categoria de cota.');
      return;
    }
    const updated = userQuotaStore.inspect(user.id);
    await interaction.editReply({ embeds: [quotaListEmbed([{ userId: user.id, ...updated }], { title: 'Categoria atualizada' })], allowedMentions: { parse: [] } });
    return;
  }
  if (interaction.commandName === 'model-default') {
    if (!ADMIN_USER_ID || interaction.user.id !== ADMIN_USER_ID) {
      await interaction.reply({ content: 'Sem permissão.', ...ephemeral });
      return;
    }
    const entry = entryByValue.get(selectedChoice(interaction));
    if (!entry || !modelStore) {
      await interaction.reply({ content: dynamicModels ? 'Esse modelo não está na lista atual. Escolha uma das sugestões do campo.' : 'Esse modelo não está mais disponível na lista atual. Aguarde a atualização do comando e tente novamente.', ...ephemeral });
      return;
    }
    if (!modelStore.setDefault(backend.name, choiceValue(entry))) {
      await interaction.reply({ content: '⚠️ Não consegui salvar o modelo padrão.', ...ephemeral });
      return;
    }
    applyDefaultModel(entry);
    logger.info({ adminId: interaction.user.id, backend: backend.name, modelo: choiceName(entry) }, 'modelo padrão global alterado');
    await interaction.reply({ embeds: [modelConfirmationEmbed({ modelName: choiceName(entry), isDefault: true })], ...ephemeral });
    return;
  }
  if (interaction.commandName === 'servidores' || interaction.commandName === 'sair') {
    if (!ADMIN_USER_ID || interaction.user.id !== ADMIN_USER_ID) {
      await interaction.reply({ content: 'Sem permissão.', ...ephemeral });
      return;
    }
    if (interaction.commandName === 'servidores') {
      const guilds = [...client.guilds.cache.values()].sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
      await interaction.reply({ embeds: [serversEmbed(guilds)], ...ephemeral });
      return;
    }

    const guildId = interaction.options.getString('servidor', true);
    const guild = client.guilds.cache.get(guildId);
    if (!guild) {
      await interaction.reply({ content: 'Não encontrei esse servidor. Use a busca para escolher um servidor da lista atual.', ...ephemeral });
      return;
    }
    await interaction.deferReply(ephemeral);
    try {
      await guild.leave();
      await interaction.editReply({ embeds: [noticeEmbed({ title: 'Bot removido', tone: 'success', description: `O bot saiu de **${guild.name}** (\`${guild.id}\`).` })] });
      logger.info({ guildId: guild.id, guildName: guild.name, adminId: interaction.user.id }, 'bot removido do servidor');
    } catch (err) {
      logger.warn({ err, guildId: guild.id, guildName: guild.name }, 'não foi possível sair do servidor');
      await interaction.editReply({ embeds: [noticeEmbed({ title: 'Não consegui sair', tone: 'error', description: `Não consegui sair de **${guild.name}**. Tente de novo em instantes.` })] });
    }
    return;
  }
  const where = `${interaction.guild?.name ?? 'DM'} #${interaction.channel?.name ?? ''}`;
  const who = interaction.member?.displayName ?? interaction.user.displayName;
  if (interaction.commandName !== 'status' && !canUse(interaction)) {
    logger.info({ canal: where, autor: who }, `/${interaction.commandName} recusado: ${interaction.guildId ? 'fora da whitelist' : 'usuário free no privado'}`);
    await interaction.reply({ content: interaction.guildId ? 'Sem permissão.' : DM_FREE_MESSAGE, ...ephemeral });
    return;
  }
  if (interaction.commandName === 'id') {
    const user = interaction.options.getUser('usuario');
    const role = interaction.options.getRole('cargo');
    if (Boolean(user) === Boolean(role)) {
      await interaction.reply({ content: 'Informe exatamente uma opção: `usuario` ou `cargo`.', ...ephemeral });
      return;
    }
    await interaction.reply({
      embeds: [idEmbed(user
        ? { kind: 'user', name: user.username, id: user.id }
        : { kind: 'role', name: role.name, id: role.id })],
      ...ephemeral,
    });
    return;
  }
  const mode = resolveMode({ guildId: interaction.guildId, authorId: interaction.user.id }, config);
  const key = sessionKey({ guildId: interaction.guildId, isTarget: true, mode, userId: interaction.user.id });
  logger.info({ canal: where, autor: who }, `/${interaction.commandName}`);

  if (interaction.commandName === 'status') {
    await interaction.deferReply(ephemeral);
    let usage;
    if (!backend.supportsUsage) {
      usage = 'Uso do plano: indisponível para este backend.';
    } else if (backend.name === 'commandcode') {
      try {
        usage = formatCommandCodeUsage(await fetchCommandCodeUsage());
      } catch (err) {
        logger.warn(`não consegui consultar o uso do Command Code (${err.message})`);
        usage = 'Uso do Command Code: indisponível.';
      }
    } else {
      try {
        usage = `Uso do plano (5h/semana): ${formatUsage(await fetchUsage())}.`;
      } catch (err) {
        logger.warn(`não consegui consultar o uso do plano (${err.message})`);
        usage = 'Limite do plano: indisponível.';
      }
    }
    await interaction.editReply({ embeds: [statusEmbed({ info: store.info(key), ...config.session, queued: queue.size(), running: queue.running(), waiting: batcher.size(), usageText: usage })] });
    return;
  }

  if (interaction.commandName === 'metrics') {
    await interaction.deferReply(ephemeral);
    const metrics = monitor.readMetrics({ hours: 24, days: 7 });
    if (!metrics) {
      await interaction.editReply({ embeds: [metricsEmbed()] });
      return;
    }
    const connection = metrics.connection
      ? `Discord: ${metrics.connection.connected ? 'conectado' : 'desconectado'} · ping ${metrics.connection.ping_ms == null ? 'indisponível' : `${Math.round(metrics.connection.ping_ms)} ms`} · amostra ${formatUtc(metrics.connection.sampled_at)}`
      : 'Discord: ainda sem amostras';
    const longest = metrics.longestDisconnection
      ? `${formatDuration(metrics.longestDisconnection.duration_ms)} (${metrics.longestDisconnection.local_day})`
      : 'nenhuma';
    const dailyLines = metrics.daily.map((day) => {
      const tokensIn = formatAggregate(day.input_tokens_sum, day.input_token_records);
      const tokensOut = formatAggregate(day.output_tokens_sum, day.output_token_records);
      const row = `${day.local_day} · ${day.disconnections_count} desconexões · indisponível ${formatDuration(day.disconnected_ms_sum)} · maior trecho ${formatDuration(day.max_contiguous_ms)}\n` +
        `  tokens entrada/saída: ${tokensIn}/${tokensOut}`;
      const modelLines = day.models.map((model) =>
        `  ${model.model} (${model.mode}/${model.backend}): ${formatAggregate(model.input_tokens_sum, model.input_token_records)}/${formatAggregate(model.output_tokens_sum, model.output_token_records)} tokens entrada/saída`);
      return [row, ...modelLines].join('\n');
    });
    const lines = metrics.hourly.map((row) => {
      const avgMs = row.generation_duration_avg_ms == null ? null : Math.round(row.generation_duration_avg_ms);
      return `${formatUtcHour(row.hour_start_ms)} · ${row.model} (${row.mode}/${row.backend})\n` +
        `  tokens entrada/saída: ${formatAggregate(row.input_tokens_sum, row.input_token_records)}/${formatAggregate(row.output_tokens_sum, row.output_token_records)} · mensagens analisadas: ${row.analyzed_messages_count}\n` +
        `  gerações concluídas: ${row.generations_count} · média: ${avgMs == null ? '—' : `${formatDuration(avgMs)}`} · respostas: ${row.replies_count}`;
    });
    for (const row of metrics.tools) {
      const avgMs = row.duration_avg_ms == null ? null : Math.round(row.duration_avg_ms);
      lines.push(`${formatUtcHour(row.hour_start_ms)} · ferramenta ${row.tool_name} (${row.model}/${row.mode})\n` +
        `  chamadas: ${row.calls_count} · média: ${avgMs == null ? '—' : formatDuration(avgMs)} · falhas: ${row.failures_count}`);
    }
    if (lines.length === 0) lines.push('Ainda não há buckets horários nesta janela.');
    const pages = paginateMetrics([
      connection,
      `Últimos 7 dias (${metrics.timeZone}) · ${metrics.weeklyDisconnections} desconexões · maior período contínuo: ${longest}`,
      'Desconexões e tokens por dia (tokens entrada/saída):',
      ...dailyLines,
      'Últimas 24 horas · buckets UTC:',
      ...lines,
    ]);
    await interaction.editReply({ embeds: [metricsEmbed({ summary: metrics, daily: metrics.daily })], allowedMentions: { parse: [] } });
    for (const content of pages) await interaction.followUp({ content, allowedMentions: { parse: [] }, ...ephemeral });
    return;
  }

  if (interaction.commandName === 'reset') {
    // Pela fila: se houver execução em andamento nesta sessão, ela salvaria o
    // session_id antigo ao terminar e desfaria o reset. A fila pode demorar,
    // e a interação expira em 3 s sem resposta: defer primeiro.
    await interaction.deferReply(ephemeral);
    queue.add(async () => {
      store.clear(key);
      clearContextMarkers(key);
      logger.info({ canal: where }, 'sessão reiniciada');
      await interaction.editReply({ embeds: [noticeEmbed({ title: 'Sessão reiniciada', tone: 'success', description: 'A sessão deste servidor (ou da conversa privada) foi reiniciada.' })] });
    }).catch((err) => logger.error({ err }, 'falha no reset'));
    return;
  }

  if (interaction.commandName === 'parar') {
    const targetUser = interaction.options.getUser('usuario');
    if (targetUser && !isAdmin) {
      await interaction.reply({ content: 'Sem permissão para cancelar a geração de outra pessoa.', ...ephemeral });
      return;
    }
    const authorId = targetUser?.id ?? interaction.user.id;
    const position = queuePosition({ queueSize: queue.size(), batcherSize: batcher.size(), isRunning: inflight.isLocked(`${interaction.channelId}:${authorId}`) });
    const cancelled = cancelGenerationFor(`${interaction.channelId}:${authorId}`, authorId);
    await interaction.reply({
      embeds: [noticeEmbed(cancelled
        ? { title: 'Geração cancelada', tone: 'error', description: `🛑 Geração cancelada${position ? ` (estava ${position})` : ''}.` }
        : { title: 'Nada para parar', tone: 'info', description: 'Não há geração sua em andamento neste canal.' })],
      ...ephemeral,
    });
    return;
  }

  if (interaction.commandName === 'memoria') {
    if (!memoryStore) {
      await interaction.reply({ content: 'Memórias desativadas neste bot.', ...ephemeral });
      return;
    }
    const sub = interaction.options.getSubcommand();
    const replyMemoria = async (userId) => {
      const profile = memoryStore.getProfile(userId);
      const prompt = userPromptStore.get(userId);
      const model = modelStore?.get(userId);
      const links = interaction.guildId ? memoryStore.listLinks(interaction.guildId, { limit: 50 }).filter((l) => l.authorId === userId).length : 0;
      await interaction.reply({
        embeds: [memoriaEmbed({ userId, profile: profile?.summary, prompt, model, linksCount: links })],
        allowedMentions: { parse: [] }, ...ephemeral,
      });
    };
    if (sub === 'ver') {
      const target = interaction.options.getUser('usuario');
      if (target && !isAdmin) {
        await interaction.reply({ content: 'Você só pode ver a sua própria memória.', ...ephemeral });
        return;
      }
      await replyMemoria(target?.id ?? interaction.user.id);
      return;
    }
    if (sub === 'apagar') {
      memoryStore.deleteProfile(interaction.user.id);
      userPromptStore.clear(interaction.user.id);
      await interaction.reply({ embeds: [noticeEmbed({ title: 'Memória apagada', tone: 'success', description: 'Sua memória foi apagada. As mensagens no Discord continuam lá.' })], ...ephemeral });
      return;
    }
    if (sub === 'esquecer-usuario') {
      if (!isAdmin) { await interaction.reply({ content: 'Sem permissão.', ...ephemeral }); return; }
      const target = interaction.options.getUser('usuario', true);
      memoryStore.deleteProfile(target.id);
      await interaction.reply({ embeds: [noticeEmbed({ title: 'Memória apagada', tone: 'success', description: `Memória de <@${target.id}> apagada.`, details: { Usuário: `<@${target.id}>` } })], allowedMentions: { parse: [] }, ...ephemeral });
      return;
    }
    if (sub === 'listar') {
      if (!isAdmin) { await interaction.reply({ content: 'Sem permissão.', ...ephemeral }); return; }
      const rows = memoryStore.listProfiles(interaction.guildId ?? undefined);
      const lines = rows.map((r) => `- <@${r.userId}> · atualizado ${r.updatedAt ? new Date(r.updatedAt).toISOString().slice(0, 10) : '—'}`);
      await interaction.reply({ embeds: [modelListEmbed({ title: 'Perfis lembrados', lines: lines.length ? lines : ['Nenhum perfil ainda.'] })], allowedMentions: { parse: [] }, ...ephemeral });
      return;
    }
    if (sub === 'atualizar') {
      if (!isAdmin) { await interaction.reply({ content: 'Sem permissão.', ...ephemeral }); return; }
      const dia = interaction.options.getString('dia')?.trim() || dayKeyOf(Date.now());
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dia)) {
        await interaction.reply({ content: 'Informe o dia como YYYY-MM-DD.', ...ephemeral });
        return;
      }
      await interaction.deferReply(ephemeral);
      try {
        const result = await runMemoryAnalysis(dia);
        await interaction.editReply({ embeds: [memoryUpdatedEmbed({ day: dia, analyzed: result.analyzed, users: result.users })] });
      } catch (err) {
        logger.error({ err, dia }, 'falha na análise manual de memória');
        await interaction.editReply('Não consegui rodar a análise agora. Tente de novo em instantes.');
      }
      return;
    }
    await interaction.reply({ content: 'Use /memoria ver, apagar ou (admin) listar/atualizar/esquecer-usuario.', ...ephemeral });
    return;
  }

  if (interaction.commandName === 'model') {
    const choice = selectedChoice(interaction);
    const reset = choice === DEFAULT_MODEL_CHOICE;
    // Revalida contra a lista atual: o registro global do comando pode estar
    // defasado (até ~1 h) em relação ao MODEL_CHOICES do settings e, na lista
    // dinâmica, o usuário pode digitar algo fora das sugestões.
    const entry = entryByValue.get(choice);
    if (!reset && !entry) {
      await interaction.reply({
        content: `O modelo \`${choice}\` não está disponível no backend atual (\`${backend.name}\`). Nenhuma alteração foi salva; sua preferência salva não foi alterada. ${dynamicModels ? 'Escolha uma das sugestões do campo.' : 'A lista do \`/model\` está desatualizada no Discord. Aguarde a atualização do comando e tente novamente.'}`,
        ...ephemeral,
      });
      return;
    }
    const saved = reset ? modelStore?.clear(interaction.user.id) : modelStore?.set(interaction.user.id, choice);
    if (saved === false) {
      await interaction.reply({ content: '⚠️ Não consegui salvar sua escolha.', ...ephemeral });
      return;
    }
    logger.info({ canal: where, autor: who, modelo: reset ? DEFAULT_MODEL_CHOICE : choiceName(entry) }, 'modelo escolhido');
    await interaction.reply(reset
      ? { embeds: [noticeEmbed({ title: 'Modelo padrão', tone: 'success', description: 'Voltei ao modelo padrão.' })], ...ephemeral }
      : { embeds: [modelConfirmationEmbed({ modelName: choiceName(entry) })], ...ephemeral });
    return;
  }

  if (interaction.commandName === 'model-list') {
    // Mensagens estimadas com o saldo do mês de quem pediu (admin: a cota
    // cheia da categoria, já que não tem limite).
    const quota = userQuotaStore.inspect(interaction.user.id);
    const budgetUsd = isAdmin ? quota.limitUsd : Math.max(quota.limitUsd - quota.spentUsd, 0);
    const lines = dynamicModels
      ? formatAvailableModels(availableModels, { budgetUsd }).split('\n')
      : modelChoices.map((entry) => `- ${choiceName(entry)}`);
    await interaction.reply({ embeds: [modelListEmbed({ title: 'Modelos disponíveis', lines })], ...ephemeral });
    return;
  }

  if (interaction.commandName === 'user-model-list') {
    const rows = (modelStore?.list() ?? []).map((row) => ({ ...row, model: entryByValue.has(row.model) ? choiceName(entryByValue.get(row.model)) : row.model }));
    await interaction.reply({ embeds: [userModelListEmbed(rows)], allowedMentions: { parse: [] }, ...ephemeral });
    return;
  }

  if (interaction.commandName === 'prompt') {
    const input = new TextInputBuilder()
      .setCustomId(PROMPT_INPUT_ID)
      .setStyle(TextInputStyle.Paragraph)
      .setMaxLength(MAX_USER_PROMPT_LENGTH)
      .setRequired(false)
      .setPlaceholder('Escreva seu prompt; deixe vazio para remover');
    const currentPrompt = userPromptStore.get(interaction.user.id);
    if (currentPrompt) input.setValue(currentPrompt);
    const modal = new ModalBuilder()
      .setCustomId(PROMPT_MODAL_ID)
      .setTitle('Seu prompt personalizado')
      .addLabelComponents(new LabelBuilder()
        .setLabel('Prompt personalizado')
        .setDescription(`Até ${MAX_USER_PROMPT_LENGTH} caracteres. Apague o texto para remover.`)
        .setTextInputComponent(input));
    await interaction.showModal(modal);
    return;
  }

  if (interaction.commandName === 'settings') {
    await interaction.showModal(settingsModal(interaction.user.id));
    return;
  }

  if (interaction.commandName === 'prompt-list') {
    await interaction.reply({ embeds: [promptListEmbed(userPromptStore.list())], allowedMentions: { parse: [] }, ...ephemeral });
    return;
  }
});

// Autor de um lote em espera começou a digitar: a janela de silêncio recomeça,
// para a mensagem que ele está escrevendo entrar no mesmo lote.
client.on(Events.TypingStart, (typing) => {
  if (typing.user.bot || !userSettingsStore.get(typing.user.id).waitMessages) return;
  if (batcher.touch(`${typing.channel.id}:${typing.user.id}`, config.typingDelayMs)) {
    logger.info({ canal: typing.channel.name ? `#${typing.channel.name}` : 'DM', autor: typing.member?.displayName ?? typing.user.displayName }, `digitando: lote espera mais ${config.typingDelayMs / 1000}s`);
  }
});

client.on(Events.MessageCreate, async (message) => {
  if (!message.guildId) {
    await handleDirectMessage(message);
    return;
  }
  // menção real ou "@Nome" colado como texto (username, nome global, apelido
  // do servidor ou alias configurado)
  const mentionsBot = message.mentions.users.has(client.user.id)
    || [message.content, message.cleanContent].some((content) => mentionsByName(content, [client.user.username, client.user.globalName, message.guild?.members.me?.displayName, ...BOT_NAME_ALIASES]));
  const meta = {
    authorId: message.author.id,
    roleIds: roleIds(message.member),
    isBot: message.author.bot,
    guildId: message.guildId,
    channelId: message.channelId,
    parentChannelId: message.channel?.isThread?.() ? message.channel.parentId : null,
    mentionsBot,
  };
  const where = message.guild ? `${message.guild.name} #${message.channel.name}` : 'DM';
  const who = displayName(message);
  const skip = skipReason(meta, config);
  if (skip) {
    // as próprias respostas do bot também chegam aqui: só em debug, para não poluir
    const level = message.author.id === client.user.id ? 'debug' : 'info';
    logger[level]({ canal: where, autor: who }, `não analisando (${skip})`);
    return;
  }
  // pessoas mencionadas de verdade (<@id>), menos o bot: o Claude pode marcá-las ou responder a elas
  const mentions = [...message.mentions.users.values()]
    .filter((u) => u.id !== client.user.id)
    .map((u) => ({ id: u.id, name: message.mentions.members?.get(u.id)?.displayName ?? u.displayName }));
  // whitelist (id ou cargo) decidida na chegada: vale para o lote inteiro
  const item = { message, target: isTarget(meta, config), content: message.cleanContent ?? '', replyToBot: false, mentionsBot, quoted: null, mentions, images: [], files: [] };
  let reference = null;
  let referenceResolved = false;
  // Modo estrito: uma menção passa de imediato. Sem ela, só um reply à nossa
  // própria mensagem passa; a referência é buscada apenas para confirmar isso.
  const allowedBot = message.author.bot && config.respondToBotIds.includes(message.author.id);
  if (config.mentionsAndRepliesOnly && !mentionsBot && !allowedBot) {
    if (!message.reference?.messageId) {
      logger.info({ canal: where, autor: who }, 'não analisando (MENTIONS_AND_REPLIES_ONLY): sem menção nem reply');
      return;
    }
    reference = await resolveReference(message, item);
    referenceResolved = true;
    if (!isDirectMessageToBot(item)) {
      logger.info({ canal: where, autor: who }, 'não analisando (MENTIONS_AND_REPLIES_ONLY): reply não é ao bot');
      return;
    }
  }
  logger.info({ canal: where, autor: who, mencao: mentionsBot, reply: Boolean(message.reference) }, 'mensagem recebida');
  // "@bot" + imagem anexada, ou "@bot" como reply (a citada pode ter imagem ou
  // ser o próprio pedido), segue mesmo sem texto: a imagem é analisada (só
  // whitelist, só com menção) e o reply pode pedir para responder à citação.
  const mayHaveImage = mentionsBot && item.target && config.images.max > 0 && (message.attachments.size > 0 || Boolean(message.reference));
  const mayBeQuoteRequest = mentionsBot && Boolean(message.reference);
  const mayHaveFile = item.target && config.files.max > 0 && message.attachments.size > 0;
  if (!hasText(message.content) && !mayHaveImage && !mayBeQuoteRequest && !mayHaveFile) {
    logger.info(`ignorada: sem texto (${message.attachments.size} anexo(s), ${message.embeds.length} embed(s))`);
    return;
  }

  // Resolve a referência e lê arquivos antes de montar o texto. A análise
  // de imagens chama o modelo e roda só depois da consulta de cota.
  item.ready = (referenceResolved ? Promise.resolve(reference) : resolveReference(message, item))
    .then(async (reference) => {
      item.reference = reference;
      await attachFiles(item, reference, { where, who });
    })
    .catch((err) => logger.warn({ canal: where, autor: who }, `leitura de anexos falhou (${err.message}); seguindo sem eles`));
  captureLinksNow([item]);
  const key = `${message.channelId}:${message.author.id}`;
  const delay = batchDelayFor(message.author.id);
  // Autor mandou mensagem nova com o lote dele na fila ou buscando contexto: cancela e o
  // lote antigo volta para a espera junto com a nova, para uma resposta só.
  // Se a geração de verdade já começou (pesquisa na web etc.), ela segue e a
  // nova mensagem vira um lote novo, julgado e gerado depois.
  const cancelled = inflight.cancel(key);
  if (cancelled) {
    logger.info({ canal: where, autor: who }, `geração cancelada: autor mandou mensagem nova (${cancelled.length} mensagens voltam ao lote)`);
    for (const old of cancelled) batcher.add(key, old, delay);
  } else if (inflight.isLocked(key)) {
    logger.info({ canal: where, autor: who }, 'autor mandou mensagem nova durante a geração: vai para um lote novo, depois da resposta atual');
  }
  maybeExpressiveOnArrival(item);
  startBatchTyping(key, message.channel);
  const size = batcher.add(key, item, delay);
  logger.info(delay > 0 ? `esperando ${delay / 1000}s sem novas mensagens para fechar o lote (${size} na espera)` : `espera desligada pelo autor: lote fecha já (${size} na espera)`);
});

// Conversa privada: admin, VIP e Premium são atendidos como se tivessem
// mencionado o bot; free recebe o aviso para adquirir um plano.
const dmFreeWarnedAt = new Map();
async function handleDirectMessage(message) {
  if (message.author.bot) return;
  const who = displayName(message);
  const userId = message.author.id;
  if (!canUseDm(userId)) {
    const now = Date.now();
    const lastWarning = dmFreeWarnedAt.get(userId);
    if (lastWarning != null && now - lastWarning < DM_FREE_COOLDOWN_MS) {
      logger.info({ canal: 'DM', autor: who }, 'DM recusada: usuário free (aviso já enviado)');
      return;
    }
    dmFreeWarnedAt.set(userId, now);
    logger.info({ canal: 'DM', autor: who }, 'DM recusada: usuário free');
    await message.reply(DM_FREE_MESSAGE).catch((err) => logger.warn(`aviso de DM falhou: ${err.message}`));
    return;
  }
  const item = { message, target: true, dm: true, content: message.cleanContent ?? '', replyToBot: false, mentionsBot: true, quoted: null, mentions: [], images: [], files: [] };
  logger.info({ canal: 'DM', autor: who, reply: Boolean(message.reference) }, 'mensagem privada recebida');
  const mayHaveAttachment = (config.images.max > 0 || config.files.max > 0) && (message.attachments.size > 0 || Boolean(message.reference));
  if (!hasText(message.content) && !mayHaveAttachment) {
    logger.info(`ignorada: sem texto (${message.attachments.size} anexo(s), ${message.embeds.length} embed(s))`);
    return;
  }
  item.ready = resolveReference(message, item)
    .then(async (reference) => {
      item.reference = reference;
      await attachFiles(item, reference, { where: 'DM', who });
    })
    .catch((err) => logger.warn({ canal: 'DM', autor: who }, `leitura de anexos falhou (${err.message}); seguindo sem eles`));
  captureLinksNow([item]);
  const key = `${message.channelId}:${userId}`;
  const delay = batchDelayFor(userId);
  const cancelled = inflight.cancel(key);
  if (cancelled) {
    logger.info({ canal: 'DM', autor: who }, `geração cancelada: autor mandou mensagem nova (${cancelled.length} mensagens voltam ao lote)`);
    for (const old of cancelled) batcher.add(key, old, delay);
  }
  maybeExpressiveOnArrival(item);
  startBatchTyping(key, message.channel);
  const size = batcher.add(key, item, delay);
  logger.info(delay > 0 ? `esperando ${delay / 1000}s sem novas mensagens para fechar o lote (${size} na espera)` : `espera desligada pelo autor: lote fecha já (${size} na espera)`);
}

// Mensagem citada vira item.quoted (do bot ou de outra pessoa; replyToBot diz
// qual) e é devolvida (ou null), para a análise de imagens dela.
async function resolveReference(message, item) {
  if (!message.reference?.messageId) return null;
  try {
    const ref = await message.fetchReference();
    item.replyToBot = ref.author.id === client.user.id;
    // reply à própria mensagem (autor citando a si mesmo): não é conversa com outra pessoa
    item.quoted = { author: displayName(ref), self: ref.author.id === message.author.id, content: (ref.cleanContent ?? '').slice(0, 300) };
    return ref;
  } catch (err) {
    logger.warn(`mensagem referenciada inacessível (${err.message}); seguindo sem citação`);
    return null;
  }
}

// Imagens da mensagem (anexos, links) e da citada: baixa, descreve pelo CLI em
// modo vision e guarda em item.images (src/images.js). Só com menção explícita
// ao bot e autor na whitelist. Erro em uma imagem
// vira um bloco "não foi possível analisar", e o lote segue.
async function attachImages(item, where, prefetchedContext = null) {
  const { message } = item;
  if (config.images.max <= 0) return;
  const who = displayName(message);
  const { images, rejected } = collectImages({ message, reference: item.reference, mentionsBot: item.mentionsBot, isTarget: item.target, limits: config.images });
  for (const r of rejected) {
    logger.info({ tag: 'image-analysis', messageId: message.id, canal: where, autor: who }, `imagem ignorada: ${r.name} (${r.reason})`);
  }
  if (images.length === 0) return;
  const hint = stripBotMention(item.content, message);
  for (const image of images) {
    logger.info({ tag: 'image-analysis', messageId: message.id, canal: where, autor: who }, `imagem recebida: ${image.name} (${image.size != null ? `${(image.size / 1e6).toFixed(1)} MB, ` : ''}${image.source}) → analisando`);
  }
  const context = prefetchedContext ?? (await fetchContext([item])).full;
  item.images = await analyzeImages(images, {
    dir: config.imagesDir,
    fileBase: message.id,
    hint,
    context,
    backend,
    config,
    monitor,
    onResult: (r, seconds) => {
      const detail = { tag: 'image-analysis', messageId: message.id, canal: where, autor: who, segundos: seconds.toFixed(1) };
      if (r.error) logger.warn(detail, `falha ao analisar imagem ${r.name}: ${r.error}`);
      else logger.info({ ...detail, chars: r.description.length }, 'imagem descrita');
    },
  });
}

// Documentos não chamam outro modelo: são extraídos localmente e incluídos no
// prompt. Só entram numa conversa explicitamente dirigida ao bot.
async function attachFiles(item, reference, { where, who }) {
  if (config.files.max <= 0) return;
  const { files, rejected } = collectFiles({
    message: item.message,
    reference,
    directedToBot: isDirectMessageToBot(item),
    isTarget: item.target,
    limits: config.files,
  });
  const unavailableFiles = rejectedNonImages(rejected);
  for (const file of unavailableFiles) logger.info({ canal: where, autor: who }, `arquivo ignorado: ${file.name} (${file.reason})`);
  const unavailable = unavailableFiles.map((file) => ({ ...file, error: file.reason }));
  if (files.length === 0) {
    item.files = unavailable;
    return;
  }
  for (const file of files) logger.info({ canal: where, autor: who }, `arquivo recebido: ${file.name} → lendo`);
  item.files = [...await readFiles(files, {
    limits: config.files,
    onResult: (file, seconds) => {
      if (file.error) logger.warn({ canal: where, autor: who, segundos: seconds.toFixed(1) }, `falha ao ler arquivo ${file.name}: ${file.error}`);
      else logger.info({ canal: where, autor: who, segundos: seconds.toFixed(1), chars: file.text.length }, `arquivo lido: ${file.name}`);
    },
  }), ...unavailable];
}

// Texto da mensagem sem o "@bot" (cleanContent mostra menções como @Nome).
function stripBotMention(cleanContent, message) {
  const names = [client.user.username, message.guild?.members.me?.displayName].filter(Boolean);
  let text = cleanContent ?? '';
  for (const name of names) text = text.split(`@${name}`).join(' ');
  return text.replace(/\s+/g, ' ').trim();
}

client.on(Events.Error, (err) => logger.error({ err }, 'erro do cliente Discord'));
process.on('unhandledRejection', (err) => logger.error({ err }, 'rejeição não tratada'));

// Desconecta do gateway antes de sair: o Discord marca offline na hora, em
// vez de esperar o timeout da conexão que sumiu.
async function shutdown(signal) {
  logger.info(`sinal ${signal} recebido, desligando`);
  shuttingDown = true;
  clearInterval(monitorSampler);
  clearInterval(memoryTimer);
  monitor.finishConnectionEpisode({ endedAt: Date.now(), reason: 'shutdown' });
  monitor.closeOpenOutages({ endedAt: Date.now(), reason: 'shutdown' });
  await client.destroy();
  monitor.close();
  userQuotaStore.close();
  userSettingsStore.close();
  memoryStore?.close?.();
  await mcpServer?.close().catch((err) => logger.warn(`falha ao fechar o servidor MCP: ${err.message}`));
  await Promise.resolve(backend.close?.()).catch((err) => logger.warn(`falha ao encerrar backend ${backend.name}: ${err.message}`));
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// Monta o runtime com o adaptador MCP do backend ativo (URL tokenizada por
// chamada, sem mutar `config` global para suportar execuções paralelas).
function runtimeWithMcp({ channel, requesterId, isAdmin, beforeId }) {
  if (!mcpServer) return { runtime: {}, cleanup: () => {} };
  const histScope = createHistoryScope({ client, channel, requesterId, isAdmin, beforeId, botId: client.user?.id });
  const memScope = channel?.guildId && memoryStore
    ? createMemoryScope({ store: memoryStore, guildId: channel.guildId, requesterId, isAdmin })
    : null;
  const scope = memScope ? {
    tools: [...histScope.tools, ...memScope.tools],
    call: (name, args) => (name.startsWith('memory_') ? memScope.call(name, args) : histScope.call(name, args)),
  } : histScope;
  const registration = mcpServer.register(scope);
  const runtime = { oldMessageTools: true, mcpUrl: registration.url };
  let dir = null;
  if (backend.name === 'claude') {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-mcp-'));
    runtime.mcpConfigPath = writeClaudeMcpConfig(dir, registration.url);
  }
  const cleanup = () => {
    if (dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp já limpo */ } }
    registration.release();
  };
  return { runtime, cleanup };
}

// Captura imediata dos links da chegada (memória de links, 30 dias).
function captureLinksNow(items) {
  if (!memoryStore || !items?.length) return;
  try {
    for (const item of items) {
      const guildId = item.message.guildId;
      if (!guildId) continue;
      const urls = [...new Set((item.content ?? '').match(/https?:\/\/[^\s<>]+/g) ?? [])]
        .map((u) => u.replace(/[>)\].,;:!?]+$/, '')).filter(Boolean);
      for (const url of urls.slice(0, 5)) {
        memoryStore.addLink({
          guildId, topic: item.message.channel?.name ? `#${item.message.channel.name}` : null,
          summary: (item.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 120) || null,
          url, messageId: item.message.id, channelId: item.message.channelId, authorId: item.message.author.id,
        });
      }
    }
  } catch (err) {
    logger.warn({ err }, 'falha ao capturar links');
  }
}

// Captura das interações da pessoa com vizinhas (memória por pessoa) e dos
// links postados (memória de links, 30 dias). Best-effort: nunca trava o lote.
function captureForMemory(items) {
  if (!memoryStore || !items?.length) return;
  try {
    const lastItem = items.at(-1);
    const guildId = lastItem.message.guildId;
    const channelId = lastItem.message.channelId;
    const windowRows = selectCaptureWindow(
      items.map((i) => ({
        id: i.message.id, authorId: i.message.author.id, authorName: displayName(i.message),
        content: i.content ?? i.message.cleanContent ?? '', timestamp: i.message.createdTimestamp,
      })),
      { targetUserId: lastItem.message.author.id, botId: client.user?.id },
    );
    storeCaptureMessages(memoryStore, windowRows, { guildId, channelId });
    if (guildId) {
      for (const item of items) {
        const urls = [...new Set((item.content ?? '').match(/https?:\/\/[^\s<>]+/g) ?? [])]
          .map((u) => u.replace(/[>)\].,;:!?]+$/, '')).filter(Boolean);
        for (const url of urls.slice(0, 5)) {
          memoryStore.addLink({
            guildId, topic: lastItem.channel?.name ? `#${lastItem.channel.name}` : null,
            summary: (item.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 120) || null,
            url, messageId: item.message.id, channelId, authorId: item.message.author.id,
          });
        }
      }
    }
  } catch (err) {
    logger.warn({ err }, 'falha ao capturar memória');
  }
}

// Runner para a destilação diária (sem sessão, modo web), usando o modelo
// padrão global do /model-default (config.model.web/effort.web, aplicado por
// applyDefaultModel) — não o modelo de visão nem o /model individual.
async function memoryRunModel(promptText) {
  const res = await backend.run({
    ...backend.buildRequest({
      mode: 'web', workDir: config.webDir, extraPrompt: '', prompt: promptText,
      noSession: true,
      model: config.model?.web ?? undefined,
      effort: config.effort?.web ?? undefined,
      runtime: {},
    }),
    cwd: config.webDir, bin: config.bin, timeoutMs: 120_000,
  });
  return res.text ?? '';
}

async function runMemoryAnalysis(dayISO) {
  if (!memoryStore) return { users: 0, analyzed: 0 };
  return analyzeDay({
    store: memoryStore, dayISO,
    runModel: memoryRunModel,
    onError: (msg) => logger.warn(msg),
  });
}

async function processBatch(items, run, feedback = null) {
  const { signal } = run;
  if (signal.aborted) return; // cancelado enquanto esperava na fila (o ⏳ já saiu no abort)
  captureForMemory(items);
  const { message: last, target, dm = false } = items.at(-1);
  const mode = resolveMode({ guildId: last.guildId, authorId: last.author.id }, config);
  const key = sessionKey({ guildId: last.guildId, isTarget: target, mode, userId: last.author.id });
  // Reserva síncrona (antes de qualquer await): se dois usuários chegam juntos
  // no mesmo canal, o primeiro assume a sessão principal e o segundo dispara em
  // paralelo via fork/efêmera sem janela de corrida.
  const sessionBusy = activeSessionKeys.has(key);
  const ownsPrimarySession = !sessionBusy;
  if (ownsPrimarySession) activeSessionKeys.add(key);
  try {
    await processBatchOwned({ items, run, feedback, last, target, dm, mode, key, sessionBusy, ownsPrimarySession });
  } finally {
    if (ownsPrimarySession) activeSessionKeys.delete(key);
  }
}

async function processBatchOwned({ items, run, feedback, last, target, dm, mode, key, sessionBusy, ownsPrimarySession }) {
  const { signal } = run;
  const where = whereOf(last);
  const { prompt: userPrompt } = userPromptStore.getState(last.author.id);
  // (sem reset por troca de prompt: ele e o perfil entram como bloco efêmero)
  // só a whitelist pode fazer o bot marcar/responder outra pessoa
  const mentions = target ? uniqueBy(items.flatMap((i) => i.mentions ?? []), (m) => m.id) : [];
  const now = Date.now();
  const hasSavedSession = Boolean(store.get(key));
  const forkSession = sessionBusy && hasSavedSession && Boolean(backend.supportsForkSession);
  const ephemeralSession = sessionBusy;
  const fresh = (!hasSavedSession || sessionResetReason(store.info(key), config.session, now) !== null) || (ephemeralSession && !forkSession);
  const marker = contextMarkerKey(key, last.channelId);
  // ⏳ postado no onFlush e busca de contexto do Discord rodam em paralelo.
  const [early, { full: fullContext, fresh: context }] = await Promise.all([
    feedback ? feedback.take() : Promise.resolve({ placeholder: null, queued: false }),
    fetchContext(items, fresh ? undefined : sentUpTo.get(marker)),
  ]);
  const dropEarly = () => void discardPlaceholder(early.placeholder);
  const forced = items.some((i) => i.replyToBot || i.mentionsBot);
  // No modo estrito, menção/reply só permite que a mensagem chegue ao modelo;
  // a própria mensagem ainda decide se há algo que mereça resposta. Exceção:
  // reply que só marca o bot e cita uma mensagem traz o pedido na citação.
  // Na conversa privada, toda mensagem é dirigida ao bot.
  const quoteRequest = items.some(isQuoteRequest);
  const forceReply = dm || quoteRequest || (forced && !config.mentionsAndRepliesOnly);
  // Fora do modo estrito, sem menção nem reply ao bot, o juiz local (CPU, sem
  // modelo) decide antes se vale gerar; recebe o contexto completo, não só o
  // novo. No modo estrito, a mensagem já foi filtrada na chegada.
  if (config.judge && !forced) {
    const verdict = judge({
      items: items.map((i) => ({ content: i.content, authorId: i.message.author.id, timestamp: i.message.createdTimestamp, replyToOther: Boolean(i.quoted) && !i.replyToBot })),
      context: fullContext,
      now: last.createdTimestamp,
      botId: client.user.id,
      names: [client.user.username, last.guild?.members.me?.displayName, 'bot'],
      dictionary,
      config: config.judge,
    });
    const detail = { canal: where, autor: displayName(last), pontos: `${verdict.own}+${verdict.contextBonus.toFixed(1)}=${verdict.total.toFixed(1)}`, sinais: verdict.hits };
    if (!verdict.reply) {
      logger.info(detail, 'juiz local: não responder');
      dropEarly();
      return;
    }
    logger.info(detail, 'juiz local: responder');
  }

  if (signal.aborted) {
    dropEarly();
    return;
  }
  const userId = last.author.id;
  // Modelo do autor: a escolha salva (/model) sobrepõe o padrão global do banco.
  // Escolha fora da lista atual (ex.: troca de backend) fica salva, mas esta
  // execução usa o modelo e esforço padrão do backend ativo.
  const savedChoice = modelStore?.get(last.author.id);
  const userEntry = entryByValue.get(savedChoice);
  const entry = userEntry ?? entryByValue.get(modelStore?.getDefault(backend.name));
  if (savedChoice && !userEntry) {
    logger.warn({ canal: where, autor: displayName(last), escolha: savedChoice }, 'escolha de modelo fora da lista atual: usando o padrão');
  }
  // Modelo gratuito (preço zero no catálogo) não gasta cota: vale mesmo com a
  // cota esgotada.
  const quota = userQuotaStore.get(userId);
  if (userId !== ADMIN_USER_ID && quota.spentUsd >= quota.limitUsd && !isFreeModel(entry?.model ?? config.model?.[mode])) {
    const freeHint = [...modelPrices.values()].some((p) => p.input === 0 && p.output === 0) ? ' Enquanto isso, você pode escolher um modelo gratuito (`:free`) no `/model`.' : '';
    await send(last, `Você atingiu sua cota mensal da categoria **${quota.tier}**. A cota renova no primeiro dia do próximo mês.${freeHint}`, { placeholder: early.placeholder });
    return;
  }
  if (fresh && !ephemeralSession) clearContextMarkers(key);

  const typing = startTyping(last.channel);
  // A primeira chamada ao modelo pode ser a análise de uma imagem.
  inflight.lock(run);
  // Placeholder ⏳: mensagem do bot editada com a resposta ao fim (a reação
  // ✅ na mensagem do usuário avisa que ela respondeu, já que editar não
  // notifica). Só para quem o feedback atende; falhou, o envio é reply normal.
  // O botão Parar fica no ⏳ enquanto gera e sai na edição final. Mandar a
  // mensagem tira o "digitando" do Discord, então ele é renovado logo em seguida.
  // O ⏳ antecipado (onFlush) é reaproveitado; sem ele, nasce aqui como antes.
  const stopRow = [stopButtonsRow()];
  const placeholder = early.placeholder ?? (shouldReact({ isTarget: target, mentionsBot: forced })
    ? await createPlaceholder(last, stopRow)
    : null);
  if (placeholder) typing.poke();
  // Narração de progresso no ⏳: edita o placeholder com frases humanas do
  // que o bot está fazendo (imagem, busca na web, leitura, pensando...) e,
  // quando o backend expõe o texto parcial, com a prévia da resposta sendo
  // escrita; a edição final da resposta substitui tudo ao fim. Sem
  // placeholder (ou se a edição falhar), o narrador fica mudo e nada muda.
  const progress = createProgressReporter(placeholder, { components: stopRow });
  // Saiu da fila: troca o "Na fila: …" por um status de quem já começou.
  if (early.queued) progress.reportStatus('Chegou a sua vez; estou lendo a conversa');
  const hasImage = items.some((item) =>
    ((item.message?.attachments?.size ?? item.message?.attachments?.length ?? 0) > 0)
    || /https?:\/\/\S+\.(?:png|jpe?g|gif|webp)(?:\?\S*)?/i.test(item.content ?? ''));
  if (hasImage) progress.reportStatus('Estou analisando a imagem');
  await Promise.all(items.map((item) => attachImages(item, where, fullContext).catch((err) => {
    logger.warn({ err, canal: where }, 'falha ao preparar imagens; seguindo sem elas');
  })));
  logger.info({ canal: where, autor: displayName(last), modo: mode, mensagens: items.length, contexto: context.length, sessao: forkSession ? `fork:${store.get(key)}` : ephemeralSession ? 'paralela' : (store.get(key) ?? 'nova') }, `gerando com ${entry ? choiceName(entry) : (config.model?.[mode] ?? 'padrão do CLI')}`);
  const started = Date.now();
  const requestedModel = entry?.model ?? config.model?.[mode] ?? null;
  const generationId = monitor.startGeneration({
    startedAt: started,
    backend: backend.name,
    mode,
    model: requestedModel,
    effort: entry ? entry.effort ?? null : config.effort?.[mode] ?? null,
    analyzedMessageCount: items.length + context.length,
  });
  const metricsEvents = createBackendMetricHandler({ monitor, generationId, backendName: backend.name, fallbackModel: requestedModel });
  let backendSucceeded = false;
  let registration = null;
  // Streaming: com o texto parcial do backend (partialText), o ⏳ vira a
  // prévia da resposta sendo escrita, já sem diretivas e sem um NO_REPLY a
  // meio caminho (streamingPreview). Mensagem nova do modelo zera a prévia;
  // ferramenta chamada depois de um texto intermediário volta a ser status.
  let showingText = false;
  const onEvent = (event, metadata) => {
    metricsEvents(event, metadata);
    const partial = backend.partialText?.(event);
    if (partial !== undefined) {
      const preview = streamingPreview(partial, { allowReplyTarget: target });
      if (preview) {
        showingText = true;
        progress.reportText(preview);
      } else if (partial === '') {
        showingText = false;
      }
    }
    const activity = backend.describeEvent(event);
    if (!activity) return;
    logger.info(`${backend.name}: ${activity}`);
    typing.poke(); // "digitando" enquanto ele pesquisa/usa ferramentas
    // Fim da mensagem com texto: a prévia já está na tela, não troca por status.
    if (activity === 'gerando resposta' && showingText) return;
    progress.reportActivity(activity); // ⏳ conta o que ele está fazendo
  };
  try {
    const commandCodeUsage = backend.name === 'commandcode'
      ? getCommandCodeUsageCached({ onError: (err) => logger.warn(`não consegui consultar o uso do Command Code em background (${err.message})`) })
      : null;
    const sessionBefore = store.get(key);
    const prompt = buildUserMessage({
      guildName: dm ? 'conversa privada (DM)' : last.guild.name,
      channelName: dm ? 'privado' : last.channel.name,
      authorName: displayName(last),
      items, context, mentions,
      indexed: target,
      referenceTimestamp: last.createdTimestamp,
      userPrompt: undefined, forceReply,
    });
    const ephemeralContext = [userPromptBlock(userPrompt), formatProfileForPrompt(memoryStore?.getProfile(userId) ?? null)].filter(Boolean).join('\n');
    const runtimeOverrides = { commandCodeUsage };
    if (mcpServer && mode === 'web') {
      const wired = runtimeWithMcp({ channel: last.channel, requesterId: userId, isAdmin: userId === ADMIN_USER_ID, beforeId: items[0].message.id });
      Object.assign(runtimeOverrides, wired.runtime);
      registration = wired;
    }
    const res = await askWithRetry({ key, mode, prompt, store, config, backend, onEvent, signal, now, messageCount: items.length + context.length, model: entry?.model, effort: entry ? entry.effort ?? null : undefined, ephemeralContext, forkSession, ephemeralSession, runtimeOverrides });
    backendSucceeded = !res.isError;
    // Limpeza única das diretivas: [responder: #n] (só vale para alvo) e
    // [reagir: ...] saem do texto postado em qualquer lote; o NO_REPLY é
    // lido do texto já limpo, então "[reagir: 😂] NO_REPLY" é só reação.
    const parsed = parseDirective(res.text, { allowReplyTarget: target });
    const noReply = backendSucceeded && isNoReply(parsed.text);
    if (!metricsEvents.hasTokenEvents(res.attemptNumber)) {
      for (const [index, usage] of (res.tokenUsage ?? []).entries()) {
        monitor.recordTokenUsage({
          generationId,
          sourceKey: `${backend.name}:result:${index}`,
          granularity: 'generation',
          measuredAt: Date.now(),
          ...usage,
          model: usage.model ?? requestedModel,
        });
      }
    }
    monitor.finishGeneration({
      id: generationId,
      finishedAt: Date.now(),
      modelSucceeded: !res.isError,
      outcome: res.isError ? 'failed' : noReply ? 'no_reply' : 'awaiting_reply',
    });
    if (ownsPrimarySession) {
      if (!fresh && !res.sessionReset && res.sessionId && res.sessionId !== sessionBefore) {
        // O CLI perdeu a sessão e abriu outra só com este lote: o próximo lote
        // precisa levar o contexto completo novamente.
        clearContextMarkers(key);
      } else {
        sentUpTo.set(marker, latestMarker([...items.map((item) => item.message), ...context]));
      }
    }
    const elapsed = ((Date.now() - started) / 1000).toFixed(1);
    if (res.sessionReset) logger.info(`sessão reiniciada automaticamente (${res.sessionReset})`);
    const stats = { segundos: elapsed, turnos: res.numTurns, custoEstimadoUsd: res.costUsd, mensagensNaSessao: store.info(key)?.messages };
    if (res.isError) {
      logger.error({ ...stats, subtype: res.subtype }, `${backend.name} retornou erro: ${preview(res.text)}`);
      await progress.stop();
      await send(last, formatFriendlyError(), { mentions: items.flatMap((i) => i.mentions ?? []), placeholder }).catch(() => {});
      if (shouldReact({ isTarget: target, mentionsBot: forced })) void markError(last, client.user.id);
      return;
    }
    // Reação expressiva do modelo ([reagir: ...], já fora do texto): na
    // mensagem do lote ou na #n do contexto, inclusive quando o resto é
    // NO_REPLY. Fica ao lado do ✅ de fim.
    if (parsed.reactEmoji && reactionsEnabledFor(userId)) {
      const reactTarget = parsed.reactTo
        ? await resolveReplyTarget(last.channel, context[parsed.reactTo - 1], parsed.reactTo)
        : last;
      void addExpressiveReaction(reactTarget ?? last, parsed.reactEmoji);
      logger.info({ canal: where, autor: displayName(last) }, `reação do modelo: ${parsed.reactEmoji}${parsed.reactTo ? ` na #${parsed.reactTo}` : ''}`);
    }
    if (noReply) {
      logger.info({ canal: where, autor: displayName(last), ...stats }, `${backend.name} decidiu não responder`);
      await progress.stop();
      void discardPlaceholder(placeholder);
    } else {
      const { replyTo, text } = parsed;
      const replyMessage = replyTo ? await resolveReplyTarget(last.channel, context[replyTo - 1], replyTo) : null;
      logger.info({ ...stats, chars: text.length, respondendoA: replyMessage ? `#${replyTo}` : undefined }, 'enviando para o discord');
      // A resposta final não tem Parar: a edição do ⏳ tira o botão.
      let components = [];
      if (last.guildId && !last.channel?.isThread?.() && text.length > 1800) {
        components = [threadButtonsRow()];
        logger.info({ canal: where, chars: text.length }, 'resposta longa: sugerindo thread com botão (sem criar automaticamente)');
      }
      // Com placeholder, a resposta edita a mensagem ⏳ (salvo reply a outra
      // pessoa do contexto, que precisa ser mensagem nova para marcar; aí o
      // ⏳ sai de cena agora para não ficar órfão).
      await progress.stop();
      if (replyMessage) void discardPlaceholder(placeholder);
      const sentOk = await send(replyMessage ?? last, text, { mentions, components, placeholder: replyMessage ? null : placeholder });
      if (!sentOk) {
        monitor.setGenerationOutcome(generationId, 'delivery_failed');
        void discardPlaceholder(placeholder);
        return;
      }
      monitor.markReplied({ id: generationId });
      if (shouldReact({ isTarget: target, mentionsBot: forced })) void markDone(last, client.user.id);
      logger.info('resposta enviada');
    }
    const analyzedImages = items.flatMap((item) => item.images).filter((image) => 'description' in image);
    // Preço do modelo usado (lista do CLI); registro sem modelo = o pedido.
    const priceOf = (model) => modelPrices.get(String(model ?? requestedModel ?? '').toLowerCase()) ?? null;
    const costUsd = [res, ...analyzedImages].reduce((sum, result) => sum + estimateCostUsd(result, quotaSettings.rates, priceOf), 0);
    try {
      userQuotaStore.addUsage(userId, costUsd);
    } catch (err) {
      logger.error({ err, userId, costUsd }, 'falha ao registrar consumo da cota');
    }
  } catch (err) {
    if (err.name === 'AbortError') {
      if (backendSucceeded) monitor.setGenerationOutcome(generationId, 'delivery_cancelled');
      else monitor.finishGeneration({ id: generationId, modelSucceeded: false, outcome: 'cancelled' });
      logger.info({ canal: where, segundos: ((Date.now() - started) / 1000).toFixed(1) }, 'geração descartada');
      await progress.stop();
      void discardPlaceholder(placeholder);
      return;
    }
    if (backendSucceeded) monitor.setGenerationOutcome(generationId, 'delivery_failed');
    else monitor.finishGeneration({ id: generationId, modelSucceeded: false, outcome: 'failed' });
    logger.error({ err }, 'falha ao gerar resposta');
    await progress.stop();
    await send(last, formatFriendlyError(err), { mentions: items.flatMap((i) => i.mentions ?? []), placeholder }).catch(() => {});
    if (shouldReact({ isTarget: target, mentionsBot: forced })) void markError(last, client.user.id);
  } finally {
    typing.stop();
    registration?.cleanup?.();
  }
}

// Mensagem #n do contexto que o Claude pediu para responder; null (e log) se
// o índice não existe ou a mensagem sumiu, e aí a resposta vai para quem pediu.
async function resolveReplyTarget(channel, entry, index) {
  if (!entry) {
    logger.warn(`claude pediu [responder: #${index}], que não existe no contexto; respondendo a quem pediu`);
    return null;
  }
  try {
    return await channel.messages.fetch(entry.id);
  } catch (err) {
    logger.warn(`mensagem #${index} inacessível (${err.message}); respondendo a quem pediu`);
    return null;
  }
}

// Últimas mensagens do canal antes do lote, para o Claude entender o assunto.
// A seleção une até 10 do canal, 5 do autor que chamou o bot e 5 do próprio
// bot; por deduplicação, o total fica entre 10 e 20 quando há histórico.
// Devolve { full, fresh }: `full` é a seleção completa (para o juiz e imagens,
// que não têm sessão); `fresh` só contém mensagens posteriores ao marcador da
// sessão neste canal.
async function fetchContext(items, after) {
  if (CONTEXT.channel <= 0 && CONTEXT.author <= 0) return { full: [], fresh: [] };
  const first = items[0].message;
  try {
    const fetched = await first.channel.messages.fetch({ limit: Math.min(100, CONTEXT.fetch), before: first.id });
    const history = fetched.map((m) => ({
      id: m.id,
      authorId: m.author.id,
      authorName: displayName(m),
      content: (m.cleanContent ?? '').slice(0, 200),
      timestamp: m.createdTimestamp,
    }));
    const select = (list) => selectContext(list, {
      channel: CONTEXT.channel,
      author: CONTEXT.author,
      // client.user.id garante as últimas `CONTEXT.author` respostas do próprio
      // bot no contexto, mesmo se elas não estiverem entre as últimas do canal.
      authorIds: [first.author.id, client.user.id],
      excludeIds: items.map((i) => i.message.id),
    });
    const full = select(history);
    return { full, fresh: after ? select(history.filter((m) => isAfter(m, after))) : full };
  } catch (err) {
    logger.warn(`não consegui ler o histórico do canal (${err.message}); seguindo sem contexto`);
    return { full: [], fresh: [] };
  }
}

// IDs do Discord são snowflakes e preservam a ordem, inclusive quando duas
// mensagens recebem o mesmo createdTimestamp. O timestamp fica como fallback
// para objetos de teste ou mensagens sem id numérico.
function isAfter(message, marker) {
  try {
    return BigInt(message.id) > BigInt(marker.id);
  } catch {
    return message.timestamp > marker.timestamp;
  }
}

function latestMarker(messages) {
  return messages.reduce((latest, message) => (!latest || isAfter(message, latest)
    ? { id: message.id, timestamp: message.createdTimestamp ?? message.timestamp }
    : latest), null);
}

// Indicador "digitando" dura ~10 s por envio: renova a cada 8 s enquanto o
// lote roda, e na hora (poke) a cada atividade do Claude.
// Teto: duas tentativas no tempo limite do backend mais folga para imagens e
// envio. Passou disso sem stop(), algo vazou: para e avisa no log.
function startTyping(channel) {
  const startedAt = Date.now();
  const maxMs = config.timeoutMs * 2 + 3 * 60_000;
  let stopped = false;
  let timer = null;
  const stop = () => { stopped = true; clearInterval(timer); };
  const tick = () => {
    if (stopped) return;
    if (Date.now() - startedAt > maxMs) {
      logger.warn({ canal: channel.name ? `#${channel.name}` : 'DM', minutos: Math.round(maxMs / 60_000) }, 'digitando da geração passou do teto sem terminar: parando');
      stop();
      return;
    }
    channel.sendTyping().catch((err) => logger.warn(`digitando falhou: ${err.message}`));
  };
  tick();
  timer = setInterval(tick, 8_000);
  return { stop, poke: tick };
}

async function send(message, text, { mentions = [], components, embeds, placeholder } = {}) {
  const chunks = splitMessage(text);
  if (!embeds && chunks.length === 0) return false;
  // Só as pessoas citadas do lote podem ser pingadas pelo texto gerado (nunca
  // parse livre de usuários, que deixaria uma página maliciosa marcar qualquer um).
  const allowedMentions = { parse: [], users: [...new Set(mentions.map((m) => m.id).filter(Boolean))], repliedUser: true };
  const flags = MessageFlags.SuppressEmbeds;
  const first = { content: chunks[0] ?? '', allowedMentions, flags };
  if (embeds) first.embeds = embeds;
  // Com placeholder, components ausente vira [] para tirar o Parar dele na edição.
  if (components || placeholder) first.components = components ?? [];
  // Placeholder ⏳ presente: a 1ª parte edita essa mensagem (sem nova
  // notificação — por isso o ✅ na mensagem do usuário); falhou a edição,
  // cai no reply normal abaixo. Consumido hoje, o placeholder sai de cena
  // em qualquer desfecho: editou, vira a resposta; não editou, é apagado
  // para não ficar um ⏳ órfão ao lado da resposta normal.
  const edited = placeholder ? await editPlaceholder(placeholder, first) : false;
  if (placeholder && !edited) void discardPlaceholder(placeholder);
  if (!edited) {
    try {
      await message.reply(first);
    } catch (err) {
      // Mensagem original apagada durante o processamento: manda no canal mesmo assim
      logger.warn(`reply falhou (${err.message}); enviando no canal`);
      await message.channel.send(first);
    }
  }
  for (const chunk of chunks.slice(1)) {
    await message.channel.send({ content: chunk, allowedMentions, flags });
  }
  return true;
}

const uniqueBy = (list, keyOf) => [...new Map(list.map((x) => [keyOf(x), x])).values()];
const whereOf = (message) => (message.guild ? `${message.guild.name} #${message.channel.name}` : 'DM');
const displayName = (message) => message.member?.displayName ?? message.author.displayName;
// Cargos do membro: GuildMember (cache de roles) ou, em interações sem cache, lista de ids.
const roleIds = (member) => (Array.isArray(member?.roles) ? member.roles : [...(member?.roles?.cache?.keys() ?? [])]);
const oneLine = (text) => (text ?? '').replace(/\s+/g, ' ');
const preview = (text) => oneLine(text).slice(0, 80);

function formatUtc(timestamp) {
  return new Date(timestamp).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}

function formatUtcHour(timestamp) {
  return new Date(timestamp).toISOString().slice(0, 13).replace('T', ' ') + 'h UTC';
}

function formatDuration(milliseconds) {
  if (milliseconds < 1_000) return `${milliseconds} ms`;
  const totalSeconds = Math.floor(milliseconds / 1_000);
  if (totalSeconds < 60) return `${(milliseconds / 1_000).toFixed(1)} s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) return `${totalMinutes}m ${seconds}s`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours < 24) return `${hours}h ${minutes}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

function formatAggregate(value, records) {
  return records > 0 ? String(value) : '—';
}

function paginateMetrics(lines) {
  const pages = [];
  let page = '';
  for (const source of lines) {
    const line = source.length > 1_800 ? `${source.slice(0, 1_797)}...` : source;
    const next = page ? `${page}\n\n${line}` : line;
    if (next.length > 1_900 && page) {
      pages.push(page);
      page = line;
    } else {
      page = next;
    }
  }
  if (page) pages.push(page);
  return pages;
}

client.login(token).catch((err) => {
  logger.error(`falha no login do Discord: ${err.message}`);
  shuttingDown = true;
  clearInterval(monitorSampler);
  clearInterval(memoryTimer);
  monitor.finishConnectionEpisode({ endedAt: Date.now(), reason: 'shutdown' });
  monitor.closeOpenOutages({ endedAt: Date.now(), reason: 'shutdown' });
  monitor.close();
  process.exitCode = 1;
  client.destroy();
});
