import path from 'node:path';
import fs from 'node:fs';
import { prependRuntimeInfo } from './runtime-prompt.js';
import { runCli } from './runner.js';
import { systemPrompt, NO_REPLY } from './prompts.js';

export { NO_REPLY };

const WEB_TOOLS = 'WebSearch,WebFetch';
// Ferramentas do servidor MCP do bot (src/mcp-server.js), expostas ao modelo só
// no modo web quando runtime.mcpConfigPath aponta a config efêmera do servidor.
const DISCORD_MCP_TOOLS = 'mcp__discord__*';

export function buildArgs({ mode, sessionId, workDir, extraPrompt, model, effort, maxTurns, mcpConfigPath }) {
  const prompt = systemPrompt({ mode, workDir, extraPrompt });
  // stream-json (exige --verbose): um evento JSON por linha, o último é o resultado
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--append-system-prompt', prompt];
  // Enxuto (web e vision): só as ferramentas listadas, sem skills, servidores
  // MCP, agentes, plugins nem settings do usuário (--setting-sources vazio):
  // menos tokens no system prompt e nada da máquina exposto a quem só menciona o bot.
  const lean = ['--strict-mcp-config', '--disable-slash-commands', '--setting-sources', ''];
  if (mode === 'web') {
    // Com o servidor MCP do bot no ar (mcpConfigPath), o strict-mcp-config passa
    // a significar "só este servidor" e as ferramentas dele entram na allowlist;
    // sem ele, o desenho enxuto atual fica idêntico (nenhum servidor, só web).
    const tools = mcpConfigPath ? `${WEB_TOOLS},${DISCORD_MCP_TOOLS}` : WEB_TOOLS;
    if (mcpConfigPath) args.push('--mcp-config', mcpConfigPath);
    args.push('--tools', tools, '--allowedTools', tools, ...lean);
    // teto de idas à web por resposta: cada resultado de busca entra no contexto
    if (maxTurns) args.push('--max-turns', String(maxTurns));
  }
  if (mode === 'full') args.push('--dangerously-skip-permissions');
  // Descrição de imagem: só Read (o cwd é a pasta da imagem, e Read fora dele
  // é negado em -p), sem sessão; ler + responder cabe em poucos turnos.
  if (mode === 'vision') args.push('--tools', 'Read', ...lean, '--max-turns', '3');
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  if (sessionId && mode !== 'vision') args.push('--resume', sessionId);
  return args;
}

// Saída de `--output-format stream-json`: uma linha JSON por evento; o
// resultado é o evento `type: "result"` (normalmente o último). Também aceita
// a saída de `--output-format json` (um único objeto).
export function parseResult(stdout) {
  const events = parseEvents(stdout);
  const result = events.findLast((e) => e.type === 'result');
  if (!result) throw new Error(`saída do claude sem resultado: ${stdout.slice(0, 500)}`);
  return {
    text: result.result ?? result.subtype ?? '',
    sessionId: result.session_id,
    isError: Boolean(result.is_error) || result.subtype !== 'success',
    subtype: result.subtype,
    numTurns: result.num_turns,
    costUsd: result.total_cost_usd,
    contextTokens: contextTokensOf(result.usage),
    tokenUsage: usageRecords(result.usage, result.model),
  };
}

function usageRecords(usage, fallbackModel) {
  if (!usage || typeof usage !== 'object') return [];
  const source = Array.isArray(usage.iterations) && usage.iterations.length > 0 ? usage.iterations : [usage];
  const records = source
    .map((item) => {
      const input = item.input_tokens;
      const output = item.output_tokens;
      const cacheRead = item.cache_read_input_tokens;
      const cacheCreation = item.cache_creation_input_tokens;
      const known = [input, output, cacheRead, cacheCreation].some((value) => value != null);
      if (!known) return null;
      return {
        model: item.model ?? fallbackModel ?? null,
        inputTokens: [input, cacheRead, cacheCreation].some((value) => value != null)
          ? Number(input ?? 0) + Number(cacheRead ?? 0) + Number(cacheCreation ?? 0)
          : null,
        outputTokens: output == null ? null : Number(output),
        cacheReadInputTokens: cacheRead == null ? null : Number(cacheRead),
        cacheCreationInputTokens: cacheCreation == null ? null : Number(cacheCreation),
      };
    }).filter(Boolean);
  return records;
}

// Tamanho do contexto na última chamada à API (input + cache), que é o que
// cada rodada seguinte vai reenviar. `iterations` separa as chamadas quando
// houve ferramentas; sem ele, o total serve.
function contextTokensOf(usage) {
  if (!usage) return 0;
  const last = usage.iterations?.at(-1) ?? usage;
  return (last.input_tokens ?? 0) + (last.cache_read_input_tokens ?? 0) + (last.cache_creation_input_tokens ?? 0);
}

function parseEvents(text) {
  const events = [];
  for (const line of text.split('\n')) {
    const event = parseLine(line);
    if (event) events.push(event);
  }
  return events;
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
  WebSearch: (i) => `procurando na web: "${i.query}"`,
  WebFetch: (i) => `lendo página: ${i.url}`,
  Bash: (i) => `executando comando: ${String(i.command ?? '').slice(0, 120)}`,
  Read: (i) => `lendo arquivo: ${i.file_path}`,
  Edit: (i) => `editando arquivo: ${i.file_path}`,
  Write: (i) => `editando arquivo: ${i.file_path}`,
  mcp__discord__list_servers: () => 'listando servidores do Discord',
  mcp__discord__list_channels: () => 'listando canais do Discord',
  mcp__discord__history_list: (i) => `lendo mensagens antigas: "${i.query ?? ''}"`,
  mcp__discord__history_read: () => 'lendo mensagens antigas',
  mcp__discord__memory_links_list: (i) => `consultando memória de links: "${i.query ?? ''}"`,
  mcp__discord__memory_links_read: (i) => `lendo memória de links: "${i.topic ?? ''}"`,
};

export function describeEvent(event) {
  if (event.type === 'rate_limit_event') {
    const info = event.rate_limit_info ?? {};
    return info.status === 'allowed' ? null : `limite de uso: ${info.status} (${info.rateLimitType})`;
  }
  if (event.type !== 'assistant') return null;
  for (const block of event.message?.content ?? []) {
    if (block.type === 'tool_use') {
      const describe = TOOL_ACTIVITY[block.name];
      return describe ? describe(block.input ?? {}) : `usando ferramenta ${block.name}`;
    }
    if (block.type === 'text' && block.text?.trim()) return 'gerando resposta';
  }
  return null;
}

// Roda `claude` uma vez (ver runner.js).
export function runClaude({ prompt, args, cwd, bin = 'claude', timeoutMs = 600_000, idleTimeoutMs = 0, onEvent, signal }, spawnImpl) {
  return runCli({ prompt, args, cwd, bin, timeoutMs, idleTimeoutMs, onEvent, signal, parseResult, parseLine, label: 'claude' }, spawnImpl);
}

// ---- interface de backend (ver backend.js) ----

export const name = 'claude';
export const supportsUsage = true; // /status consulta o uso do plano claude.ai
export const run = runClaude;

export function buildRequest({ mode, sessionId, workDir, extraPrompt, model, effort, maxTurns, runtime, prompt }) {
  prompt = prependRuntimeInfo(prompt, { backend: 'claude', mode, model, effort, maxTurns, runtime });
  return { args: buildArgs({ mode, sessionId, workDir, extraPrompt, model, effort, maxTurns, mcpConfigPath: runtime?.mcpConfigPath }), prompt };
}

// Grava a config MCP enxuta do bot (análogo ao writeMcpConfig do commandcode.js):
// um único servidor "discord" em loopback, com a URL tokenizada por geração.
// O arquivo deve viver em pasta temporária apagada ao fim da chamada; com
// `url` null, remove o arquivo para não sobrar um endereço vencido.
export function writeClaudeMcpConfig(dir, url) {
  const file = path.join(dir, 'claude-mcp.json');
  if (url == null) {
    fs.rmSync(file, { force: true });
    return file;
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ mcpServers: { discord: { type: 'http', url } } }, null, 2)}\n`, 'utf8');
  return file;
}

// Mensagem exata do CLI ao retomar sessão inexistente (verificada em 2026-09-17).
const RESUME_FAILURE = /No conversation found with session ID/i;

export function isSessionMissing(err) {
  return RESUME_FAILURE.test(`${err.stderr ?? ''}\n${err.message}`);
}

// cwd do modo web: a pasta do bot (o CLI só tem ferramentas web lá)
export function webDir(root) {
  return root;
}

export function resolveBin(env = process.env) {
  return env.CLAUDE_BIN || 'claude';
}
