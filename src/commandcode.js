import { prependRuntimeInfo } from './runtime-prompt.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { createAcpClient } from './acp-client.js';
import { buildModels, defaultCatalogDir, parseListedIds, readCatalog } from './model-catalog.js';
import { runCli } from './runner.js';
import { systemPrompt } from './prompts.js';

// Backend Command Code:
// - Modo ACP (`command-code acp`, padrão via COMMANDCODE_TRANSPORT=acp): processo
//   persistente aquecido (zero cold start por mensagem), MCP HTTP nativo por
//   sessão, streaming de texto/raciocínio/ferramentas e cancelamento via JSON-RPC.
// - Modo CLI (`command-code -p --output-format json`, COMMANDCODE_TRANSPORT=cli):
//   usa o mod em commandcode/mod.ts (`--mod`) para systemPrompt e allowlist de
//   ferramentas, suporta `--fork-session` (paralelismo no mesmo canal reaproveitando
//   cache de prefixo), `--no-session` (visão/descartáveis) e pasta MCP isolada por
//   chamada (seguro para concorrência).

export const name = 'commandcode';
export const supportsUsage = true; // uso do plano consultado pela API autenticada do CLI
export const supportsForkSession = true; // CLI suporta --fork-session com --resume

const ROOT = path.resolve(import.meta.dirname, '..');
const MOD = path.join(ROOT, 'commandcode', 'mod.ts');
// O modelo carrega ferramentas sob demanda via `search_tools`: precisa estar liberada.
// As mcp__discord__* vêm do servidor MCP do bot (src/mcp-server.js) e só existem
// quando ele está no ar; o .mcp.json da pasta web (writeMcpConfig) aponta para ele.
const DISCORD_TOOLS = ['list_servers', 'list_channels', 'history_list', 'history_read', 'memory_links_list', 'memory_links_read'].map((t) => `mcp__discord__${t}`);
const WEB_TOOLS = ['web_search', 'web_fetch', 'search_tools', ...DISCORD_TOOLS].join(',');
const WEB_TOOL_SET = new Set(['web_search', 'web_fetch', 'search_tools', ...DISCORD_TOOLS]);

// cwd do modo web: pasta vazia (o CLI põe git status/commits do cwd
// no system prompt e leria um AGENTS.md da raiz do bot).
export function webDir(root) {
  return path.join(root, 'commandcode', 'web');
}

export function resolveTransport(env = process.env) {
  const raw = String(env.COMMANDCODE_TRANSPORT ?? 'acp').trim().toLowerCase();
  return raw === 'cli' ? 'cli' : 'acp';
}

export function buildRequest({ mode, sessionId, forkSession = false, noSession = false, workDir, extraPrompt, model, effort, maxTurns, runtime, prompt, transport }) {
  // Laguna S 2.1 não suporta esforço ajustável; o CLI termina com erro se
  // receber --effort, inclusive quando o valor vem do esforço padrão do modo.
  if (model === 'poolside/laguna-s-2.1-free') effort = null;
  prompt = prependRuntimeInfo(prompt, { backend: 'commandcode', mode, model, effort, maxTurns, runtime });
  const instructions = systemPrompt({ mode, workDir, extraPrompt });
  const args = ['-p', '--output-format', 'json', '--skip-onboarding', '--trust', '--no-auto-update',
    '--mod', MOD, '--mod-option', `systemPrompt=${instructions}`];
  if (mode === 'web') {
    args.push('--mod-option', `tools=${WEB_TOOLS}`, '--no-skills');
    if (maxTurns) args.push('--max-turns', String(maxTurns));
  } else if (mode === 'vision') {
    // Descrição de imagem: só read_file (limitado ao workspace = pasta da imagem), sem sessão em disco
    args.push('--mod-option', 'tools=read_file,search_tools', '--no-skills', '--max-turns', '4', '--no-session');
  } else {
    args.push('--mod-option', 'tools=*', '--yolo');
  }
  if (noSession && mode !== 'vision') args.push('--no-session');
  if (model) args.push('-m', model);
  // null (ou undefined) significa que o modelo não deve receber esforço ajustável.
  if (effort != null) args.push('--effort', effort);
  if (sessionId && mode !== 'vision' && !noSession) {
    args.push('--resume', sessionId);
    if (forkSession) args.push('--fork-session');
  }
  return {
    args,
    prompt,
    mode,
    sessionId,
    forkSession: Boolean(forkSession && sessionId && mode !== 'vision'),
    model: model ?? null,
    effort: effort === undefined ? null : effort,
    instructions,
    mcpUrl: mode === 'web' ? (runtime?.mcpUrl ?? null) : null,
    transport: transport ?? resolveTransport(),
  };
}

// Última linha `type: "result"`. `subtype: "error"` (ex.: sessão inexistente)
// vira exceção com a mensagem do CLI; `max_turns` é resultado com isError.
export function parseResult(stdout) {
  const events = stdout.split('\n').map(parseLine).filter(Boolean);
  const result = events.findLast((e) => e.type === 'result');
  if (!result) throw new Error(`saída do command-code sem resultado: ${stdout.slice(0, 500)}`);
  if (result.subtype === 'error') throw new Error(result.error || 'command-code retornou erro');
  const lastRequest = events.findLast((e) => e.type === 'event' && e.event?.type === 'model_request_end');
  const requests = events.filter((e) => e.type === 'event' && e.event?.type === 'model_request_end');
  const runEnd = events.findLast((e) => e.type === 'event' && e.event?.type === 'run_end');
  const tokenUsage = requests.map((item) => usageRecord(item.event.model, item.event.usage)).filter(Boolean);
  if (tokenUsage.length === 0 && result.usage) {
    const totalUsage = usageRecord(undefined, result.usage);
    if (totalUsage) tokenUsage.push(totalUsage);
  }
  return {
    text: result.finalText ?? '',
    sessionId: result.sessionId,
    isError: result.subtype !== 'success',
    subtype: result.subtype,
    numTurns: runEnd?.event.result?.turnCount,
    costUsd: undefined,
    tokenUsage,
    // inputTokens já inclui o que veio do cache: é o contexto que a próxima rodada reenvia
    contextTokens: lastRequest?.event.usage?.inputTokens ?? 0,
  };
}

function usageRecord(model, usage) {
  if (!usage || typeof usage !== 'object') return null;
  const input = usage.inputTokens ?? usage.input_tokens ?? usage.promptTokens;
  const output = usage.outputTokens ?? usage.output_tokens ?? usage.completionTokens;
  const cacheRead = usage.cacheReadTokens ?? usage.cachedReadTokens ?? usage.cache_read_input_tokens;
  const cacheCreation = usage.cacheWriteTokens ?? usage.cachedWriteTokens ?? usage.cache_creation_input_tokens;
  if ([input, output, cacheRead, cacheCreation].every((value) => value == null)) return null;
  // Command Code reports inputTokens with cache already included.
  return {
    model: model ?? usage.model ?? null,
    inputTokens: input == null ? (cacheRead == null && cacheCreation == null ? null : Number(cacheRead ?? 0) + Number(cacheCreation ?? 0)) : Number(input),
    outputTokens: output == null ? null : Number(output),
    cacheReadInputTokens: cacheRead == null ? null : Number(cacheRead),
    cacheCreationInputTokens: cacheCreation == null ? null : Number(cacheCreation),
  };
}

function parseLine(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

// Traduz um evento do stream em uma linha de atividade legível (ou null).
const TOOL_ACTIVITY = {
  web_search: (i) => `procurando na web: "${i.query ?? ''}"`,
  web_fetch: (i) => `lendo página: ${i.url ?? ''}`,
  shell_command: (i) => `executando comando: ${String(i.command ?? '').slice(0, 120)}`,
  powershell: (i) => `executando comando: ${String(i.command ?? '').slice(0, 120)}`,
  read_file: (i) => `lendo arquivo: ${i.file_path ?? i.path ?? ''}`,
  edit_file: (i) => `editando arquivo: ${i.file_path ?? i.path ?? ''}`,
  write_file: (i) => `editando arquivo: ${i.file_path ?? i.path ?? ''}`,
  search_tools: () => null, // interno: carga de ferramentas sob demanda
  mcp__discord__list_servers: () => 'listando servidores do Discord',
  mcp__discord__list_channels: () => 'listando canais do Discord',
  mcp__discord__history_list: (i) => `lendo mensagens antigas: "${i.query ?? ''}"`,
  mcp__discord__history_read: () => 'lendo mensagens antigas',
  mcp__discord__memory_links_list: (i) => `consultando memória de links: "${i.query ?? ''}"`,
  mcp__discord__memory_links_read: (i) => `lendo memória de links: "${i.topic ?? ''}"`,
};

export function describeEvent(payload) {
  if (!payload || typeof payload !== 'object') return null;

  // Eventos ACP (`session/update`)
  if (payload.type === 'acp_update' && payload.update) {
    const u = payload.update;
    if (u.sessionUpdate === 'agent_thought_chunk') return 'pensando';
    if (u.sessionUpdate === 'agent_message_chunk') return 'gerando resposta';
    if (u.sessionUpdate === 'tool_call' || (u.sessionUpdate === 'tool_call_update' && (u.status === 'pending' || u.status === 'in_progress'))) {
      const toolName = u.name ?? u.title ?? u.kind;
      const describe = TOOL_ACTIVITY[toolName];
      return describe ? describe(u.rawInput ?? u.input ?? {}) : (toolName ? `usando ferramenta ${toolName}` : null);
    }
    return null;
  }

  const { type, event } = payload;
  if (type !== 'event' || !event) return null;
  if (event.type === 'tool_queued') {
    const describe = TOOL_ACTIVITY[event.toolName];
    return describe ? describe(event.input ?? {}) : `usando ferramenta ${event.toolName}`;
  }
  if (event.type === 'tool_denied') return `ferramenta negada: ${event.toolName}`;
  if (event.type === 'thinking_start') return 'pensando';
  if (event.type === 'message_end' && event.content?.some((b) => b.type === 'text' && b.text?.trim())) return 'gerando resposta';
  return null;
}

// Texto parcial da mensagem do modelo, para o streaming no Discord (CLI e ACP).
export function partialText(payload) {
  if (!payload || typeof payload !== 'object') return undefined;
  if (payload.type === 'acp_message_start') return '';
  if (payload.type === 'acp_text' && typeof payload.text === 'string') return payload.text;
  const { type, event } = payload;
  if (type !== 'event' || !event) return undefined;
  if (event.type === 'message_start') return '';
  if (event.type !== 'message_update' || !Array.isArray(event.content)) return undefined;
  return event.content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('');
}

// Mensagem exata do CLI/ACP ao retomar sessão inexistente.
const RESUME_FAILURE = /No session ".*" found to resume|(?:session)[^\n]{0,100}(?:not found|does not exist)/i;

export function isSessionMissing(err) {
  return RESUME_FAILURE.test(`${err?.stderr ?? ''}\n${err?.message ?? ''}`);
}

// Caminho do CLI: no Windows o `command-code` do PATH é um shim .cmd, que o
// spawn sem shell não roda; usamos o dist/index.mjs do pacote (pelo node).
export function resolveBin(env = process.env) {
  if (env.COMMANDCODE_BIN) return env.COMMANDCODE_BIN;
  for (const dir of (env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    const shim = ['command-code.cmd', 'command-code'].map((n) => path.join(dir, n)).find((f) => fs.existsSync(f));
    if (!shim) continue;
    const entry = path.join(dir, 'node_modules', 'command-code', 'dist', 'index.mjs'); // layout do npm global no Windows
    if (fs.existsSync(entry)) return entry;
    const real = fs.realpathSync(shim); // Linux/mac: o shim é link para o pacote
    if (/\.m?js$/i.test(real)) return real;
  }
  throw new Error('command-code não encontrado no PATH; instale com `npm i -g command-code` ou informe COMMANDCODE_BIN no .env (caminho do dist/index.mjs)');
}

const MIN_LISTED_MODELS = 10;

// Modelos disponíveis agora: ids de `--list-models` e esforços do catálogo em
// cache que o próprio comando atualiza (model-catalog.js). Rejeita se o
// comando falhar ou a saída vier sem modelos suficientes (formato mudou).
export async function listModels({ bin, catalogDir = defaultCatalogDir(), timeoutMs = 60_000 }, execImpl = execFile) {
  const args = ['--list-models', '--no-auto-update'];
  const [file, fileArgs] = /\.m?js$/i.test(bin) ? [process.execPath, [bin, ...args]] : [bin, args];
  const stdout = await new Promise((resolve, reject) => {
    execImpl(file, fileArgs, { timeout: timeoutMs, windowsHide: true, maxBuffer: 10 * 1024 * 1024 }, (err, out) => (err ? reject(err) : resolve(String(out))));
  });
  const ids = parseListedIds(stdout);
  if (ids.length < MIN_LISTED_MODELS) throw new Error(`--list-models trouxe ${ids.length} modelos; saída inesperada: ${stdout.slice(0, 300)}`);
  const catalog = readCatalog(catalogDir);
  return { models: buildModels(ids, catalog), catalogFound: catalog !== null };
}

// Aponta um diretório para o servidor MCP do bot (`url`), ou remove o arquivo
// quando não há servidor (`url` null) para não sobrar um endereço antigo.
export function writeMcpConfig(dir, url) {
  const file = path.join(dir, '.mcp.json');
  if (url == null) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ mcpServers: { discord: { type: 'http', url } } }, null, 2)}\n`, 'utf8');
}

// ---- Pool de clientes ACP persistentes (`command-code acp`) ----
const acpPool = new Map();

function allowPermissionForMode(mode, params) {
  const options = Array.isArray(params?.options) ? params.options : [];
  const pick = (kinds) => options.find((opt) => kinds.includes(opt?.kind));
  const select = (opt) => (opt?.optionId ? { outcome: { outcome: 'selected', optionId: opt.optionId } } : { outcome: { outcome: 'cancelled' } });

  if (mode === 'full') return select(pick(['allow_once', 'allow_always']) ?? options[0]);
  const toolName = String(params?.toolCall?.name ?? params?.toolCall?.title ?? params?.toolCall?.kind ?? '').trim();
  const allowed = mode === 'vision'
    ? toolName === 'read_file' || toolName === 'search_tools'
    : WEB_TOOL_SET.has(toolName) || toolName.startsWith('mcp__discord__');
  if (allowed) return select(pick(['allow_once', 'allow_always']) ?? options[0]);
  return select(pick(['reject_once', 'reject_always']));
}

function getOrCreateAcpEntry({ bin, mode, cwd, spawnImpl }) {
  const key = `${bin}\0${mode}\0${cwd}`;
  const existing = acpPool.get(key);
  if (existing && !existing.closed) return existing;

  const client = createAcpClient({
    bin,
    args: ['acp'],
    cwd,
    label: 'command-code',
    allowPermissions: mode === 'full',
    spawnImpl,
  });

  const entry = {
    key,
    client,
    knownSessions: new Set(),
    sessionModels: new Map(),
    sessionEfforts: new Map(),
    closed: false,
    dispose() {
      if (this.closed) return;
      this.closed = true;
      acpPool.delete(key);
      this.client.close();
    },
  };

  acpPool.set(key, entry);
  return entry;
}

// Pré-aquece o processo ACP em background na subida do bot (elimina o cold start da 1ª mensagem).
export async function warmup({ bin, cwd, mode = 'web' } = {}, spawnImpl) {
  if (resolveTransport() !== 'acp' || !bin || !cwd) return;
  const entry = getOrCreateAcpEntry({ bin, mode, cwd, spawnImpl });
  await entry.client.ensureReady();
}

export function close() {
  for (const entry of [...acpPool.values()]) entry.dispose();
  acpPool.clear();
}

async function runAcpMode({
  prompt,
  mode = 'web',
  sessionId,
  model,
  effort,
  instructions,
  mcpUrl,
  cwd,
  bin,
  timeoutMs = 600_000,
  idleTimeoutMs = 0,
  onEvent = () => {},
  signal,
}, spawnImpl) {
  const entry = getOrCreateAcpEntry({ bin, mode, cwd, spawnImpl });
  const { client } = entry;
  await client.ensureReady(signal);

  const mcpServers = mode === 'web' && mcpUrl
    ? [{ type: 'http', name: 'discord', url: mcpUrl, headers: [] }]
    : [];

  let activeSessionId = sessionId && mode !== 'vision' ? sessionId : null;
  let isNewSession = false;

  if (activeSessionId) {
    if (!entry.knownSessions.has(activeSessionId) || mcpServers.length > 0) {
      if (client.capabilities?.loadSession === false) {
        throw new Error(`No session "${activeSessionId}" found to resume`);
      }
      await client.loadSession({ sessionId: activeSessionId, cwd, mcpServers }, { timeoutMs: Math.min(timeoutMs, 30_000), signal });
      entry.knownSessions.add(activeSessionId);
    }
  } else {
    const created = await client.newSession({ cwd, mcpServers }, { timeoutMs: Math.min(timeoutMs, 30_000), signal });
    activeSessionId = created.sessionId;
    if (!activeSessionId) throw new Error('command-code ACP session/new não retornou sessionId');
    entry.knownSessions.add(activeSessionId);
    isNewSession = true;
  }

  if (model && entry.sessionModels.get(activeSessionId) !== model) {
    await client.setModel({ sessionId: activeSessionId, modelId: model }, { timeoutMs: Math.min(timeoutMs, 15_000), signal });
    entry.sessionModels.set(activeSessionId, model);
  }
  if (effort != null && effort !== '' && entry.sessionEfforts.get(activeSessionId) !== effort) {
    await client.setConfigOption({ sessionId: activeSessionId, configId: 'reasoning_effort', value: String(effort) }, { timeoutMs: Math.min(timeoutMs, 15_000), signal })
      .catch(() => null);
    entry.sessionEfforts.set(activeSessionId, effort);
  }

  // Envia o systemPrompt estático apenas na primeira rodada da sessão: rodadas
  // seguintes mantêm o prefixo intacto no cache KV do provedor.
  const finalPrompt = isNewSession && instructions
    ? `[instruções do sistema]\n${instructions}\n[/instruções do sistema]\n\n${prompt}`
    : prompt;

  let accumulatedText = '';
  let lastNonEmptyText = '';
  let startedText = false;
  let lastUsage = null;
  let toolCount = 0;

  const emit = (ev) => {
    try { onEvent(ev); } catch { /* cosmético */ }
  };

  emit({ type: 'acp_message_start' });

  const res = await client.prompt({
    sessionId: activeSessionId,
    prompt: finalPrompt,
    timeoutMs,
    idleTimeoutMs,
    signal,
    onPermission: (params) => allowPermissionForMode(mode, params),
    onUpdate: (params) => {
      const update = params?.update;
      if (!update) return;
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
        accumulatedText = '';
        startedText = false;
        emit({ type: 'acp_message_start' });
      }
      if (update.sessionUpdate === 'usage_update' && update.usage) {
        lastUsage = update.usage;
      }
      emit({ type: 'acp_update', update });
    },
  });

  const rec = usageRecord(model, res?.usage ?? lastUsage);
  return {
    text: accumulatedText || lastNonEmptyText,
    sessionId: activeSessionId,
    isError: false,
    subtype: res?.stopReason ?? 'end_turn',
    numTurns: toolCount + 1,
    costUsd: undefined,
    tokenUsage: rec ? [rec] : [],
    contextTokens: rec?.inputTokens ?? 0,
  };
}

async function runCliMode({ prompt, args, mode, mcpUrl, cwd, bin, timeoutMs = 600_000, idleTimeoutMs = 0, onEvent, signal }, spawnImpl) {
  // No modo web com MCP, usa uma pasta temporária isolada por chamada para que
  // execuções paralelas não disputem o mesmo .mcp.json em commandcode/web/.
  let effectiveCwd = cwd;
  let tempDir = null;
  if (mode === 'web' && mcpUrl) {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-mcp-'));
    writeMcpConfig(tempDir, mcpUrl);
    effectiveCwd = tempDir;
  }
  try {
    return await runCli({ prompt, args, cwd: effectiveCwd, bin, timeoutMs, idleTimeoutMs, onEvent, signal, parseResult, parseLine, label: 'command-code', resultOnFailure: true }, spawnImpl);
  } finally {
    if (tempDir) {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* já limpo */ }
    }
  }
}

export function run(params, spawnImpl) {
  // Chamadas diretas em testes (sem `transport`) continuam no CLI; via buildRequest
  // usa COMMANDCODE_TRANSPORT (padrão 'acp'). Fork de sessão no CLI usa `--fork-session`.
  const transport = params.forkSession ? 'cli' : (params.transport ?? 'cli');
  if (transport === 'acp') return runAcpMode(params, spawnImpl);
  return runCliMode(params, spawnImpl);
}
