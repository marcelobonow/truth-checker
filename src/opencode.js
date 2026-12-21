import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { createAcpClient } from './acp-client.js';
import { prependRuntimeInfo } from './runtime-prompt.js';
import { systemPrompt } from './prompts.js';
import { runCli } from './runner.js';

// Backend OpenCode (`opencode acp` no modo ACP persistente, ou `opencode run --format json`
// no modo CLI). O transporte é escolhido por OPENCODE_TRANSPORT ('acp' | 'cli', padrão 'acp').
//
// - ACP: mantém processos `opencode acp` aquecidos por (bin, modo, cwd, instruções),
//   um por geração simultânea,
//   eliminando o cold start por mensagem, com streaming de texto/raciocínio/ferramentas
//   via `session/update` e cancelamento via `session/cancel`.
// - CLI: executa `opencode run --format json` sob demanda, passando a configuração
//   efêmera (instruções, permissões e MCP) via `OPENCODE_CONFIG_CONTENT`.

export const name = 'opencode';
export const supportsUsage = false;
export const supportsForkSession = true;

export function webDir(root) {
  return path.join(root, 'opencode', 'web');
}

export function resolveBin(env = process.env) {
  return env.OPENCODE_BIN || 'opencode';
}

export function resolveTransport(env = process.env) {
  const raw = String(env.OPENCODE_TRANSPORT ?? 'acp').trim().toLowerCase();
  return raw === 'cli' ? 'cli' : 'acp';
}

export function buildPermissions(mode) {
  if (mode === 'full') return { '*': 'allow' };
  if (mode === 'vision') return { '*': 'deny', read: 'allow' };
  return {
    '*': 'deny',
    webfetch: 'allow',
    websearch: 'allow',
    'discord_*': 'allow',
    'mcp__discord__*': 'allow',
  };
}

// Config inline passada via OPENCODE_CONFIG_CONTENT (deep-merge nativo do OpenCode).
export function buildOpencodeConfig({ mode = 'web', instructionFile = null, mcpUrl = null, model = null } = {}) {
  const cfg = {
    permission: buildPermissions(mode),
  };
  if (instructionFile) cfg.instructions = [instructionFile];
  if (model) cfg.model = model;
  if (mode === 'web' && mcpUrl) {
    cfg.mcp = {
      discord: {
        type: 'remote',
        url: mcpUrl,
        enabled: true,
      },
    };
  }
  return cfg;
}

export function buildArgs({ mode = 'web', sessionId, forkSession = false, model, effort, imageFile }) {
  if (!['web', 'full', 'vision'].includes(mode)) throw new Error(`modo desconhecido: ${mode}`);
  const args = ['run', '--format', 'json'];
  if (model) {
    const modelArg = effort != null && effort !== '' && !String(model).includes('#')
      ? `${model}#${effort}`
      : model;
    args.push('-m', modelArg);
  }
  if (sessionId && mode !== 'vision') {
    args.push('-s', sessionId);
    if (forkSession) args.push('--fork');
  }
  if (mode === 'vision' && imageFile) args.push('-f', imageFile);
  return args;
}

function opencodeInstructions({ mode, workDir, extraPrompt }) {
  const prompt = systemPrompt({ mode, workDir, extraPrompt });
  if (mode !== 'vision') return prompt;
  return prompt.replace('Leia o arquivo indicado com a ferramenta de leitura', 'Analise a imagem anexada ou leia o arquivo indicado com a ferramenta de leitura');
}

export function buildRequest({ mode = 'web', sessionId, forkSession = false, workDir, extraPrompt, model, effort, maxTurns, runtime, prompt, imageFile, transport }) {
  prompt = prependRuntimeInfo(prompt, { backend: 'opencode', mode, model, effort, maxTurns, runtime });
  return {
    args: buildArgs({ mode, sessionId, forkSession, model, effort, imageFile }),
    prompt,
    mode,
    sessionId,
    forkSession: Boolean(forkSession && sessionId && mode !== 'vision'),
    model: model ?? null,
    effort: effort === undefined ? null : effort,
    instructions: opencodeInstructions({ mode, workDir, extraPrompt }),
    mcpUrl: mode === 'web' ? (runtime?.mcpUrl ?? null) : null,
    imageFile: mode === 'vision' ? (imageFile ?? null) : null,
    transport: transport ?? resolveTransport(),
  };
}

export function parseLine(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function tokenNumber(value) {
  return value == null || !Number.isFinite(Number(value)) ? null : Number(value);
}

function stepUsageRecord(part, fallbackModel = null) {
  const tokens = part?.tokens;
  if (!tokens || typeof tokens !== 'object') return null;
  const input = tokenNumber(tokens.input);
  const output = tokenNumber(tokens.output);
  const cacheRead = tokenNumber(tokens.cache?.read ?? tokens.cacheRead);
  const cacheWrite = tokenNumber(tokens.cache?.write ?? tokens.cacheWrite);
  if ([input, output, cacheRead, cacheWrite].every((v) => v == null)) return null;
  const totalInput = [input, cacheRead, cacheWrite].some((v) => v != null)
    ? Number(input ?? 0) + Number(cacheRead ?? 0) + Number(cacheWrite ?? 0)
    : null;
  return {
    model: part.model ?? fallbackModel ?? null,
    inputTokens: totalInput,
    outputTokens: output,
    cacheReadInputTokens: cacheRead,
    cacheCreationInputTokens: cacheWrite,
  };
}

// Parseia a saída NDJSON do `opencode run --format json`.
export function parseResult(stdout) {
  const events = stdout.split('\n').map(parseLine).filter(Boolean);
  if (events.length === 0) throw new Error(`saída do opencode sem eventos JSON: ${stdout.slice(0, 500)}`);

  const lastError = events.findLast((e) => e.type === 'error');
  if (lastError) {
    const msg = lastError.error?.data?.message ?? lastError.error?.message ?? lastError.message ?? 'opencode retornou erro';
    throw new Error(String(msg));
  }

  let sessionId;
  let numTurns = 0;
  let currentTurnText = [];
  let lastNonEmptyText = '';
  const tokenUsage = [];
  let costSum = 0;
  let hasCost = false;
  let contextTokens = 0;

  for (const event of events) {
    const sid = event.sessionID ?? event.sessionId ?? event.part?.sessionID;
    if (sid) sessionId = sid;

    if (event.type === 'step_start') {
      numTurns++;
      currentTurnText = [];
    } else if (event.type === 'text') {
      const chunk = event.part?.text ?? event.text ?? '';
      if (typeof chunk === 'string' && chunk) {
        currentTurnText.push(chunk);
        lastNonEmptyText = currentTurnText.join('');
      }
    } else if (event.type === 'tool_use') {
      // Ferramenta após texto intermediário: o texto final virá num step seguinte.
      currentTurnText = [];
    } else if (event.type === 'step_finish') {
      const rec = stepUsageRecord(event.part);
      if (rec) {
        tokenUsage.push(rec);
        contextTokens = rec.inputTokens ?? contextTokens;
      }
      if (Number.isFinite(event.part?.cost)) {
        costSum += Number(event.part.cost);
        hasCost = true;
      }
    }
  }

  const finalText = currentTurnText.length > 0 ? currentTurnText.join('') : lastNonEmptyText;
  return {
    text: finalText,
    sessionId,
    isError: false,
    subtype: 'success',
    numTurns: numTurns || (tokenUsage.length > 0 ? tokenUsage.length : undefined),
    costUsd: hasCost ? costSum : undefined,
    tokenUsage,
    contextTokens,
  };
}

const TOOL_ACTIVITY = {
  websearch: (i) => `procurando na web: "${i.query ?? ''}"`,
  web_search: (i) => `procurando na web: "${i.query ?? ''}"`,
  webfetch: (i) => `lendo página: ${i.url ?? ''}`,
  web_fetch: (i) => `lendo página: ${i.url ?? ''}`,
  bash: (i) => `executando comando: ${String(i.command ?? '').slice(0, 120)}`,
  shell: (i) => `executando comando: ${String(i.command ?? '').slice(0, 120)}`,
  read: (i) => `lendo arquivo: ${i.filePath ?? i.file_path ?? i.path ?? ''}`,
  edit: (i) => `editando arquivo: ${i.filePath ?? i.file_path ?? i.path ?? ''}`,
  write: (i) => `editando arquivo: ${i.filePath ?? i.file_path ?? i.path ?? ''}`,
  discord_list_servers: () => 'listando servidores do Discord',
  discord_list_channels: () => 'listando canais do Discord',
  discord_history_list: (i) => `lendo mensagens antigas: "${i.query ?? ''}"`,
  discord_history_read: () => 'lendo mensagens antigas',
  discord_memory_links_list: (i) => `consultando memória de links: "${i.query ?? ''}"`,
  discord_memory_links_read: (i) => `lendo memória de links: "${i.topic ?? ''}"`,
  mcp__discord__list_servers: () => 'listando servidores do Discord',
  mcp__discord__list_channels: () => 'listando canais do Discord',
  mcp__discord__history_list: (i) => `lendo mensagens antigas: "${i.query ?? ''}"`,
  mcp__discord__history_read: () => 'lendo mensagens antigas',
  mcp__discord__memory_links_list: (i) => `consultando memória de links: "${i.query ?? ''}"`,
  mcp__discord__memory_links_read: (i) => `lendo memória de links: "${i.topic ?? ''}"`,
};

function describeTool(toolName, input = {}) {
  if (!toolName) return null;
  const key = String(toolName).toLowerCase();
  const describe = TOOL_ACTIVITY[key] ?? TOOL_ACTIVITY[toolName];
  if (describe) return describe(input ?? {});
  return `usando ferramenta ${toolName}`;
}

export function describeEvent(event) {
  if (!event || typeof event !== 'object') return null;

  if (event.type === 'acp_warning') return event.message ?? null;

  // Eventos ACP (`session/update` normalizado pelo runner ACP)
  if (event.type === 'acp_update' && event.update) {
    const u = event.update;
    const retry = providerRetry(u);
    if (retry) {
      const status = retry.error?.status;
      const reason = status === 429 ? 'limite de uso do provedor' : `provedor do modelo falhou${status ? ` (HTTP ${status})` : ''}`;
      return `${reason}; aguardando a tentativa ${retry.attempt}`;
    }
    if (u.sessionUpdate === 'agent_thought_chunk') return 'pensando';
    if (u.sessionUpdate === 'agent_message_chunk') return 'gerando resposta';
    if (u.sessionUpdate === 'tool_call') {
      return describeTool(u.name ?? u.title ?? u.kind, u.rawInput ?? u.input ?? {});
    }
    if (u.sessionUpdate === 'tool_call_update' && (u.status === 'in_progress' || u.status === 'pending')) {
      return describeTool(u.name ?? u.title ?? u.kind, u.rawInput ?? u.input ?? {});
    }
    return null;
  }

  // Eventos CLI (`opencode run --format json`)
  if (event.type === 'reasoning') return 'pensando';
  if (event.type === 'tool_use') {
    const toolName = event.part?.tool ?? event.tool;
    const input = event.part?.state?.input ?? event.input ?? {};
    return describeTool(toolName, input);
  }
  if (event.type === 'text') {
    const text = event.part?.text ?? event.text ?? '';
    return typeof text === 'string' && text.trim() ? 'gerando resposta' : null;
  }
  return null;
}

// O OpenCode repete sozinho as falhas do provedor (429/5xx) e avisa cada espera
// em `session_info_update`: { attempt (a próxima), nextRetryAt, error }. null
// quando o update não é isso ou quando a espera acabou.
function providerRetry(update) {
  return update?.sessionUpdate === 'session_info_update' ? (update._meta?.['opencode/retry'] ?? null) : null;
}

// Teto das repetições do OpenCode, que sozinho insiste sem limite prático:
// desiste ao agendar a tentativa seguinte a esta ou uma espera longa demais.
const PROVIDER_MAX_ATTEMPTS = 4;
const PROVIDER_MAX_WAIT_MS = 30_000;

export function providerRetryError(retry, now = Date.now()) {
  if (!retry) return null;
  const parsed = Date.parse(retry.nextRetryAt ?? '');
  const waitMs = Number.isFinite(parsed) ? Math.max(0, parsed - now) : 0;
  if (!(retry.attempt > PROVIDER_MAX_ATTEMPTS) && waitMs <= PROVIDER_MAX_WAIT_MS) return null;
  const { status, type, message } = retry.error ?? {};
  const err = new Error(`provedor do modelo falhou ${Math.max(1, Number(retry.attempt) - 1 || 1)}x${status ? ` (HTTP ${status})` : ''}: ${message ?? type ?? 'erro desconhecido'}`);
  err.code = 'PROVIDER_RETRY';
  err.data = { status, errorName: type, retryAfterMs: waitMs };
  return err;
}

// Prévia de texto acumulado para streaming no Discord (ACP e CLI).
export function partialText(event) {
  if (!event || typeof event !== 'object') return undefined;
  if (event.type === 'acp_message_start' || event.type === 'step_start') return '';
  if (event.type === 'acp_text' && typeof event.text === 'string') return event.text;
  if (event.type === 'text') {
    const text = event.part?.text ?? event.text;
    return typeof text === 'string' ? text : undefined;
  }
  return undefined;
}

const RESUME_FAILURE = /(?:session|ses_[^\s"']+)[^\n]{0,120}(?:not found|does not exist|missing|invalid)|(?:not found|does not exist)[^\n]{0,120}session/i;

export function isSessionMissing(err) {
  return RESUME_FAILURE.test(`${err?.stderr ?? ''}\n${err?.message ?? ''}`);
}

export function defaultCatalogPath(home = os.homedir(), env = process.env) {
  const cacheRoot = env.XDG_CACHE_HOME || path.join(home, '.cache');
  return path.join(cacheRoot, 'opencode', 'models.json');
}

export function readCatalog(filePath = defaultCatalogPath()) {
  if (!filePath) return null;
  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

function extractEfforts(meta) {
  const options = Array.isArray(meta?.reasoning_options) ? meta.reasoning_options : [];
  const effortOpt = options.find((opt) => opt?.type === 'effort' && Array.isArray(opt.values));
  return effortOpt ? effortOpt.values.map(String) : [];
}

// Parseia a saída de `opencode models` (uma linha `provider/model` por modelo)
// e enriquece com esforços, nomes e preços do catálogo em cache (`models.json`).
export function parseListedModels(stdout, catalog = null) {
  const ids = [];
  for (const raw of String(stdout ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const match = /^([a-z0-9._-]+\/[a-z0-9._:/-]+)(?:\s|$)/i.exec(line);
    if (match) ids.push(match[1]);
  }
  return [...new Set(ids)].map((id) => {
    const slash = id.indexOf('/');
    const provider = slash > 0 ? id.slice(0, slash) : null;
    const shortName = slash > 0 ? id.slice(slash + 1) : id;
    const meta = provider ? (catalog?.[provider]?.models?.[shortName] ?? null) : null;
    const cost = meta?.cost;
    const hasZeroCost = cost && cost.input === 0 && cost.output === 0;
    const isFree = /(?::free|-free)$/i.test(id) || Boolean(hasZeroCost);
    const baseLabel = meta?.name || shortName;
    const label = isFree && !/\[free\]/i.test(baseLabel) ? `${baseLabel} [free]` : baseLabel;
    return {
      id,
      label,
      group: provider,
      efforts: extractEfforts(meta),
      inputCost: Number.isFinite(cost?.input) ? cost.input : (isFree ? 0 : null),
      outputCost: Number.isFinite(cost?.output) ? cost.output : (isFree ? 0 : null),
      cacheReadCost: Number.isFinite(cost?.cache_read) ? cost.cache_read : (isFree ? 0 : null),
    };
  });
}

// Esforços de um `configOptions` ACP: a opção `effort` (category thought_level)
// lista os níveis do modelo atual da sessão, mais "default" (= sem esforço).
export function effortsFromConfigOptions(configOptions) {
  const opt = (Array.isArray(configOptions) ? configOptions : [])
    .find((o) => o?.id === 'effort' || o?.category === 'thought_level');
  if (!opt || !Array.isArray(opt.options)) return null;
  return opt.options.map((o) => String(o?.value ?? '')).filter((v) => v && v !== 'default');
}

const currentOption = (configOptions, match) => (Array.isArray(configOptions) ? configOptions : []).find(match)?.currentValue;
const currentModel = (configOptions) => currentOption(configOptions, (o) => o?.id === 'model');
const currentEffort = (configOptions) => currentOption(configOptions, (o) => o?.id === 'effort' || o?.category === 'thought_level');

function modelUnavailableError(model, cause) {
  // Texto reconhecido por formatFriendlyError (bridge.js) e sem "session".
  const err = new Error(`modelo não encontrado no OpenCode: ${model}`, { cause });
  err.code = 'MODEL_UNAVAILABLE';
  return err;
}

// Deixa a sessão no modelo pedido e devolve o `configOptions` resultante. Se o
// OpenCode recusar, lança: responder com o modelo anterior esconderia a falha.
async function applyModel(client, { sessionId, model, configOptions }, opts) {
  if (!model || currentModel(configOptions) === model) return configOptions;
  let res;
  try {
    res = await client.setConfigOption({ sessionId, configId: 'model', value: model }, opts);
  } catch (err) {
    if (err?.code === -32602) throw modelUnavailableError(model, err);
    if (err?.code !== -32601) throw err;
    // Versão sem set_config_option: usa session/set_model.
    res = await client.setModel({ sessionId, modelId: model }, opts);
    if (res === null) throw modelUnavailableError(model, err);
  }
  const applied = currentModel(res?.configOptions);
  if (applied !== undefined && applied !== model) throw modelUnavailableError(model);
  return res?.configOptions ?? configOptions;
}

// Deixa a sessão no esforço pedido (vazio = padrão do modelo). Roda depois do
// modelo, porque trocar de modelo volta o esforço para "default". Devolve um
// aviso quando não deu para aplicar, ou null.
async function applyEffort(client, { sessionId, model, effort, configOptions }, opts) {
  const wanted = effort == null || effort === '' ? 'default' : String(effort);
  const available = effortsFromConfigOptions(configOptions);
  // Sem configOptions (versão antiga) não dá para saber: tenta aplicar.
  const supported = wanted === 'default' || !Array.isArray(configOptions) || Boolean(available?.includes(wanted));
  const target = supported ? wanted : 'default';
  const current = currentEffort(configOptions) ?? 'default';
  const unsupported = supported ? null : `esforço "${wanted}" não existe em ${model ?? 'modelo padrão'}; usando o padrão do modelo`;
  if (current === target) return unsupported;
  let res;
  try {
    res = await client.setConfigOption({ sessionId, configId: 'effort', value: target }, opts);
  } catch (err) {
    if (typeof err?.code !== 'number') throw err; // cancelado, travado ou processo encerrado
    return `esforço "${target}" recusado pelo OpenCode (${err.message})`;
  }
  const applied = currentEffort(res?.configOptions);
  if (applied !== undefined && applied !== target) return `esforço "${target}" não foi aplicado; o OpenCode manteve "${applied}"`;
  return unsupported;
}

// Consulta os esforços reais de cada modelo pelo `opencode acp`: abre uma
// sessão descartável, troca o modelo e lê a opção `effort` devolvida. O
// models.json em cache pode estar desatualizado (modelos novos ficam sem
// esforço). Retorna Map<id, efforts[]> só com os modelos que responderam.
export async function probeAcpEfforts({ bin, ids, cwd = os.tmpdir(), timeoutMs = 60_000, spawnImpl } = {}) {
  const client = createAcpClient({ bin, args: ['acp'], cwd, env: process.env, label: 'opencode-models', spawnImpl });
  const result = new Map();
  try {
    const opts = { timeoutMs: Math.min(timeoutMs, 30_000) };
    const session = await client.newSession({ cwd, mcpServers: [] }, opts);
    if (!session?.sessionId) return result;
    for (const id of ids) {
      const res = await client.setConfigOption({ sessionId: session.sessionId, configId: 'model', value: id }, opts).catch(() => null);
      const efforts = effortsFromConfigOptions(res?.configOptions);
      if (efforts) result.set(id, efforts);
    }
    return result;
  } finally {
    client.close();
  }
}

export async function listModels({ bin, timeoutMs = 60_000, catalogPath = defaultCatalogPath(), probeEfforts = probeAcpEfforts }, execImpl = execFile) {
  const args = ['models'];
  const [file, fileArgs] = /\.m?js$/i.test(bin) ? [process.execPath, [bin, ...args]] : [bin, args];
  const stdout = await new Promise((resolve, reject) => {
    execImpl(file, fileArgs, { timeout: timeoutMs, windowsHide: true, maxBuffer: 10 * 1024 * 1024 }, (err, out) => (err ? reject(err) : resolve(String(out))));
  });
  const catalog = readCatalog(catalogPath);
  const models = parseListedModels(stdout, catalog);
  if (models.length === 0) throw new Error(`opencode models não retornou modelos: ${stdout.slice(0, 300)}`);
  // Esforços via ACP têm prioridade; falha na consulta mantém os do catálogo.
  const live = probeEfforts
    ? await probeEfforts({ bin, ids: models.map((m) => m.id), timeoutMs }).catch(() => null)
    : null;
  if (live) for (const model of models) if (live.has(model.id)) model.efforts = live.get(model.id);
  return { models, catalogFound: Boolean(catalog) || Boolean(live?.size) };
}

// ---- Pool de clientes ACP persistentes ----
// Mantém processos `opencode acp` aquecidos por (bin, mode, cwd, hash das instruções).
// Cada processo atende uma geração por vez: o OpenCode registra os servidores MCP
// por nome no processo inteiro, então duas sessões juntas usariam o escopo (URL
// com token) uma da outra.
const acpPool = new Map(); // chave -> entries
const SPARE_IDLE_MS = 5 * 60_000; // processo extra ocioso por isso é encerrado

function hashText(text) {
  return crypto.createHash('sha1').update(String(text ?? '')).digest('hex').slice(0, 12);
}

function allowPermissionForMode(mode, params) {
  const options = Array.isArray(params?.options) ? params.options : [];
  const pick = (kinds) => options.find((opt) => kinds.includes(opt?.kind));
  const select = (opt) => (opt?.optionId ? { outcome: { outcome: 'selected', optionId: opt.optionId } } : { outcome: { outcome: 'cancelled' } });

  if (mode === 'full') {
    return select(pick(['allow_once', 'allow_always']) ?? options[0]);
  }
  const toolName = String(params?.toolCall?.title ?? params?.toolCall?.name ?? params?.toolCall?.kind ?? '').toLowerCase();
  const allowed = mode === 'vision'
    ? toolName === 'read' || toolName.startsWith('read ')
    : /^(webfetch|web_fetch|websearch|web_search|discord_|mcp__discord__)/.test(toolName);
  if (allowed) {
    return select(pick(['allow_once', 'allow_always']) ?? options[0]);
  }
  return select(pick(['reject_once', 'reject_always']));
}

// Entry livre da chave, ou uma nova se todas estiverem ocupadas.
function getFreeAcpEntry({ bin, mode, cwd, instructions, spawnImpl }) {
  const key = `${bin}\0${mode}\0${cwd}\0${hashText(instructions)}`;
  const entries = acpPool.get(key) ?? [];
  const free = entries.find((entry) => !entry.busy);
  if (free) return free;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-opencode-acp-'));
  const instructionFile = path.join(dir, 'instructions.md');
  fs.writeFileSync(instructionFile, instructions ?? '', { encoding: 'utf8', mode: 0o600 });

  const env = {
    ...process.env,
    OPENCODE_CONFIG_CONTENT: JSON.stringify(buildOpencodeConfig({ mode, instructionFile })),
  };

  const client = createAcpClient({
    bin,
    args: ['acp'],
    cwd,
    env,
    label: 'opencode',
    allowPermissions: mode === 'full',
    recycleOnStuckCancel: true,
    spawnImpl,
  });

  const entry = {
    client,
    dir,
    busy: false,
    closed: false,
    spareTimer: null,
    acquire() {
      this.busy = true;
      clearTimeout(this.spareTimer);
    },
    release() {
      this.busy = false;
      if (this.closed || acpPool.get(key)?.[0] === this) return; // o primeiro fica sempre quente
      this.spareTimer = setTimeout(() => this.dispose(), SPARE_IDLE_MS);
      this.spareTimer.unref?.();
    },
    dispose() {
      if (this.closed) return;
      this.closed = true;
      clearTimeout(this.spareTimer);
      const rest = (acpPool.get(key) ?? []).filter((other) => other !== this);
      if (rest.length > 0) acpPool.set(key, rest);
      else acpPool.delete(key);
      this.client.close();
      try { fs.rmSync(this.dir, { recursive: true, force: true }); } catch { /* já limpo */ }
    },
  };

  acpPool.set(key, [...entries, entry]);
  return entry;
}

export async function warmup({ bin, cwd, mode = 'web', extraPrompt = '' } = {}, spawnImpl) {
  if (resolveTransport() !== 'acp' || !bin || !cwd) return;
  const instructions = opencodeInstructions({ mode, workDir: cwd, extraPrompt });
  const entry = getFreeAcpEntry({ bin, mode, cwd, instructions, spawnImpl });
  await entry.client.ensureReady();
}

export function close() {
  for (const entry of [...acpPool.values()].flat()) entry.dispose();
  acpPool.clear();
}

// `usage` do session/prompt: soma de todas as chamadas do prompt, com
// `inputTokens` só da parte fora do cache. O registro leva a entrada total.
function acpUsageRecords(usage, model) {
  if (!usage || typeof usage !== 'object') return [];
  const input = tokenNumber(usage.inputTokens ?? usage.input_tokens ?? usage.promptTokens);
  const output = tokenNumber(usage.outputTokens ?? usage.output_tokens ?? usage.completionTokens);
  const cacheRead = tokenNumber(usage.cachedReadTokens ?? usage.cacheReadTokens ?? usage.cache_read_input_tokens);
  const cacheWrite = tokenNumber(usage.cachedWriteTokens ?? usage.cacheWriteTokens ?? usage.cache_creation_input_tokens);
  if ([input, output, cacheRead, cacheWrite].every((v) => v == null)) return [];
  const totalInput = [input, cacheRead, cacheWrite].some((v) => v != null)
    ? Number(input ?? 0) + Number(cacheRead ?? 0) + Number(cacheWrite ?? 0)
    : null;
  return [{
    model: model ?? null,
    inputTokens: totalInput,
    outputTokens: output,
    cacheReadInputTokens: cacheRead,
    cacheCreationInputTokens: cacheWrite,
  }];
}

async function runAcpMode(params, spawnImpl) {
  const { bin, mode = 'web', cwd, instructions } = params;
  const entry = getFreeAcpEntry({ bin, mode, cwd, instructions, spawnImpl });
  entry.acquire(); // antes de qualquer await: outra geração não pega a mesma
  try {
    return await runOnAcpClient(entry.client, params);
  } catch (err) {
    // Travado em session/new, session/load etc.: o próximo uso abre outro processo.
    if (err?.unresponsive) entry.client.close();
    throw err;
  } finally {
    entry.release();
  }
}

async function runOnAcpClient(client, {
  prompt,
  mode = 'web',
  sessionId,
  model,
  effort,
  mcpUrl,
  cwd,
  timeoutMs = 600_000,
  idleTimeoutMs = 0,
  onEvent = () => {},
  signal,
}) {
  await client.ensureReady(signal);

  const mcpServers = mode === 'web' && mcpUrl
    ? [{ type: 'http', name: 'discord', url: mcpUrl, headers: [] }]
    : [];

  // A sessão é sempre recarregada: o processo pode ser outro (reinício ou
  // geração paralela), a URL do MCP muda por chamada, e a resposta traz o
  // modelo e o esforço em vigor, sem depender de memória nossa.
  const sessionOpts = { timeoutMs: Math.min(timeoutMs, 30_000), signal };
  let activeSessionId = sessionId && mode !== 'vision' ? sessionId : null;
  let session;
  if (activeSessionId) {
    // Sem loadSession, sinaliza sessão inexistente para o bridge abrir uma nova.
    if (client.capabilities?.loadSession === false) {
      throw new Error(`session "${activeSessionId}" not found (loadSession indisponível no agente ACP)`);
    }
    session = await client.loadSession({ sessionId: activeSessionId, cwd, mcpServers }, sessionOpts);
  } else {
    session = await client.newSession({ cwd, mcpServers }, sessionOpts);
    activeSessionId = session.sessionId;
    if (!activeSessionId) throw new Error('opencode ACP session/new não retornou sessionId');
  }

  const emit = (ev) => {
    try { onEvent(ev); } catch { /* cosmético */ }
  };

  const optionOpts = { timeoutMs: Math.min(timeoutMs, 15_000), signal };
  const configOptions = await applyModel(client, { sessionId: activeSessionId, model, configOptions: session?.configOptions }, optionOpts);
  const effortWarning = await applyEffort(client, { sessionId: activeSessionId, model, effort, configOptions }, optionOpts);
  if (effortWarning) emit({ type: 'acp_warning', message: effortWarning });

  let accumulatedText = '';
  let lastNonEmptyText = '';
  let startedText = false;
  let contextUsed = null;
  let toolCount = 0;

  emit({ type: 'acp_message_start' });

  const res = await client.prompt({
    sessionId: activeSessionId,
    prompt,
    timeoutMs,
    idleTimeoutMs,
    signal,
    onPermission: (params) => allowPermissionForMode(mode, params),
    onUpdate: (params, { interrupt }) => {
      const update = params?.update;
      if (!update) return;
      const retryError = providerRetryError(providerRetry(update));
      if (retryError) {
        interrupt(retryError);
        return;
      }
      if (update.sessionUpdate === 'agent_message_chunk') {
        const chunk = update.content?.type === 'text'
          ? (update.content.text ?? '')
          : (typeof update.text === 'string' ? update.text : '');
        if (chunk) {
          if (!startedText) {
            startedText = true;
            emit({ type: 'acp_update', update });
          }
          accumulatedText += chunk;
          lastNonEmptyText = accumulatedText;
          emit({ type: 'acp_text', text: accumulatedText });
        }
        return;
      }
      if (update.sessionUpdate === 'tool_call') {
        toolCount++;
        // Nova ferramenta: o texto final virá após a resposta da ferramenta.
        accumulatedText = '';
        startedText = false;
        emit({ type: 'acp_message_start' });
      }
      // Ocupação do contexto após a última chamada. O `cost` do mesmo evento é
      // o acumulado da sessão, não desta geração, por isso não é usado.
      if (update.sessionUpdate === 'usage_update') contextUsed = tokenNumber(update.used) ?? contextUsed;
      emit({ type: 'acp_update', update });
    },
  });

  const tokenUsage = acpUsageRecords(res?.usage, model);
  const contextTokens = contextUsed ?? tokenUsage.at(-1)?.inputTokens ?? 0;

  return {
    text: accumulatedText || lastNonEmptyText,
    sessionId: activeSessionId,
    isError: false,
    subtype: res?.stopReason ?? 'end_turn',
    numTurns: toolCount + 1,
    costUsd: undefined, // estimado pelos tokens e pelo preço do modelo
    tokenUsage,
    contextTokens,
  };
}

async function runCliMode({
  prompt,
  args,
  mode = 'web',
  sessionId,
  model,
  instructions,
  mcpUrl,
  cwd,
  bin,
  timeoutMs = 600_000,
  idleTimeoutMs = 0,
  onEvent,
  signal,
}, spawnImpl) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-opencode-'));
  const instructionFile = path.join(dir, 'instructions.md');
  try {
    fs.writeFileSync(instructionFile, instructions ?? '', { encoding: 'utf8', mode: 0o600 });
    const env = {
      ...process.env,
      OPENCODE_CONFIG_CONTENT: JSON.stringify(buildOpencodeConfig({ mode, instructionFile, mcpUrl, model })),
    };
    return await runCli({
      prompt,
      args,
      cwd,
      bin,
      env,
      timeoutMs,
      idleTimeoutMs,
      onEvent,
      signal,
      parseLine,
      parseResult: (stdout) => {
        const result = parseResult(stdout);
        return { ...result, sessionId: result.sessionId ?? sessionId };
      },
      label: 'opencode',
    }, spawnImpl);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* já limpo */ }
  }
}

export function run(params, spawnImpl) {
  const transport = params.forkSession ? 'cli' : (params.transport ?? resolveTransport());
  if (transport === 'cli') return runCliMode(params, spawnImpl);
  return runAcpMode(params, spawnImpl);
}
