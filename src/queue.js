// Fila serial: garante uma única chamada ao backend rodando por vez.
// `onAhead(n)` (opcional, por tarefa) informa quantas tarefas estão na frente
// dela — a que está rodando conta — logo ao entrar e a cada vez que o número
// muda enquanto ela espera; não é chamado depois que a própria tarefa começa.
// Serve para o ⏳ mostrar a posição na fila (index.js).
export function createQueue() {
  let tail = Promise.resolve();
  let size = 0; // em andamento + esperando
  let running = 0; // 0 ou 1 (fila serial)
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

  return {
    add(task, { onAhead } = {}) {
      size++;
      const ticket = { onAhead, ahead: null };
      tell(ticket, waiting.length + running);
      waiting.push(ticket);
      const run = tail.then(() => {
        waiting.splice(waiting.indexOf(ticket), 1);
        running = 1;
        waiting.forEach((other, index) => tell(other, index + running));
        return task();
      }).finally(() => {
        size--;
        running = 0;
      });
      tail = run.catch(() => {}); // uma falha não trava as próximas
      return run;
    },
    size: () => size,
  };
}
