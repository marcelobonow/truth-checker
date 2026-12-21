import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import * as oc from '../src/opencode.js';
import { createAcpClient } from '../src/acp-client.js';
import { formatFriendlyError, isTransientError, MODEL_UNAVAILABLE_ERROR_MESSAGE, PROVIDER_ERROR_MESSAGE } from '../src/bridge.js';

const FAKE = path.resolve('test/fake-opencode.js');
const fakeSpawn = (bin, args, opts) => spawn(process.execPath, [FAKE, ...args], opts);

function flagValue(args, flag) {
  const i = args.indexOf(flag);
  return i === -1 ? undefined : args[i + 1];
}

test('webDir, resolveBin, resolveTransport e metadados básicos do backend opencode', () => {
  assert.equal(oc.name, 'opencode');
  assert.equal(oc.supportsUsage, false);
  assert.equal(oc.webDir('C:/bot'), path.join('C:/bot', 'opencode', 'web'));
  assert.equal(oc.resolveBin({}), 'opencode');
  assert.equal(oc.resolveBin({ OPENCODE_BIN: '/usr/local/bin/opencode' }), '/usr/local/bin/opencode');
  assert.equal(oc.resolveTransport({}), 'acp');
  assert.equal(oc.resolveTransport({ OPENCODE_TRANSPORT: 'cli' }), 'cli');
  assert.equal(oc.resolveTransport({ OPENCODE_TRANSPORT: 'ACP' }), 'acp');
});

test('buildRequest e buildOpencodeConfig montam args, permissões e MCP por modo', () => {
  const web = oc.buildRequest({
    mode: 'web',
    prompt: 'oi',
    model: 'opencode/big-pickle',
    effort: 'low',
    sessionId: 'ses_1',
    runtime: { mcpUrl: 'http://127.0.0.1:4000/mcp/tok', oldMessageTools: true },
  });
  assert.deepEqual(web.args.slice(0, 3), ['run', '--format', 'json']);
  assert.equal(flagValue(web.args, '-m'), 'opencode/big-pickle#low');
  assert.equal(flagValue(web.args, '-s'), 'ses_1');
  assert.equal(web.mcpUrl, 'http://127.0.0.1:4000/mcp/tok');
  assert.ok(web.prompt.includes('mcp__discord__history_list'));

  const webCfg = oc.buildOpencodeConfig({ mode: 'web', instructionFile: '/tmp/i.md', mcpUrl: web.mcpUrl });
  assert.equal(webCfg.permission['*'], 'deny');
  assert.equal(webCfg.permission.webfetch, 'allow');
  assert.equal(webCfg.permission.websearch, 'allow');
  assert.equal(webCfg.mcp.discord.url, 'http://127.0.0.1:4000/mcp/tok');

  const fullCfg = oc.buildOpencodeConfig({ mode: 'full', mcpUrl: 'http://ignored' });
  assert.deepEqual(fullCfg.permission, { '*': 'allow' });
  assert.equal(fullCfg.mcp, undefined);

  const vision = oc.buildRequest({ mode: 'vision', prompt: 'descreva', sessionId: 'ses_1', imageFile: '/tmp/a.png' });
  assert.ok(!vision.args.includes('-s'));
  assert.equal(flagValue(vision.args, '-f'), '/tmp/a.png');
  assert.deepEqual(oc.buildOpencodeConfig({ mode: 'vision' }).permission, { '*': 'deny', read: 'allow' });
});

test('parseResult extrai texto final, sessionId, turnos, tokens e cache do NDJSON do CLI', () => {
  const out = [
    JSON.stringify({ type: 'step_start', sessionID: 'ses_abc', part: { type: 'step-start' } }),
    JSON.stringify({ type: 'text', sessionID: 'ses_abc', part: { type: 'text', text: 'vou buscar' } }),
    JSON.stringify({ type: 'tool_use', sessionID: 'ses_abc', part: { tool: 'websearch', state: { status: 'completed', input: { query: 'x' } } } }),
    JSON.stringify({ type: 'step_finish', sessionID: 'ses_abc', part: { reason: 'tool-calls', tokens: { input: 500, output: 10, cache: { read: 200, write: 50 } }, cost: 0 } }),
    JSON.stringify({ type: 'step_start', sessionID: 'ses_abc', part: { type: 'step-start' } }),
    JSON.stringify({ type: 'text', sessionID: 'ses_abc', part: { type: 'text', text: 'resposta final' } }),
    JSON.stringify({ type: 'step_finish', sessionID: 'ses_abc', part: { reason: 'stop', tokens: { input: 1000, output: 30, cache: { read: 700, write: 0 } }, cost: 0 } }),
  ].join('\n');
  const res = oc.parseResult(out);
  assert.equal(res.text, 'resposta final');
  assert.equal(res.sessionId, 'ses_abc');
  assert.equal(res.numTurns, 2);
  assert.equal(res.contextTokens, 1700);
  assert.equal(res.tokenUsage.length, 2);
  assert.equal(res.tokenUsage[1].cacheReadInputTokens, 700);
  assert.equal(res.costUsd, 0);
});

test('describeEvent e partialText funcionam tanto para CLI quanto para ACP', () => {
  // CLI
  assert.equal(oc.describeEvent({ type: 'reasoning' }), 'pensando');
  assert.equal(oc.describeEvent({ type: 'tool_use', part: { tool: 'websearch', state: { input: { query: 'node' } } } }), 'procurando na web: "node"');
  assert.equal(oc.describeEvent({ type: 'tool_use', part: { tool: 'discord_history_list', state: { input: { query: 'oi' } } } }), 'lendo mensagens antigas: "oi"');
  assert.equal(oc.describeEvent({ type: 'text', part: { text: 'olá' } }), 'gerando resposta');
  assert.equal(oc.partialText({ type: 'step_start' }), '');
  assert.equal(oc.partialText({ type: 'text', part: { text: 'olá' } }), 'olá');

  // ACP
  assert.equal(oc.describeEvent({ type: 'acp_update', update: { sessionUpdate: 'agent_thought_chunk' } }), 'pensando');
  assert.equal(oc.describeEvent({ type: 'acp_update', update: { sessionUpdate: 'tool_call', name: 'webfetch', rawInput: { url: 'https://a.b' } } }), 'lendo página: https://a.b');
  assert.equal(oc.partialText({ type: 'acp_message_start' }), '');
  assert.equal(oc.partialText({ type: 'acp_text', text: 'prévia' }), 'prévia');
});

test('parseListedModels e listModels identificam modelos free, agrupam por provedor e enriquecem com models.json', async () => {
  const execFake = (file, args, opts, cb) => cb(null, 'opencode/big-pickle\nopencode/minimax-m2.5-free\nopenrouter/qwen/qwen3:free\nanthropic/claude-sonnet-4-5\nopencode-go/deepseek-v4.1-flash\n');

  // Sem catálogo em cache: ainda identifica free e agrupa por provedor.
  const withoutCatalog = await oc.listModels({ bin: 'opencode', catalogPath: null, probeEfforts: null }, execFake);
  assert.equal(withoutCatalog.catalogFound, false);
  assert.equal(withoutCatalog.models.length, 5);
  const free = withoutCatalog.models.find((m) => m.id === 'opencode/minimax-m2.5-free');
  assert.equal(free.inputCost, 0);
  assert.equal(free.outputCost, 0);
  assert.equal(free.group, 'opencode');
  assert.match(free.label, /\[free\]/);
  const paid = withoutCatalog.models.find((m) => m.id === 'anthropic/claude-sonnet-4-5');
  assert.equal(paid.inputCost, null);
  assert.equal(paid.group, 'anthropic');
  assert.deepEqual(paid.efforts, []);

  // Com catálogo models.json: preenche esforços, nomes e preços.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-catalog-test-'));
  const catalogPath = path.join(tmpDir, 'models.json');
  try {
    fs.writeFileSync(catalogPath, JSON.stringify({
      'opencode-go': {
        models: {
          'deepseek-v4.1-flash': {
            name: 'DeepSeek V4.1 Flash',
            reasoning_options: [{ type: 'effort', values: ['low', 'high', 'max'] }],
            cost: { input: 0.15, output: 0.6, cache_read: 0.003 },
          },
        },
      },
      opencode: {
        models: {
          'big-pickle': {
            name: 'Big Pickle',
            cost: { input: 0, output: 0, cache_read: 0 },
          },
        },
      },
    }), 'utf8');

    const withCatalog = await oc.listModels({ bin: 'opencode', catalogPath, probeEfforts: null }, execFake);
    assert.equal(withCatalog.catalogFound, true);
    const ds = withCatalog.models.find((m) => m.id === 'opencode-go/deepseek-v4.1-flash');
    assert.equal(ds.label, 'DeepSeek V4.1 Flash');
    assert.deepEqual(ds.efforts, ['low', 'high', 'max']);
    assert.equal(ds.inputCost, 0.15);
    assert.equal(ds.outputCost, 0.6);
    assert.equal(ds.cacheReadCost, 0.003);

    const bp = withCatalog.models.find((m) => m.id === 'opencode/big-pickle');
    assert.equal(bp.label, 'Big Pickle [free]');
    assert.equal(bp.inputCost, 0);
    assert.deepEqual(bp.efforts, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('listModels: esforços via ACP sobrepõem o catálogo; falha na consulta mantém o catálogo', async () => {
  const execFake = (file, args, opts, cb) => cb(null, 'opencode-go/deepseek-v4.1-flash\nopencode-go/glm-5.4\n');
  const probe = async ({ ids }) => {
    assert.deepEqual(ids, ['opencode-go/deepseek-v4.1-flash', 'opencode-go/glm-5.4']);
    return new Map([['opencode-go/glm-5.4', ['low', 'high', 'max']]]);
  };
  const { models, catalogFound } = await oc.listModels({ bin: 'opencode', catalogPath: null, probeEfforts: probe }, execFake);
  assert.equal(catalogFound, true);
  assert.deepEqual(models.find((m) => m.id === 'opencode-go/glm-5.4').efforts, ['low', 'high', 'max']);
  assert.deepEqual(models.find((m) => m.id === 'opencode-go/deepseek-v4.1-flash').efforts, []);

  const failing = await oc.listModels({ bin: 'opencode', catalogPath: null, probeEfforts: async () => { throw new Error('acp caiu'); } }, execFake);
  assert.equal(failing.models.length, 2);
});

test('effortsFromConfigOptions: lê a opção effort e ignora "default"', () => {
  assert.deepEqual(oc.effortsFromConfigOptions([
    { id: 'model', type: 'select', options: [] },
    { id: 'effort', category: 'thought_level', options: [{ value: 'low' }, { value: 'high' }, { value: 'default' }] },
  ]), ['low', 'high']);
  assert.equal(oc.effortsFromConfigOptions([{ id: 'model', options: [] }]), null);
  assert.equal(oc.effortsFromConfigOptions(undefined), null);
});

test('run (CLI): passa prompt por stdin, configura MCP/permissões via OPENCODE_CONFIG_CONTENT e parseia resultado', async () => {
  const events = [];
  const req = oc.buildRequest({
    mode: 'web',
    prompt: 'olá cli',
    model: 'opencode/big-pickle',
    runtime: { mcpUrl: 'http://127.0.0.1:4000/mcp/123', oldMessageTools: true },
    transport: 'cli',
  });
  const res = await oc.run({ ...req, cwd: process.cwd(), bin: 'opencode', timeoutMs: 5000, onEvent: (e) => events.push(e) }, fakeSpawn);
  assert.equal(res.sessionId, 'ses_cli_new');
  assert.match(res.text, /cli-echo:.*olá cli.*mcp=true \| perm=deny/s);
  assert.equal(res.contextTokens, 3500);
  assert.ok(events.some((e) => e.type === 'tool_use'));
});

test('run (CLI): sessão inexistente rejeita e isSessionMissing reconhece', async () => {
  process.env.FAKE_OPENCODE_NO_SESSION = '1';
  try {
    const req = oc.buildRequest({ mode: 'web', prompt: 'oi', sessionId: 'ses_missing', transport: 'cli' });
    await assert.rejects(
      oc.run({ ...req, cwd: process.cwd(), bin: 'opencode', timeoutMs: 5000 }, fakeSpawn),
      (err) => oc.isSessionMissing(err),
    );
  } finally {
    delete process.env.FAKE_OPENCODE_NO_SESSION;
  }
});

test('run (ACP): reutiliza o processo persistente (mesmo PID), faz streaming e aplica permissões por modo', async (t) => {
  t.after(() => oc.close());

  const events1 = [];
  const req1 = oc.buildRequest({
    mode: 'web',
    prompt: 'primeira pergunta __ASK_PERM_WEBFETCH__',
    model: 'opencode/minimax-m2.5-free',
    effort: 'high',
    runtime: { mcpUrl: 'http://127.0.0.1:4000/mcp/a', oldMessageTools: true },
    transport: 'acp',
  });
  const r1 = await oc.run({ ...req1, cwd: process.cwd(), bin: 'opencode', timeoutMs: 5000, onEvent: (e) => events1.push(e) }, fakeSpawn);
  assert.equal(r1.sessionId, 'ses_acp_1');
  assert.match(r1.text, /model=opencode\/minimax-m2\.5-free \| effort=high \| mcp=1 \| url=\S+ \| perm=allow_once/);
  assert.equal(r1.contextTokens, 1100, 'contexto vem de usage_update.used');
  assert.equal(r1.tokenUsage[0].inputTokens, 2000, 'entrada inclui o cache');
  assert.equal(r1.costUsd, undefined, 'custo acumulado da sessão não vira custo da geração');
  assert.equal(r1.tokenUsage[0].cacheReadInputTokens, 800);
  assert.ok(events1.some((e) => e.type === 'acp_text'));
  const pid1 = /pid=(\d+)/.exec(r1.text)?.[1];
  assert.ok(pid1);

  // Segunda chamada na mesma sessão web deve reutilizar o mesmo processo ACP (mesmo PID)
  // e rejeitar bash no modo web.
  const req2 = oc.buildRequest({
    mode: 'web',
    prompt: 'segunda pergunta __ASK_PERM_BASH__',
    model: 'opencode/minimax-m2.5-free',
    sessionId: r1.sessionId,
    transport: 'acp',
  });
  const r2 = await oc.run({ ...req2, cwd: process.cwd(), bin: 'opencode', timeoutMs: 5000 }, fakeSpawn);
  const pid2 = /pid=(\d+)/.exec(r2.text)?.[1];
  assert.equal(pid2, pid1, 'processo ACP deveria permanecer quente entre chamadas');
  assert.match(r2.text, /perm=reject_once/);

  // No modo full, bash é aprovado automaticamente.
  const reqFull = oc.buildRequest({
    mode: 'full',
    prompt: 'rodar __ASK_PERM_BASH__',
    transport: 'acp',
  });
  const rFull = await oc.run({ ...reqFull, cwd: process.cwd(), bin: 'opencode', timeoutMs: 5000 }, fakeSpawn);
  assert.match(rFull.text, /perm=allow_once/);
});

test('run (ACP): sessão inexistente em session/load é reconhecida por isSessionMissing', async (t) => {
  t.after(() => oc.close());
  const req = oc.buildRequest({ mode: 'web', prompt: 'oi', sessionId: 'ses_missing', transport: 'acp' });
  await assert.rejects(
    oc.run({ ...req, cwd: process.cwd(), bin: 'opencode', timeoutMs: 5000 }, fakeSpawn),
    (err) => oc.isSessionMissing(err),
  );
});

test('run (ACP): idleTimeoutMs interrompe com IDLE_TIMEOUT e abort rejeita com AbortError', async (t) => {
  t.after(() => oc.close());
  const reqIdle = oc.buildRequest({ mode: 'web', prompt: '__HANG__', transport: 'acp' });
  await assert.rejects(
    oc.run({ ...reqIdle, cwd: process.cwd(), bin: 'opencode', timeoutMs: 5000, idleTimeoutMs: 80 }, fakeSpawn),
    (err) => err.code === 'IDLE_TIMEOUT',
  );

  const ac = new AbortController();
  const reqAbort = oc.buildRequest({ mode: 'web', prompt: '__HANG__', transport: 'acp' });
  setTimeout(() => ac.abort(), 50);
  await assert.rejects(
    oc.run({ ...reqAbort, cwd: process.cwd(), bin: 'opencode', timeoutMs: 5000, signal: ac.signal }, fakeSpawn),
    (err) => err.name === 'AbortError',
  );
});

const acpRun = (extra, spawnImpl = fakeSpawn) => {
  const { timeoutMs = 5000, idleTimeoutMs, onEvent, signal, ...req } = extra;
  return oc.run({
    ...oc.buildRequest({ mode: 'web', prompt: 'oi', effort: null, transport: 'acp', ...req }),
    cwd: process.cwd(), bin: 'opencode', timeoutMs, idleTimeoutMs, onEvent, signal,
  }, spawnImpl);
};
const pidOf = (res) => /pid=(\d+)/.exec(res.text)?.[1];

test('run (ACP): reaplica o esforço ao trocar de modelo e volta ao padrão quando não há esforço', async (t) => {
  t.after(() => oc.close());
  const a = await acpRun({ model: 'opencode/m1', effort: 'low' });
  assert.match(a.text, /model=opencode\/m1 \| effort=low/);
  const b = await acpRun({ sessionId: a.sessionId, model: 'opencode/m2', effort: 'low' });
  assert.match(b.text, /model=opencode\/m2 \| effort=low/);
  const c = await acpRun({ sessionId: a.sessionId, model: 'opencode/m2', effort: null });
  assert.match(c.text, /model=opencode\/m2 \| effort=default/);
});

test('run (ACP): esforço que o modelo não tem gera aviso e usa o padrão', async (t) => {
  t.after(() => oc.close());
  const events = [];
  const res = await acpRun({ model: 'opencode/sem-esforco', effort: 'low', onEvent: (e) => events.push(e) });
  assert.match(res.text, /effort=default/);
  assert.match(oc.describeEvent(events.find((e) => e.type === 'acp_warning')), /esforço "low" não existe/);
});

test('run (ACP): modelo recusado falha com mensagem própria em vez de responder com o anterior', async (t) => {
  t.after(() => oc.close());
  const a = await acpRun({ model: 'opencode/m1' });
  await assert.rejects(acpRun({ sessionId: a.sessionId, model: 'opencode/naoexiste' }), (err) => {
    assert.equal(formatFriendlyError(err), MODEL_UNAVAILABLE_ERROR_MESSAGE);
    assert.equal(oc.isSessionMissing(err), false);
    assert.equal(isTransientError(err), false);
    return true;
  });
});

test('run (ACP): gerações simultâneas usam processos diferentes, cada uma com seu MCP', async (t) => {
  t.after(() => oc.close());
  const [a, b] = await Promise.all(['a', 'b'].map((id) => acpRun({ runtime: { mcpUrl: `http://127.0.0.1:4000/mcp/${id}` } })));
  assert.notEqual(pidOf(a), pidOf(b));
  assert.match(a.text, /url=\S+\/mcp\/a /);
  assert.match(b.text, /url=\S+\/mcp\/b /);
});

test('run (ACP): timeout cancela o prompt e a sessão aceita o próximo', async (t) => {
  t.after(() => oc.close());
  const a = await acpRun({});
  await assert.rejects(acpRun({ sessionId: a.sessionId, prompt: '__HANG__', timeoutMs: 100 }), /tempo limite/);
  const b = await acpRun({ sessionId: a.sessionId });
  assert.equal(pidOf(b), pidOf(a), 'cancelamento confirmado mantém o processo');
});

test('run (ACP): processo que morre é reaberto e a sessão recarregada, também no modo full', async (t) => {
  t.after(() => oc.close());
  const children = [];
  const spy = (...args) => { const child = fakeSpawn(...args); children.push(child); return child; };
  const a = await acpRun({ mode: 'full', model: 'opencode/m1', effort: 'low' }, spy);
  const closed = new Promise((resolve) => children[0].once('close', resolve));
  children[0].kill('SIGKILL');
  await closed;
  const b = await acpRun({ mode: 'full', sessionId: a.sessionId, model: 'opencode/m1', effort: 'low' }, spy);
  assert.equal(b.sessionId, a.sessionId);
  assert.notEqual(pidOf(b), pidOf(a));
  assert.match(b.text, /model=opencode\/m1 \| effort=low/);
});

test('run (ACP): falha repetida do provedor avisa e desiste, sem nova tentativa do bot', async (t) => {
  t.after(() => oc.close());
  const activities = [];
  await assert.rejects(acpRun({ prompt: '__RETRY__', onEvent: (e) => activities.push(oc.describeEvent(e)) }), (err) => {
    assert.equal(err.code, 'PROVIDER_RETRY');
    assert.equal(err.data.status, 500);
    assert.equal(formatFriendlyError(err), PROVIDER_ERROR_MESSAGE);
    assert.equal(isTransientError(err), false);
    return true;
  });
  assert.ok(activities.includes('provedor do modelo falhou (HTTP 500); aguardando a tentativa 2'));
});

test('providerRetryError: tolera as primeiras falhas e desiste na hora se a espera for longa', () => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  const retry = (attempt, seconds) => ({ attempt, nextRetryAt: new Date(now + seconds * 1000).toISOString(), error: { status: 429, message: 'x' } });
  assert.equal(oc.providerRetryError(null, now), null);
  assert.equal(oc.providerRetryError(retry(2, 5), now), null);
  assert.equal(oc.providerRetryError(retry(5, 5), now).code, 'PROVIDER_RETRY');
  const long = oc.providerRetryError(retry(2, 120), now);
  assert.equal(long.data.retryAfterMs, 120_000);
  assert.match(formatFriendlyError(long), /~2 min/);
});

test('cliente ACP: cancelamento sem confirmação e inicialização travada descartam o processo', async (t) => {
  const pids = [];
  const spy = (...args) => { const child = fakeSpawn(...args); pids.push(child.pid); return child; };
  const stuck = createAcpClient({ bin: 'opencode', cwd: process.cwd(), spawnImpl: spy, recycleOnStuckCancel: true, cancelGraceMs: 50 });
  t.after(() => stuck.close());
  const { sessionId } = await stuck.newSession({});
  await assert.rejects(stuck.prompt({ sessionId, prompt: '__STUCK__', timeoutMs: 50 }), /tempo limite/);
  assert.equal(stuck.isAlive(), false);
  await stuck.newSession({});
  assert.equal(new Set(pids).size, 2);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-oc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, FAKE_OPENCODE_INIT_HANG_ONCE: path.join(dir, 'travou') };
  const hung = createAcpClient({ bin: 'opencode', cwd: process.cwd(), env, spawnImpl: spy, initTimeoutMs: 1500 });
  t.after(() => hung.close());
  await assert.rejects(hung.ensureReady(), /tempo limite/);
  await hung.ensureReady();
  assert.equal(new Set(pids).size, 4);
});
