import { prependRuntimeInfo } from './runtime-prompt.js';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { buildModels, defaultCatalogDir, parseListedIds, readCatalog } from './model-catalog.js';
import { runCli } from './runner.js';
import { systemPrompt } from './prompts.js';

// Backend Command Code (`command-code -p --output-format json`, v1.55.0).
// O CLI não tem flags de system prompt nem de ferramentas: as duas coisas
// passam pelo mod em commandcode/mod.ts (`--mod`), que recebe
// `--mod-option systemPrompt=...` e `--mod-option tools=...` (allowlist;
// `*` = todas). Ver docs/superpowers/specs/2026-09-17-backend-commandcode-design.md.

export const name = 'commandcode';
export const supportsUsage = true; // uso do plano consultado pela API autenticada do CLI

const ROOT = path.resolve(import.meta.dirname, '..');
const MOD = path.join(ROOT, 'commandcode', 'mod.ts');
// O modelo carrega ferramentas sob demanda via `search_tools`: precisa estar liberada.
// As mcp__discord__* vêm do servidor MCP do bot (src/mcp-server.js) e só existem
// quando ele está no ar; o .mcp.json da pasta web (writeMcpConfig) aponta para ele.
const DISCORD_TOOLS = ['list_servers', 'list_channels', 'history_list', 'history_read', 'memory_links_list', 'memory_links_read'].map((t) => `mcp__discord__${t}`);
const WEB_TOOLS = ['web_search', 'web_fetch', 'search_tools', ...DISCORD_TOOLS].join(',');

// cwd do modo web: pasta vazia (o CLI põe git status/commits do cwd
// no system prompt e leria um AGENTS.md da raiz do bot).
export function webDir(root) {
  return path.join(root, 'commandcode', 'web');
}

export function buildRequest({ mode, sessionId, workDir, extraPrompt, model, effort, maxTurns, runtime, prompt }) {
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
    // Descrição de imagem: só read_file (limitado ao workspace = pasta da imagem), sem sessão
    args.push('--mod-option', 'tools=read_file,search_tools', '--no-skills', '--max-turns', '4');
  } else {
    args.push('--mod-option', 'tools=*', '--yolo');
  }
  if (model) args.push('-m', model);
  // null (ou undefined) significa que o modelo não deve receber esforço ajustável.
  if (effort != null) args.push('--effort', effort);
  if (sessionId && mode !== 'vision') args.push('--resume', sessionId);
  return { args, prompt };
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
  const input = usage.inputTokens ?? usage.input_tokens;
  const output = usage.outputTokens ?? usage.output_tokens;
  const cacheRead = usage.cacheReadTokens ?? usage.cache_read_input_tokens;
  const cacheCreation = usage.cacheWriteTokens ?? usage.cache_creation_input_tokens;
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
  web_search: (i) => `procurando na web: "${i.query}"`,
  web_fetch: (i) => `lendo página: ${i.url}`,
  shell_command: (i) => `executando comando: ${String(i.command ?? '').slice(0, 120)}`,
  powershell: (i) => `executando comando: ${String(i.command ?? '').slice(0, 120)}`,
  read_file: (i) => `lendo arquivo: ${i.file_path}`,
  edit_file: (i) => `editando arquivo: ${i.file_path}`,
  write_file: (i) => `editando arquivo: ${i.file_path}`,
  search_tools: () => null, // interno: carga de ferramentas sob demanda
  mcp__discord__list_servers: () => 'listando servidores do Discord',
  mcp__discord__list_channels: () => 'listando canais do Discord',
  mcp__discord__history_list: (i) => `lendo mensagens antigas: "${i.query ?? ''}"`,
  mcp__discord__history_read: () => 'lendo mensagens antigas',
  mcp__discord__memory_links_list: (i) => `consultando memória de links: "${i.query ?? ''}"`,
  mcp__discord__memory_links_read: (i) => `lendo memória de links: "${i.topic ?? ''}"`,
};

export function describeEvent({ type, event }) {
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

// Texto parcial da mensagem do modelo, para o streaming no Discord. O CLI
// (v1.96, `-p --output-format json`) emite `message_start` a cada mensagem
// nova do assistente e `message_update` a cada delta com o conteúdo
// ACUMULADO (blocos thinking/text) — mais robusto que somar `text_delta`.
// Devolve '' no início de mensagem (zera a prévia), o texto acumulado num
// update, e undefined para os demais eventos (nada muda). O raciocínio
// (blocos thinking) nunca entra: só vira o status "pensando" (describeEvent).
export function partialText({ type, event }) {
  if (type !== 'event' || !event) return undefined;
  if (event.type === 'message_start') return '';
  if (event.type !== 'message_update' || !Array.isArray(event.content)) return undefined;
  return event.content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('');
}

// Mensagem exata do CLI ao retomar sessão inexistente (verificada em 2026-09-17).
const RESUME_FAILURE = /No session ".*" found to resume/i;

export function isSessionMissing(err) {
  return RESUME_FAILURE.test(`${err.stderr ?? ''}\n${err.message}`);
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

// Aponta o modo web para o servidor MCP do bot (`url`), ou remove o arquivo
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

export function run({ prompt, args, cwd, bin, timeoutMs = 600_000, idleTimeoutMs = 0, onEvent, signal }, spawnImpl) {
  return runCli({ prompt, args, cwd, bin, timeoutMs, idleTimeoutMs, onEvent, signal, parseResult, parseLine, label: 'command-code', resultOnFailure: true }, spawnImpl);
}
