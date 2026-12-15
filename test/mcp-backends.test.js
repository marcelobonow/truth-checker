import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as claude from '../src/claude.js';
import * as codex from '../src/codex.js';
import * as commandcode from '../src/commandcode.js';
import { prependRuntimeInfo } from '../src/runtime-prompt.js';

function flagValue(args, flag) {
  const i = args.indexOf(flag);
  return i === -1 ? undefined : args[i + 1];
}

function modOption(args, name) {
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === '--mod-option' && args[i + 1].startsWith(`${name}=`)) return args[i + 1].slice(name.length + 1);
  }
  return undefined;
}

test('claude web sem mcpConfigPath: comportamento atual idêntico (só web, --strict-mcp-config, sem --mcp-config)', () => {
  const args = claude.buildArgs({ mode: 'web' });
  assert.equal(flagValue(args, '--tools'), 'WebSearch,WebFetch');
  assert.equal(flagValue(args, '--allowedTools'), 'WebSearch,WebFetch');
  assert.ok(!args.includes('--mcp-config'));
  assert.ok(args.includes('--strict-mcp-config'));

  const { args: viaRequest } = claude.buildRequest({ mode: 'web', prompt: 'oi' });
  assert.ok(!viaRequest.includes('--mcp-config'));
});

test('claude web com mcpConfigPath: --mcp-config mantendo --strict-mcp-config e mcp__discord__* na allowlist', () => {
  const args = claude.buildArgs({ mode: 'web', mcpConfigPath: '/tmp/claude-mcp.json' });
  assert.equal(flagValue(args, '--mcp-config'), '/tmp/claude-mcp.json');
  assert.ok(args.includes('--strict-mcp-config'));
  assert.ok(flagValue(args, '--allowedTools').includes('mcp__discord__*'));
  assert.ok(flagValue(args, '--tools').includes('mcp__discord__*'));
  assert.ok(!args.includes('--dangerously-skip-permissions'));

  // o caminho chega pela runtime em buildRequest
  const { args: viaRequest } = claude.buildRequest({ mode: 'web', prompt: 'oi', runtime: { mcpConfigPath: '/tmp/x.json', oldMessageTools: true } });
  assert.equal(flagValue(viaRequest, '--mcp-config'), '/tmp/x.json');

  // fora do web, o MCP enxuto não entra (full/vision seguem como estão)
  assert.ok(!claude.buildArgs({ mode: 'full', mcpConfigPath: '/tmp/x.json' }).includes('--mcp-config'));
  assert.ok(!claude.buildArgs({ mode: 'vision', mcpConfigPath: '/tmp/x.json' }).includes('--mcp-config'));
});

test('writeClaudeMcpConfig grava claude-mcp.json {mcpServers:{discord:{type:http,url}}} e remove com url null', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-mcp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = claude.writeClaudeMcpConfig(dir, 'http://127.0.0.1:4000/mcp/abc');
  assert.equal(file, path.join(dir, 'claude-mcp.json'));
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { mcpServers: { discord: { type: 'http', url: 'http://127.0.0.1:4000/mcp/abc' } } });
  claude.writeClaudeMcpConfig(dir, null);
  assert.equal(fs.existsSync(file), false);
});

test('claude TOOL_ACTIVITY descreve as ferramentas mcp__discord__* (histórico e memória de links)', () => {
  const assistant = (name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input }] } });
  assert.equal(claude.describeEvent(assistant('mcp__discord__history_list', { query: 'deploy' })), 'lendo mensagens antigas: "deploy"');
  assert.equal(claude.describeEvent(assistant('mcp__discord__history_read', {})), 'lendo mensagens antigas');
  assert.equal(claude.describeEvent(assistant('mcp__discord__list_servers', {})), 'listando servidores do Discord');
  assert.match(claude.describeEvent(assistant('mcp__discord__memory_links_list', { query: 'node' })), /memória de links/);
  assert.match(claude.describeEvent(assistant('mcp__discord__memory_links_read', { topic: 'node' })), /memória de links/);
});

test('codex web com mcpUrl adiciona -c mcp_servers.discord.url=...; sem ela, nada muda', () => {
  const url = 'http://127.0.0.1:4000/mcp/abc';
  const withMcp = codex.buildArgs({ mode: 'web', mcpUrl: url });
  assert.ok(withMcp.includes('mcp_servers.discord.url="http://127.0.0.1:4000/mcp/abc"'));
  const configIndex = withMcp.indexOf(`mcp_servers.discord.url=${JSON.stringify(url)}`);
  assert.equal(withMcp[configIndex - 1], '--config');

  const plain = codex.buildArgs({ mode: 'web' });
  assert.ok(!plain.some((a) => String(a).includes('mcp_servers')));

  // mcpUrl só vale no modo web (design §4.2: full/vision não ganham o servidor)
  for (const mode of ['full', 'vision']) {
    assert.ok(!codex.buildArgs({ mode, mcpUrl: url }).some((a) => String(a).includes('mcp_servers.discord')));
  }

  const { args } = codex.buildRequest({ mode: 'web', prompt: 'oi', runtime: { mcpUrl: url, oldMessageTools: true } });
  assert.ok(args.includes(`mcp_servers.discord.url=${JSON.stringify(url)}`));
});

test('codex describeEvent reconhece item.type mcp_tool_call genericamente', () => {
  const started = (item) => ({ type: 'item.started', item });
  assert.match(codex.describeEvent(started({ type: 'mcp_tool_call', server: 'discord', tool: 'history_list' })), /discord\/history_list/);
  assert.match(codex.describeEvent(started({ type: 'mcp_tool_call', tool: 'memory_links_list' })), /memory_links_list/);
  assert.equal(codex.describeEvent(started({ type: 'agent_message' })), 'gerando resposta');
  assert.equal(codex.describeEvent({ type: 'turn.completed' }), null);
});

test('commandcode: DISCORD_TOOLS web ganha memory_links_list/read e TOOL_ACTIVITY descreve os dois', () => {
  const { args } = commandcode.buildRequest({ mode: 'web', prompt: 'oi' });
  const tools = modOption(args, 'tools');
  for (const t of ['list_servers', 'list_channels', 'history_list', 'history_read'])
    assert.ok(tools.includes(`mcp__discord__${t}`), t);
  assert.ok(tools.includes('mcp__discord__memory_links_list'));
  assert.ok(tools.includes('mcp__discord__memory_links_read'));

  const queued = (toolName, input) => ({ type: 'event', event: { type: 'tool_queued', toolName, input } });
  assert.match(commandcode.describeEvent(queued('mcp__discord__memory_links_list', { query: 'node' })), /memória de links/);
  assert.match(commandcode.describeEvent(queued('mcp__discord__memory_links_read', { topic: 'node' })), /memória de links/);
});

test('runtime-prompt: com oldMessageTools, as 4 history_* aparecem nos quatro backends (só no web)', () => {
  for (const backend of ['claude', 'codex', 'commandcode', 'opencode']) {
    const prompt = prependRuntimeInfo('oi', { backend, mode: 'web', runtime: { oldMessageTools: true } });
    for (const tool of ['mcp__discord__list_servers', 'mcp__discord__list_channels', 'mcp__discord__history_list', 'mcp__discord__history_read'])
      assert.ok(prompt.includes(tool), `${backend} deveria listar ${tool}`);
    assert.ok(prompt.includes('mcp__discord__memory_links_list'));
    assert.ok(prompt.includes('mcp__discord__memory_links_read'));
  }

  // sem o servidor no ar, nada de histórico é anunciado
  for (const backend of ['claude', 'codex', 'commandcode', 'opencode']) {
    const prompt = prependRuntimeInfo('oi', { backend, mode: 'web' });
    assert.ok(!prompt.includes('mcp__discord__history_list'), backend);
    assert.ok(!prompt.includes('memory_links'), backend);
  }

  // full/vision não anunciam as ferramentas MCP (o full já alcança o local)
  for (const backend of ['claude', 'codex', 'commandcode', 'opencode']) {
    for (const mode of ['full', 'vision']) {
      const prompt = prependRuntimeInfo('oi', { backend, mode, runtime: { oldMessageTools: true } });
      assert.ok(!prompt.includes('mcp__discord__history_list'), `${backend}/${mode}`);
    }
  }
});
