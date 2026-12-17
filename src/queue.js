// Fila com concorrência configurável (padrão 1 = serial; com maxConcurrency > 1
// permite várias gerações em paralelo, ex.: 2 usuários no mesmo canal ou em
// canais diferentes).
// `onAhead(n)` (opcional, por tarefa) informa quantas tarefas precisam liberar
// vaga antes dela começar — 0 se já há vaga imediata — logo ao entrar e a cada
// avanço enquanto espera; não é chamado depois que a própria tarefa começa.
// Serve para o ⏳ mostrar a posição na fila (index.js).
export function createQueue({ maxConcurrency = 1 } = {}) {
  const limit = Math.max(1, Math.floor(Number(maxConcurrency) || 1));
  let size = 0; // em andamento + esperando
  let running = 0; // em andamento (0..limit)
  const waiting = []; // tickets das tarefas que ainda não começaram, em ordem

  const tell = (ticket, ahead) => {
    if (!ticket.onAhead || ticket.ahead === ahead) return;
    ticket.ahead = ahead;
    try {
      ticket.onAhead(ahead);
    } catch {
      // aviso de posição é cosmético: nunca derruba a fila
    }
  };

  const notifyWaiting = () => {
    waiting.forEach((ticket, index) => tell(ticket, index + 1));
  };

  const drain = () => {
    while (running < limit && waiting.length > 0) {
      const ticket = waiting.shift();
      running++;
      notifyWaiting();
      Promise.resolve()
        .then(() => ticket.task())
        .then(ticket.resolve, ticket.reject)
        .finally(() => {
          size--;
          running--;
          drain();
        });
    }
  };

  return {
    add(task, { onAhead } = {}) {
      size++;
      return new Promise((resolve, reject) => {
        const ticket = { task, onAhead, ahead: null, resolve, reject };
        if (running < limit && waiting.length === 0) {
          tell(ticket, 0);
          running++;
          Promise.resolve()
            .then(() => task())
            .then(resolve, reject)
            .finally(() => {
              size--;
              running--;
              drain();
            });
          return;
        }
        tell(ticket, waiting.length + 1);
        waiting.push(ticket);
      });
    },
    size: () => size,
    running: () => running,
  };
}
