import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startMcpServer } from '../src/mcp-server.js';

function fakeScope() {
  const calls = [];
  return {
    calls,
    tools: [{
      name: 'eco',
      description: 'devolve o texto recebido',
      inputSchema: { type: 'object', properties: { texto: { type: 'string' } }, required: ['texto'] },
    }],
    call: async (name, args) => {
      calls.push({ name, args });
      if (args.texto === 'falha') throw new Error('canal não encontrado');
      return JSON.stringify({ eco: args.texto });
    },
  };
}

test('startMcpServer: lista e chama ferramentas do escopo pelo cliente MCP; erro vira isError; 404 após liberar', async () => {
  const errors = [];
  const server = await startMcpServer({ onError: (m) => errors.push(m) });
  const scope = fakeScope();
  const registration = server.register(scope);
  assert.match(registration.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp\/[0-9a-f-]{36}$/);

  const client = new Client({ name: 'teste', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(registration.url)));
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name), ['eco']);
    assert.equal(tools[0].description, 'devolve o texto recebido');
    assert.deepEqual(tools[0].inputSchema.required, ['texto']);

    const ok = await client.callTool({ name: 'eco', arguments: { texto: 'oi' } });
    assert.notEqual(ok.isError, true);
    assert.equal(ok.content[0].type, 'text');
    assert.equal(ok.content[0].text, '{"eco":"oi"}');
    assert.deepEqual(scope.calls[0], { name: 'eco', args: { texto: 'oi' } });

    const failed = await client.callTool({ name: 'eco', arguments: { texto: 'falha' } });
    assert.equal(failed.isError, true);
    assert.deepEqual(failed.content, [{ type: 'text', text: 'canal não encontrado' }]);
  } finally {
    await client.close();
  }

  registration.release();
  const after = await fetch(registration.url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{}' });
  assert.equal(after.status, 404);
  const unknown = await fetch(server.url('token-inexistente'));
  assert.equal(unknown.status, 404);
  assert.deepEqual(errors, []);

  await server.close();
});

test('startMcpServer: texto da ferramenta é limitado a 30000 caracteres', async () => {
  const server = await startMcpServer();
  const big = { tools: [], call: async () => 'x'.repeat(40_000) };
  const a = server.register(big);
  const client = new Client({ name: 'teste', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(a.url)));
  try {
    const res = await client.callTool({ name: 'qualquer', arguments: {} });
    assert.ok(res.content[0].text.startsWith('x'.repeat(30_000)));
    assert.ok(res.content[0].text.length < 30_100);
    assert.match(res.content[0].text, /truncado/);
  } finally {
    await client.close();
  }
  a.release();
  await server.close();
});
