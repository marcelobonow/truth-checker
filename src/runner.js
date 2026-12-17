import { spawn } from 'node:child_process';

// Roda um CLI headless uma vez. O prompt vai por stdin (evita limite e escape
// de argumentos no Windows); stdout é um stream NDJSON, entregue linha a linha
// a `onEvent` conforme chega (via `parseLine`), e o resultado final vem de
// `parseResult(stdout)`. `label` é o nome usado nas mensagens de erro.
// `bin` terminado em .mjs/.js roda pelo node (shims npm no Windows são .cmd,
// que o spawn sem shell não executa).
// Com `resultOnFailure`, saída com código ≠ 0 que ainda assim traz resultado
// resolve com ele (ex.: teto de turnos), em vez de rejeitar.
// `timeoutMs` é o teto absoluto da execução; `idleTimeoutMs` (0 = desligado)
// é o teto SEM atividade: cada pedaço de stdout (evento do stream, delta de
// texto ou de raciocínio) reinicia a contagem. Um modelo que segue pensando ou
// escrevendo não é cortado por ele; um que travou é, sem esperar o teto
// absoluto. O erro tem `code: 'IDLE_TIMEOUT'`.
export function runCli({ prompt, args, cwd, bin, env, timeoutMs = 600_000, idleTimeoutMs = 0, onEvent = () => { }, signal, parseResult, parseLine, label, resultOnFailure = false }, spawnImpl = spawn) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const [file, fileArgs] = /\.m?js$/i.test(bin) ? [process.execPath, [bin, ...args]] : [bin, args];
    const spawnOpts = { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true };
    if (env) spawnOpts.env = env;
    const child = spawnImpl(file, fileArgs, spawnOpts);
    let stdout = '';
    let stderr = '';
    let settled = false;
    let idleTimer = null;

    // Rejeita na hora: não espera o 'close', que pode nunca vir se um
    // processo-neto (ex.: comando do Bash) continuar segurando o stdout.
    const fail = (err) => {
      settled = true;
      clearTimeout(timer);
      clearTimeout(idleTimer);
      killTree(child);
      reject(err);
    };
    const timer = setTimeout(() => fail(new Error(`${label} excedeu o tempo limite de ${timeoutMs} ms`)), timeoutMs);
    // Sem "tempo limite"/"timeout" no texto de propósito: isTransientError
    // (bridge.js) repetiria a chamada, e quem travou uma vez segura a fila de
    // novo. Parado é parado: falha logo e libera a vez.
    const armIdle = () => {
      if (!(idleTimeoutMs > 0) || settled) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        const err = new Error(`${label} ficou ${Math.round(idleTimeoutMs / 1000)} s sem nenhuma atividade e foi interrompido`);
        err.code = 'IDLE_TIMEOUT';
        fail(err);
      }, idleTimeoutMs);
    };
    armIdle();
    // Cancelamento externo (ex.: autor mandou mensagem nova): mesmo tratamento do timeout
    const onAbort = () => fail(abortError());
    signal?.addEventListener('abort', onAbort, { once: true });

    let pending = ''; // pedaço de linha ainda incompleto
    // console.error em vez do logger compartilhado: importá-lo abriria os transports pino (pino-pretty/pino-roll, logs/bot.*.log) em todo import/teste do runner.
    const dispatch = (line) => {
      const event = parseLine(line);
      if (!event) return;
      try {
        onEvent(event);
      } catch (err) {
        console.error(`onEvent de ${label} lançou exceção (evento ignorado, seguindo): ${err?.message ?? err}`);
      }
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      armIdle();
      stdout += d;
      pending += d;
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) dispatch(line);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => (stderr += d));

    child.on('error', (err) => {
      clearTimeout(timer);
      clearTimeout(idleTimer);
      signal?.removeEventListener('abort', onAbort);
      if (!settled) reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      clearTimeout(idleTimer);
      signal?.removeEventListener('abort', onAbort);
      if (settled) return;
      // Última linha sem \n final: entrega a onEvent antes de resolver/rejeitar (RISK-22).
      if (pending) {
        const lastLine = pending;
        pending = '';
        dispatch(lastLine);
      }
      if (code !== 0) {
        const partial = resultOnFailure ? tryParse(parseResult, stdout) : null;
        if (partial) return resolve(partial);
        const err = new Error(`${label} saiu com código ${code}: ${(stderr || stdout).trim().slice(0, 500)}`);
        Object.assign(err, { code, stderr, stdout }); // saída completa para quem precisar inspecionar
        return reject(err);
      }
      try {
        resolve(parseResult(stdout));
      } catch (err) {
        reject(err);
      }
    });

    child.stdin.on('error', () => { }); // EPIPE se o processo morrer antes de ler
    child.stdin.end(prompt);
  });
}

function tryParse(parseResult, stdout) {
  try {
    return parseResult(stdout);
  } catch {
    return null;
  }
}

function abortError() {
  const err = new Error('geração cancelada');
  err.name = 'AbortError';
  return err;
}

// Mata o processo e os descendentes (no Windows, kill() só atinge o pai).
function killTree(child) {
  if (process.platform === 'win32' && child.pid) {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => { });
  } else {
    child.kill('SIGKILL');
  }
}
