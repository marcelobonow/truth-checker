// Divide um texto em blocos que cabem no limite de mensagem do Discord (2000),
// preferindo cortar em quebra de linha, depois espaço, e por último no limite.
// Quando o corte cai dentro de um bloco de código (```), fecha a cerca no fim
// do bloco e reabre no início do próximo com a mesma linguagem.

// Linha de cerca: só crases de abertura + info sem crase (```js x``` numa linha é trecho inline, não cerca)
const FENCE_RE = /^\s{0,3}`{3,}([^`]*)$/;
const CLOSE = '\n```';
// Menor bloco cercado viável: '```\n' (4) + 1 char de conteúdo + CLOSE. Com um
// limite menor que isso, fechar a cerca estoura o limite (caso degenerado):
// o bloco sai maior que o limite, mas o loop sempre avança e termina.
const MIN_FENCED_CHUNK = 4 + 1 + CLOSE.length;
const SEPARATORS = ['\n', ' '];

export function splitMessage(text, limit = 2000) {
  // limite inválido (NaN, infinito, < 1) cairia num loop sem progresso
  limit = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 2000;
  const chunks = [];
  let rest = text.trim();
  let openFence = null; // info da cerca aberta no bloco anterior ('' ou 'js'), ou null

  while (rest.length > 0) {
    // Se prefix + CLOSE não deixam espaço para conteúdo, encurta a info da
    // cerca reaberta (pode até sumir) para o bloco cercado caber no limite.
    // Em limites degenerados (< 1 char de conteúdo), ela fica em ''.
    let prefix = openFence === null ? '' : '```' + openFence + '\n';
    if (openFence !== null && limit - prefix.length - CLOSE.length < 1) {
      const info = openFence.slice(0, Math.max(0, limit - MIN_FENCED_CHUNK));
      openFence = info;
      prefix = '```' + info + '\n';
    }
    const budget = Math.max(limit - prefix.length, 1);

    if (rest.length <= budget) {
      chunks.push(prefix + rest);
      break;
    }

    let cut = Math.min(findCut(rest, budget), rest.length);
    let piece = rest.slice(0, cut);
    let fence = fenceStateAfter(prefix + piece);
    if (fence !== null) {
      // precisa de espaço para fechar a cerca. O segundo corte tem mínimo 1
      // (bug 08: sem isso, com budget - CLOSE.length <= 0, o corte era 0 —
      // ou negativo, com slice(0, -1) estourando o limite — e o loop travava).
      const closeBudget = budget - CLOSE.length;
      if (closeBudget <= 0) {
        cut = 1;
      } else if (cut <= closeBudget) {
        // já cabe com a cerca fechada
      } else {
        cut = Math.max(findCut(rest, closeBudget), 1);
      }
      piece = rest.slice(0, cut);
      fence = fenceStateAfter(prefix + piece);
    }

    chunks.push(prefix + piece + (fence !== null ? CLOSE : ''));
    openFence = fence;
    // descarta só o separador usado no corte (quebra de linha ou espaço)
    rest = rest.slice(SEPARATORS.includes(rest[cut]) ? cut + 1 : cut);
  }

  return chunks;
}

function findCut(s, budget) {
  for (const sep of SEPARATORS) {
    const idx = s.lastIndexOf(sep, budget);
    if (idx > 0) return idx;
  }
  return budget;
}

function fenceStateAfter(text) {
  let open = null;
  for (const line of text.split('\n')) {
    const m = FENCE_RE.exec(line);
    if (!m) continue;
    open = open === null ? m[1].trim() : null;
  }
  return open;
}
