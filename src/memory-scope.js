// Escopo MCP da memória de links (feature C): ferramentas extras no mesmo
// servidor MCP do histórico (src/mcp-server.js), no MESMO formato de
// createHistoryScope ({ tools, call }). A leitura é estrita à guilda do escopo:
// o modelo nunca sai dela nem recebe guildId como argumento. Retenção de 30
// dias na própria store (listLinks poda e filtra).

const QUERY_MAX = 200;
const TOPIC_MAX = 200;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const READ_MAX_CHARS = 20_000;

export const MEMORY_TOOLS = [
  {
    name: 'memory_links_list',
    description: 'Lista os links que as pessoas compartilharam neste servidor nos últimos 30 dias (tema, resumo curto de uma frase e URL), do mais recente para o mais antigo. Filtro opcional query (palavras-chave; ignora acentos, maiúsculas e pequenas diferenças de digitação; não é busca semântica). Use para "qual era aquele link de X?", "me manda o link que postaram sobre Y" e assuntos parecidos. Só enxerga o servidor desta conversa.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: QUERY_MAX, description: 'Palavras-chave do tema ou do resumo do link.' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, description: `Máximo de links (padrão ${DEFAULT_LIMIT}, máximo ${MAX_LIMIT}).` },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'memory_links_read',
    description: 'Lê todas as entradas da memória de links deste servidor que casam com o termo (tema), nos últimos 30 dias: tema, resumo, URL, canal e data de cada link, até 50 entradas. Use quando a pessoa perguntar sobre um assunto específico dos links compartilhados. Só enxerga o servidor desta conversa.',
    inputSchema: {
      type: 'object',
      properties: {
        topic: { type: 'string', minLength: 1, maxLength: TOPIC_MAX, description: 'Termo ou tema do link procurado.' },
      },
      required: ['topic'],
      additionalProperties: false,
    },
  },
];

const dayFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' });
const timeFormat = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

function sentAtOf(createdAt) {
  const date = createdAt instanceof Date ? createdAt : new Date(createdAt);
  if (Number.isNaN(date.getTime())) return null;
  return `${dayFormat.format(date)} ${timeFormat.format(date)}`;
}

const absent = (value) => value === undefined || value === null;

function invalid(message) {
  return new Error(`Argumento inválido: ${message}`);
}

function parseArgs(args, allowed) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) throw invalid('envie os argumentos como objeto.');
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) throw invalid(`campo desconhecido "${key}".`);
  }
  return args;
}

function optionalText(input, key, max) {
  if (absent(input[key])) return undefined;
  const value = input[key];
  if (typeof value !== 'string') throw invalid(`${key} deve ser texto.`);
  const text = value.trim();
  if (!text) throw invalid(`${key} não pode ficar vazio.`);
  if (text.length > max) throw invalid(`${key} deve ter no máximo ${max} caracteres.`);
  return text;
}

function requiredText(input, key, max) {
  const value = optionalText(input, key, max);
  if (value === undefined) throw invalid(`${key} é obrigatório.`);
  return value;
}

function optionalInteger(input, key, min, max) {
  if (absent(input[key])) return undefined;
  const value = input[key];
  if (!Number.isInteger(value) || value < min || value > max) throw invalid(`${key} deve ser um inteiro entre ${min} e ${max}.`);
  return value;
}

export function createMemoryScope({ store, guildId, requesterId, isAdmin = false }) {
  if (!store) throw new Error('createMemoryScope: store é obrigatório.');
  if (!guildId) throw new Error('createMemoryScope: guildId é obrigatório.');

  function linksList(args) {
    const input = parseArgs(args, ['query', 'limit']);
    const query = optionalText(input, 'query', QUERY_MAX);
    const limit = optionalInteger(input, 'limit', 1, MAX_LIMIT) ?? DEFAULT_LIMIT;
    const links = store.listLinks(String(guildId), { query, limit })
      .map((link) => ({
        topic: link.topic ?? null,
        summary: link.summary ?? null,
        url: link.url,
        sentAt: sentAtOf(link.createdAt),
        channelId: link.channelId ?? null,
      }));
    return { links };
  }

  function linksRead(args) {
    const input = parseArgs(args, ['topic']);
    const topic = requiredText(input, 'topic', TOPIC_MAX);
    const entries = store.linksByTopic(String(guildId), topic, { limit: MAX_LIMIT })
      .map((link) => ({
        topic: link.topic ?? null,
        summary: link.summary ?? null,
        url: link.url,
        sentAt: sentAtOf(link.createdAt),
        channelId: link.channelId ?? null,
      }));
    const text = entries
      .map((link) => `- ${link.sentAt ?? ''} | ${link.topic ?? '(sem tema)'} | ${link.summary ?? ''} | ${link.url} | canal ${link.channelId ?? ''}`.trim())
      .join('\n');
    return {
      topic,
      count: entries.length,
      text: text.length > READ_MAX_CHARS ? text.slice(0, READ_MAX_CHARS) : text,
      textTruncated: text.length > READ_MAX_CHARS,
      links: entries,
    };
  }

  const handlers = {
    memory_links_list: linksList,
    memory_links_read: linksRead,
  };

  return {
    tools: MEMORY_TOOLS,
    async call(name, args) {
      if (!Object.hasOwn(handlers, name)) throw new Error(`Ferramenta desconhecida: ${name}.`);
      return JSON.stringify(await handlers[name](args ?? {}));
    },
  };
}
