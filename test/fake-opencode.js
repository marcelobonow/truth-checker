#!/usr/bin/env node
// Fake OpenCode para testes (suporta `acp`, `run --format json` e `models`).
import fs from 'node:fs';
import readline from 'node:readline';

let hungInit = false;

const args = process.argv.slice(2);
const sub = args[0];

if (sub === 'models') {
  process.stdout.write([
    'opencode/big-pickle',
    'opencode/minimax-m2.5-free',
    'openrouter/qwen/qwen3-coder:free',
    'anthropic/claude-sonnet-4-5',
  ].join('\n') + '\n');
  process.exit(0);
}

if (sub === 'run') {
  let prompt = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => (prompt += c));
  process.stdin.on('end', () => {
    if (process.env.FAKE_OPENCODE_FAIL === '1') {
      process.stderr.write('falha simulada no opencode cli\n');
      process.exit(1);
    }
    if (process.env.FAKE_OPENCODE_NO_SESSION === '1') {
      process.stdout.write(`${JSON.stringify({ type: 'error', error: { message: 'Session "ses_missing" not found' } })}\n`);
      process.exit(1);
    }
    const sidIndex = args.indexOf('-s');
    const sid = sidIndex >= 0 ? args[sidIndex + 1] : 'ses_cli_new';
    const cfg = process.env.OPENCODE_CONFIG_CONTENT ? JSON.parse(process.env.OPENCODE_CONFIG_CONTENT) : null;
    const emit = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);

    emit({ type: 'step_start', sessionID: sid, part: { type: 'step-start' } });
    emit({ type: 'reasoning', sessionID: sid, part: { type: 'reasoning', text: 'analisando' } });
    emit({
      type: 'tool_use',
      sessionID: sid,
      part: {
        callID: 'call_1',
        tool: 'websearch',
        state: { status: 'completed', input: { query: 'discord bot' }, output: 'ok' },
      },
    });
    emit({
      type: 'step_finish',
      sessionID: sid,
      part: {
        type: 'step-finish',
        reason: 'tool-calls',
        tokens: { input: 1000, output: 20, cache: { read: 500, write: 100 } },
        cost: 0,
      },
    });
    emit({ type: 'step_start', sessionID: sid, part: { type: 'step-start' } });
    emit({
      type: 'text',
      sessionID: sid,
      part: {
        type: 'text',
        text: `cli-echo: ${prompt.trim()} | mcp=${Boolean(cfg?.mcp?.discord?.url)} | perm=${cfg?.permission?.['*']}`,
      },
    });
    emit({
      type: 'step_finish',
      sessionID: sid,
      part: {
        type: 'step-finish',
        reason: 'stop',
        tokens: { input: 2000, output: 45, cache: { read: 1500, write: 0 } },
        cost: 0,
      },
    });
    process.exit(0);
  });
} else if (sub === 'acp') {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
  const sessions = new Map();
  if (process.env.FAKE_OPENCODE_INIT_HANG_ONCE && !fs.existsSync(process.env.FAKE_OPENCODE_INIT_HANG_ONCE)) {
    fs.writeFileSync(process.env.FAKE_OPENCODE_INIT_HANG_ONCE, '');
    hungInit = true;
  }
  const activePrompts = new Set();
  const configOptions = (s) => [
    { id: 'model', category: 'model', currentValue: s.model ?? 'opencode/padrao', options: [] },
    ...(s.model === 'opencode/sem-esforco' ? [] : [{ id: 'effort', category: 'thought_level', currentValue: s.effort ?? 'default', options: ['low', 'high', 'default'].map((value) => ({ value })) }]),
  ];
  let seq = 1;
  let permId = 1000;
  const pendingPerms = new Map();
  const activeTimers = new Map();

  rl.on('line', (line) => {
    if (hungInit) return;
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch { return; }

    // Resposta do client para um session/request_permission nosso
    if (msg.id != null && !msg.method && pendingPerms.has(msg.id)) {
      const resolve = pendingPerms.get(msg.id);
      pendingPerms.delete(msg.id);
      resolve(msg.result);
      return;
    }

    if (msg.method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: 'fake-opencode', version: '1.0.0' },
          agentCapabilities: { loadSession: true },
        },
      });
      return;
    }

    if (msg.method === 'session/new') {
      const sessionId = `ses_acp_${seq++}`;
      sessions.set(sessionId, {
        cwd: msg.params?.cwd,
        mcpServers: msg.params?.mcpServers ?? [],
        model: null,
        effort: null,
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { sessionId, configOptions: configOptions(sessions.get(sessionId)) } });
      return;
    }

    if (msg.method === 'session/load') {
      const sid = msg.params?.sessionId;
      if (sid === 'ses_missing') {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: `Session "${sid}" not found` } });
        return;
      }
      const existing = sessions.get(sid) ?? { cwd: msg.params?.cwd, model: null, effort: null };
      existing.mcpServers = msg.params?.mcpServers ?? existing.mcpServers ?? [];
      sessions.set(sid, existing);
      send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid, configOptions: configOptions(existing) } });
      return;
    }

    if (msg.method === 'session/set_model') {
      const s = sessions.get(msg.params?.sessionId);
      if (s) s.model = msg.params?.modelId;
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
      return;
    }

    if (msg.method === 'session/set_config_option') {
      const s = sessions.get(msg.params?.sessionId);
      const { configId, value } = msg.params ?? {};
      if (configId === 'model') {
        if (String(value).includes('naoexiste')) {
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: `Invalid params: model not found: ${value}` } });
          return;
        }
        // Trocar o modelo volta o esforço para o padrão, como no OpenCode.
        if (s) { s.model = value; s.effort = null; }
      }
      if (s && (configId === 'effort' || configId === 'reasoning_effort')) s.effort = value === 'default' ? null : value;
      send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: configOptions(s ?? {}) } });
      return;
    }

    if (msg.method === 'session/cancel') {
      const sid = msg.params?.sessionId;
      const entry = activeTimers.get(sid);
      if (entry) {
        clearTimeout(entry.timer);
        activeTimers.delete(sid);
        activePrompts.delete(sid);
        send({ jsonrpc: '2.0', id: entry.reqId, result: { stopReason: 'cancelled' } });
      }
      return;
    }

    if (msg.method === 'session/prompt') {
      const sid = msg.params?.sessionId;
      const text = (msg.params?.prompt ?? []).map((b) => b.text ?? '').join('');
      const s = sessions.get(sid) ?? {};
      if (activePrompts.has(sid)) {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: `Internal error: Session already has an active ACP prompt: ${sid}` } });
        return;
      }

      // Ignora até o session/cancel.
      if (text.includes('__STUCK__')) {
        activePrompts.add(sid);
        return;
      }
      if (text.includes('__RETRY__')) {
        let attempt = 2;
        const timer = setInterval(() => {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'session_info_update', _meta: { 'opencode/retry': { attempt: attempt++, nextRetryAt: new Date(Date.now() + 20).toISOString(), error: { type: 'provider.internal', message: 'boom', status: 500 } } } } },
          });
        }, 20);
        activePrompts.add(sid);
        activeTimers.set(sid, { timer, reqId: msg.id });
        return;
      }

      if (text.includes('__HANG__')) {
        activePrompts.add(sid);
        const timer = setTimeout(() => {
          activeTimers.delete(sid);
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }, 60_000);
        activeTimers.set(sid, { timer, reqId: msg.id });
        return;
      }

      const finishPrompt = (permDecision = 'none') => {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'pensando...' } } },
        });
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: { sessionUpdate: 'tool_call', toolCallId: 'tc_1', name: 'websearch', rawInput: { query: 'teste' } },
          },
        });
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc_1', name: 'websearch', status: 'completed' },
          },
        });
        const reply = `acp-echo[pid=${process.pid}]: ${text.trim()} | model=${s.model ?? 'default'} | effort=${s.effort ?? 'default'} | mcp=${s.mcpServers?.length ?? 0} | url=${s.mcpServers?.[0]?.url ?? ''} | perm=${permDecision}`;
        const mid = Math.floor(reply.length / 2);
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply.slice(0, mid) } } },
        });
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply.slice(mid) } } },
        });
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: sid, update: { sessionUpdate: 'usage_update', used: 1100, size: 100_000, cost: { amount: 0.5, currency: 'USD' } } },
        });
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            stopReason: 'end_turn',
            usage: { inputTokens: 1200, outputTokens: 35, cachedReadTokens: 800, cachedWriteTokens: 0 },
          },
        });
      };

      if (text.includes('__ASK_PERM_BASH__') || text.includes('__ASK_PERM_WEBFETCH__')) {
        const toolName = text.includes('__ASK_PERM_BASH__') ? 'bash' : 'webfetch';
        const reqId = permId++;
        pendingPerms.set(reqId, (permRes) => {
          finishPrompt(permRes?.outcome?.optionId ?? permRes?.outcome?.outcome ?? 'unknown');
        });
        send({
          jsonrpc: '2.0',
          id: reqId,
          method: 'session/request_permission',
          params: {
            sessionId: sid,
            toolCall: { toolCallId: 'tc_perm', title: toolName, name: toolName },
            options: [
              { optionId: 'allow_once', kind: 'allow_once', name: 'Allow' },
              { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
            ],
          },
        });
        return;
      }

      finishPrompt();
    }
  });
}
