import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

// Servidor MCP em loopback que expõe ferramentas de um escopo (ex.: leitura de
// mensagens antigas do Discord) à CLI do modo web. Um único servidor vive com o
// bot; cada execução registra um escopo sob um token aleatório na URL, e o
// token é descartado ao liberar o registro. Sem token válido, responde 404.

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_TOOL_TEXT = 30_000;

export async function startMcpServer({ name = 'discord', onError } = {}) {
  const scopes = new Map(); // token -> escopo (createHistoryScope)
  const transports = new Set();

  const http = createServer((request, response) => {
    void handleRequest(request, response);
  });

  async function handleRequest(request, response) {
    const match = /^\/mcp\/([^/?]+)$/.exec(request.url ?? '');
    const scope = match ? scopes.get(match[1]) : undefined;
    if (!scope) {
      response.writeHead(404).end();
      return;
    }
    const server = new Server({ name, version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: scope.tools }));
    server.setRequestHandler(CallToolRequestSchema, async (call) => callTool(scope, call.params.name, call.params.arguments ?? {}));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    transports.add(transport);
    response.on('close', () => {
      transports.delete(transport);
      void transport.close().catch(() => undefined);
      void server.close().catch(() => undefined);
    });
    try {
      const body = await readJsonBody(request);
      await server.connect(transport);
      await transport.handleRequest(request, response, body);
    } catch (err) {
      onError?.(`falha atendendo o servidor MCP ${name}: ${err.message}`);
      if (!response.headersSent) response.writeHead(err.code === 'BODY_TOO_LARGE' ? 413 : 400).end();
    }
  }

  await new Promise((resolve, reject) => {
    http.once('error', reject);
    http.listen(0, '127.0.0.1', () => {
      http.off('error', reject);
      resolve();
    });
  });
  // Não mantém o processo vivo sozinho: o cliente do Discord é quem mantém.
  http.unref();
  const { port } = http.address();

  const url = (token) => `http://127.0.0.1:${port}/mcp/${token}`;

  return {
    url,
    register(scope) {
      const token = randomUUID();
      scopes.set(token, scope);
      return {
        url: url(token),
        release: () => {
          scopes.delete(token);
        },
      };
    },
    async close() {
      scopes.clear();
      await Promise.allSettled([...transports].map((transport) => transport.close()));
      transports.clear();
      await new Promise((resolve) => {
        http.close(() => resolve());
        http.closeAllConnections();
      });
    },
  };
}

// Erro lançado pela ferramenta vira resultado com isError, para a CLI ver a
// mensagem e seguir; o texto é limitado para não lotar o contexto do modelo.
async function callTool(scope, toolName, args) {
  try {
    const text = String(await scope.call(toolName, args));
    return { content: [{ type: 'text', text: truncate(text) }] };
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: err.message }] };
  }
}

function truncate(text) {
  if (text.length <= MAX_TOOL_TEXT) return text;
  return `${text.slice(0, MAX_TOOL_TEXT)}\n[resultado truncado em ${MAX_TOOL_TEXT} caracteres]`;
}

async function readJsonBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      const err = new Error('corpo MCP excede o limite');
      err.code = 'BODY_TOO_LARGE';
      throw err;
    }
    chunks.push(chunk);
  }
  if (chunks.length === 0) return undefined;
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
