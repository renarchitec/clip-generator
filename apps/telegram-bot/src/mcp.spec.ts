import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { toOpenAiTools } from './agent.ts';
import { createMcp, McpToolError } from './mcp.ts';

const TOKEN = 'dc_test_token_for_in_process_smoke_test_000';

type LooseRegister = (name: string, config: Record<string, unknown>, cb: (args: never) => unknown) => unknown;

function buildServer() {
  const server = new McpServer({ name: 'fake-dartclip', version: '1.0.0' });
  const register = server.registerTool.bind(server) as unknown as LooseRegister;
  register('get_job', { description: 'Get job', inputSchema: { jobId: z.string().min(1) } },
    (({ jobId }: { jobId: string }) => {
      const data = { id: jobId, status: 'done', clips: [] };
      return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
    }) as (args: never) => unknown);
  register('cancel_job', { description: 'Cancel job', inputSchema: { jobId: z.string() } },
    (() => ({ isError: true, content: [{ type: 'text', text: 'Job tidak ditemukan.' }] })) as (args: never) => unknown);
  return server;
}

async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
}

test('MCP client talks Streamable HTTP with Bearer auth, a fresh session per call', async (t) => {
  const seenAuth: (string | undefined)[] = [];
  const http = createServer(async (req, res) => {
    seenAuth.push(req.headers.authorization);
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      res.writeHead(401).end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    const server = buildServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, await readBody(req));
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => http.close(() => resolve())));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/api/mcp`;
  const signal = new AbortController().signal;

  const mcp = createMcp(url, TOKEN, signal);
  const tools = await mcp.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), ['cancel_job', 'get_job']);
  const openAi = toOpenAiTools(tools).find((tool) => tool.function.name === 'get_job');
  assert.deepEqual((openAi?.function.parameters as { required?: string[] }).required, ['jobId']);

  assert.deepEqual(await mcp.call('get_job', { jobId: 'j1' }), { id: 'j1', status: 'done', clips: [] });
  await assert.rejects(mcp.call('cancel_job', { jobId: 'nope' }), (error: unknown) =>
    error instanceof McpToolError && error.message === 'Job tidak ditemukan.');

  assert.ok(seenAuth.length > 0 && seenAuth.every((value) => value === `Bearer ${TOKEN}`));

  const wrong = createMcp(url, 'dc_wrong', signal);
  await assert.rejects(wrong.listTools());
});
