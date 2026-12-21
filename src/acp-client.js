import { spawn } from 'node:child_process';

// Cliente reutilizável de ACP (Agent Client Protocol — JSON-RPC 2.0 sobre stdio).
// Mantém o processo do agente vivo entre chamadas (eliminando o cold start do
// CLI por mensagem) e roteia notificações `session/update` por `sessionId`,
// permitindo múltiplas sessões em paralelo no mesmo processo quando o agente
// suportar. Usado pelo OpenCode (`opencode acp`) e pronto para outros agentes ACP.

const PROTOCOL_VERSION = 1;
const DEFAULT_INIT_TIMEOUT_MS = 30_000;
const DEFAULT_CANCEL_GRACE_MS = 5_000;

function abortError() {
  const err = new Error('geração cancelada');
  err.name = 'AbortError';
  return err;
}

function killTree(child) {
  if (!child) return;
  if (process.platform === 'win32' && child.pid) {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => {});
  } else {
    try { child.kill('SIGKILL'); } catch { /* processo já encerrado */ }
  }
}

// true se a promise terminar (com sucesso ou erro) dentro de `ms`.
function settlesWithin(promise, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    const done = () => { clearTimeout(timer); resolve(true); };
    promise.then(done, done);
  });
}

// Decide a resposta padrão para `session/request_permission` quando o chamador
// não fornece um handler específico: `allowPermissions` aprova a primeira opção
// de permissão; caso contrário, rejeita/cancela.
function defaultPermissionOutcome(params, allowPermissions) {
  const options = Array.isArray(params?.options) ? params.options : [];
  if (allowPermissions) {
    const allow = options.find((opt) => opt?.kind === 'allow_once' || opt?.kind === 'allow_always') ?? options[0];
    if (allow?.optionId) return { outcome: { outcome: 'selected', optionId: allow.optionId } };
  }
  const reject = options.find((opt) => opt?.kind === 'reject_once' || opt?.kind === 'reject_always');
  if (reject?.optionId) return { outcome: { outcome: 'selected', optionId: reject.optionId } };
  return { outcome: { outcome: 'cancelled' } };
}

export function createAcpClient({
  bin,
  args = ['acp'],
  cwd,
  env,
  label = 'acp',
  allowPermissions = false,
  clientInfo = { name: 'discord-claude-bridge', version: '0.1.0' },
  initTimeoutMs = DEFAULT_INIT_TIMEOUT_MS,
  // true: prompt interrompido (timeout, inatividade, cancelamento) espera o
  // agente confirmar o session/cancel; sem confirmação em `cancelGraceMs`, o
  // processo é encerrado e o próximo uso abre outro. Só para quem roda uma
  // geração por processo: encerrar derruba tudo o que estiver nele.
  recycleOnStuckCancel = false,
  cancelGraceMs = DEFAULT_CANCEL_GRACE_MS,
  spawnImpl = spawn,
}) {
  let child = null;
  let initPromise = null;
  let initialized = false;
  let agentCapabilities = {};
  let agentInfo = null;
  let nextId = 1;
  let stdoutPending = '';
  let stderrTail = '';

  // Requisições pendentes Client -> Agent: id -> { resolve, reject, timer, onAbort, signal }
  const pending = new Map();
  // Listeners ativos de `session/update` por sessionId: sessionId -> Set<fn>
  const updateListeners = new Map();
  // Handlers de `session/request_permission` por sessionId: sessionId -> fn
  const permissionHandlers = new Map();

  const writeMessage = (payload) => {
    if (!child || child.killed || !child.stdin?.writable) {
      throw new Error(`${label} ACP não está em execução`);
    }
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  };

  const failAll = (err) => {
    initialized = false;
    initPromise = null;
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.signal?.removeEventListener?.('abort', entry.onAbort);
      entry.reject(err);
      pending.delete(id);
    }
  };

  const handleAgentRequest = async (msg) => {
    const { id, method, params } = msg;
    try {
      if (method === 'session/request_permission') {
        const handler = params?.sessionId ? permissionHandlers.get(params.sessionId) : null;
        const result = handler
          ? await handler(params)
          : defaultPermissionOutcome(params, allowPermissions);
        writeMessage({ jsonrpc: '2.0', id, result });
        return;
      }
      writeMessage({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    } catch (err) {
      try {
        writeMessage({
          jsonrpc: '2.0',
          id,
          error: { code: -32000, message: err?.message ?? 'Internal error' },
        });
      } catch { /* processo já encerrou */ }
    }
  };

  const handleLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    // Resposta do agente para uma requisição nossa (tem id, sem method).
    if (msg.id != null && !msg.method) {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      entry.signal?.removeEventListener?.('abort', entry.onAbort);
      if (msg.error) {
        const err = new Error(`${label} ACP erro (${msg.error.code ?? 'unknown'}): ${msg.error.message ?? 'erro desconhecido'}`);
        err.code = msg.error.code;
        err.data = msg.error.data;
        err.stderr = stderrTail;
        entry.reject(err);
      } else {
        entry.resolve(msg.result ?? {});
      }
      return;
    }

    // Requisição iniciada pelo agente (tem id e method).
    if (msg.id != null && msg.method) {
      void handleAgentRequest(msg);
      return;
    }

    // Notificação do agente (sem id, com method).
    if (msg.method === 'session/update' && msg.params) {
      const sid = msg.params.sessionId;
      const listeners = sid ? updateListeners.get(sid) : null;
      if (listeners) {
        for (const fn of listeners) {
          try { fn(msg.params); } catch { /* listener cosmético não derruba o cliente */ }
        }
      }
    }
  };

  const sendRequest = (method, params, { timeoutMs = 60_000, signal } = {}) => new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const id = nextId++;
    let timer = null;
    const onAbort = () => {
      if (!pending.has(id)) return;
      pending.delete(id);
      clearTimeout(timer);
      reject(abortError());
    };
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        signal?.removeEventListener?.('abort', onAbort);
        const err = new Error(`${label} ACP excedeu o tempo limite de ${timeoutMs} ms em ${method}`);
        err.unresponsive = true; // o agente nem respondeu a requisição
        reject(err);
      }, timeoutMs);
    }
    signal?.addEventListener?.('abort', onAbort, { once: true });
    pending.set(id, { resolve, reject, timer, onAbort, signal });
    try {
      writeMessage({ jsonrpc: '2.0', id, method, params });
    } catch (err) {
      pending.delete(id);
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      reject(err);
    }
  });

  const sendNotification = (method, params) => {
    try {
      writeMessage({ jsonrpc: '2.0', method, params });
    } catch { /* best-effort */ }
  };

  const spawnProcess = () => {
    stderrTail = '';
    stdoutPending = '';
    const [file, fileArgs] = /\.m?js$/i.test(bin) ? [process.execPath, [bin, ...args]] : [bin, args];
    const spawnOpts = { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true };
    if (env) spawnOpts.env = env;
    const proc = spawnImpl(file, fileArgs, spawnOpts);
    child = proc;

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      if (child !== proc) return; // processo já descartado por close()
      stdoutPending += chunk;
      const lines = stdoutPending.split('\n');
      stdoutPending = lines.pop();
      for (const line of lines) handleLine(line);
    });

    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-4000);
    });

    proc.stdin.on('error', () => {});

    proc.on('error', (err) => {
      if (child !== proc) return;
      child = null;
      err.stderr = stderrTail;
      failAll(err);
    });

    proc.on('close', (code) => {
      // Encerrado por close(): as pendências já falharam lá, e as atuais podem
      // ser de um processo novo.
      if (child !== proc) return;
      if (stdoutPending) {
        const rest = stdoutPending;
        stdoutPending = '';
        handleLine(rest);
      }
      child = null;
      const err = new Error(`${label} ACP encerrou com código ${code}${stderrTail ? `: ${stderrTail.trim().slice(0, 500)}` : ''}`);
      err.code = code;
      err.stderr = stderrTail;
      failAll(err);
    });
  };

  const initialize = async () => {
    if (!child || child.killed) spawnProcess();
    const proc = child;
    try {
      const res = await sendRequest('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo,
      }, { timeoutMs: initTimeoutMs });
      agentCapabilities = res.agentCapabilities ?? res.capabilities ?? {};
      agentInfo = res.agentInfo ?? null;
      initialized = true;
      return { agentCapabilities, agentInfo };
    } catch (err) {
      // Processo que não inicializou não é reaproveitado: a próxima chamada
      // abre outro.
      if (child === proc) close();
      throw err;
    }
  };

  // A inicialização é compartilhada por todos que esperam: cancelar um deles
  // só interrompe a espera dele.
  const ensureReady = async (signal) => {
    if (signal?.aborted) throw abortError();
    if (initialized && child && !child.killed) return { agentCapabilities, agentInfo };
    if (!initPromise) {
      const current = initialize().finally(() => {
        if (initPromise === current) initPromise = null;
      });
      initPromise = current;
    }
    if (!signal) return initPromise;
    let onAbort;
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(abortError());
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      return await Promise.race([initPromise, aborted]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  };

  const newSession = async ({ cwd: sessionCwd = cwd, mcpServers = [], ...extra } = {}, opts = {}) => {
    await ensureReady(opts.signal);
    return sendRequest('session/new', { cwd: sessionCwd, mcpServers, ...extra }, opts);
  };

  const loadSession = async ({ sessionId, cwd: sessionCwd = cwd, mcpServers = [] }, opts = {}) => {
    await ensureReady(opts.signal);
    return sendRequest('session/load', { sessionId, cwd: sessionCwd, mcpServers }, opts);
  };

  const setModel = async ({ sessionId, modelId }, opts = {}) => {
    if (!modelId) return null;
    await ensureReady(opts.signal);
    try {
      return await sendRequest('session/set_model', { sessionId, modelId }, opts);
    } catch (err) {
      if (err?.code === -32601) {
        // Agentes mais recentes usam session/set_config_option para modelo.
        return sendRequest('session/set_config_option', { sessionId, configId: 'model', value: modelId }, opts).catch(() => null);
      }
      throw err;
    }
  };

  const setConfigOption = async ({ sessionId, configId, value }, opts = {}) => {
    if (value == null) return null;
    await ensureReady(opts.signal);
    return sendRequest('session/set_config_option', { sessionId, configId, value }, opts);
  };

  const cancelSession = (sessionId) => {
    if (!sessionId) return;
    sendNotification('session/cancel', { sessionId });
  };

  const prompt = async ({
    sessionId,
    prompt: content,
    timeoutMs = 600_000,
    idleTimeoutMs = 0,
    signal,
    onUpdate,
    onPermission,
  }) => {
    await ensureReady(signal);
    if (signal?.aborted) throw abortError();

    const blocks = Array.isArray(content) ? content : [{ type: 'text', text: String(content ?? '') }];
    let idleTimer = null;
    let settled = false;
    // Interrupção pelo nosso lado (timeout, inatividade, cancelamento ou
    // decisão do chamador via onUpdate).
    let interruption = null;
    let rejectInterrupted;
    const interrupted = new Promise((_, reject) => { rejectInterrupted = reject; });
    interrupted.catch(() => {});
    const interrupt = (err) => {
      if (settled || interruption) return;
      interruption = err;
      clearTimeout(idleTimer);
      rejectInterrupted(err);
    };

    const armIdle = () => {
      if (!(idleTimeoutMs > 0) || settled || interruption) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        // Sem "timeout"/"tempo limite" no texto: evita retry em isTransientError (bridge.js).
        const err = new Error(`${label} ficou ${Math.round(idleTimeoutMs / 1000)} s sem nenhuma atividade e foi interrompido`);
        err.code = 'IDLE_TIMEOUT';
        interrupt(err);
      }, idleTimeoutMs);
    };
    const timeoutTimer = timeoutMs > 0
      ? setTimeout(() => interrupt(new Error(`${label} ACP excedeu o tempo limite de ${timeoutMs} ms em session/prompt`)), timeoutMs)
      : null;
    const onAbort = () => interrupt(abortError());
    signal?.addEventListener?.('abort', onAbort, { once: true });

    const cleanup = () => {
      settled = true;
      clearTimeout(idleTimer);
      clearTimeout(timeoutTimer);
      listeners.delete(listener);
      if (listeners.size === 0 && updateListeners.get(sessionId) === listeners) updateListeners.delete(sessionId);
      if (onPermission && permissionHandlers.get(sessionId) === onPermission) {
        permissionHandlers.delete(sessionId);
      }
      signal?.removeEventListener?.('abort', onAbort);
    };

    let listeners = updateListeners.get(sessionId);
    if (!listeners) {
      listeners = new Set();
      updateListeners.set(sessionId, listeners);
    }
    const listener = (params) => {
      if (interruption) return;
      armIdle();
      onUpdate?.(params, { interrupt });
    };
    listeners.add(listener);
    if (onPermission) permissionHandlers.set(sessionId, onPermission);

    armIdle();

    try {
      const request = sendRequest('session/prompt', { sessionId, prompt: blocks }, { timeoutMs: 0 });
      request.catch(() => {}); // interrompido: ninguém mais espera por ela
      try {
        return await Promise.race([request, interrupted]);
      } catch (err) {
        // Sem o cancel, o agente segue gerando e recusa o próximo prompt da
        // sessão ("already has an active ACP prompt").
        if (interruption) {
          cancelSession(sessionId);
          if (recycleOnStuckCancel && !(await settlesWithin(request, cancelGraceMs))) close();
        }
        throw err;
      }
    } finally {
      cleanup();
    }
  };

  const close = () => {
    const proc = child;
    child = null;
    failAll(new Error(`${label} ACP foi encerrado`));
    if (!proc) return;
    try { proc.stdin?.end(); } catch { /* ignore */ }
    killTree(proc);
  };

  return {
    ensureReady,
    newSession,
    loadSession,
    setModel,
    setConfigOption,
    cancelSession,
    prompt,
    close,
    get capabilities() { return agentCapabilities; },
    get info() { return agentInfo; },
    isAlive: () => Boolean(initialized && child && !child.killed),
  };
}
