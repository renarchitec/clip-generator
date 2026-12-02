import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAgent, GUARDED_TOOLS, runAgentTool, toOpenAiTools } from './agent.ts';
import type { Config } from './config.ts';
import type { Mcp } from './mcp.ts';

test('toOpenAiTools converts MCP JSON Schema tools to OpenAI function tools', () => {
  const tools = toOpenAiTools([
    { name: 'list_jobs', description: 'List jobs', inputSchema: { type: 'object' } },
    {
      name: 'get_job',
      description: 'Get job',
      inputSchema: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'] },
    },
  ]);
  assert.deepEqual(tools, [
    { type: 'function', function: { name: 'list_jobs', description: 'List jobs', parameters: { type: 'object', properties: {} } } },
    {
      type: 'function',
      function: {
        name: 'get_job',
        description: 'Get job',
        parameters: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'] },
      },
    },
  ]);
});

test('runAgentTool intercepts every guarded tool and passes others through', async () => {
  const ran: string[] = [];
  const proposed: string[] = [];
  const run = async (name: string) => { ran.push(name); return { ok: true }; };
  const propose = async (name: string) => { proposed.push(name); return { status: 'awaiting_confirmation' }; };
  for (const name of GUARDED_TOOLS) {
    assert.deepEqual(await runAgentTool(name, {}, run, propose), { status: 'awaiting_confirmation' });
  }
  assert.deepEqual(await runAgentTool('list_jobs', {}, run, propose), { ok: true });
  assert.deepEqual(proposed, [...GUARDED_TOOLS]);
  assert.deepEqual(ran, ['list_jobs']);
  for (const name of ['publish_clip', 'schedule_job_publish', 'cancel_job', 'cancel_publication']) {
    assert.ok((GUARDED_TOOLS as readonly string[]).includes(name), `${name} must be guarded`);
  }
});

const config = {
  LLM_BASE_URL: 'http://llm.test/v1', LLM_API_KEY: 'k', LLM_MODEL: 'm', BOT_LANGUAGE: 'id',
} as Config;

function fakeLlm(responses: unknown[]) {
  const bodies: { messages: { role: string; content: unknown }[]; tools: unknown[] }[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify(responses.shift()), { status: 200 });
  }) as typeof fetch;
  return { bodies, restore: () => { globalThis.fetch = original; } };
}

const call = (id: string, name: string, args: unknown) => ({
  choices: [{ message: { content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }],
});
const say = (content: string) => ({ choices: [{ message: { content } }] });

test('agent loop: guarded publish is proposed, never executed; create_job is followed', async () => {
  const mcpCalls: string[] = [];
  const mcp = {
    listTools: async () => [
      { name: 'create_job', inputSchema: { type: 'object' as const } },
      { name: 'publish_clip', inputSchema: { type: 'object' as const } },
    ],
    call: async (name: string) => { mcpCalls.push(name); return { id: 'job1', status: 'queued' }; },
  } as unknown as Mcp;
  const llm = fakeLlm([
    call('1', 'create_job', { url: 'https://youtu.be/x' }),
    call('2', 'publish_clip', { clipId: 'c', targets: [] }),
    say('Siap.'),
  ]);
  const proposals: string[] = [];
  const followed: string[] = [];
  try {
    const agent = createAgent(config, mcp, new AbortController().signal);
    const reply = await agent(
      'u1',
      'buat klip lalu publish',
      async (name) => { proposals.push(name); return { status: 'awaiting_confirmation' }; },
      (jobId) => followed.push(jobId),
    );
    assert.equal(reply, 'Siap.');
  } finally {
    llm.restore();
  }
  assert.deepEqual(mcpCalls, ['create_job']);
  assert.deepEqual(proposals, ['publish_clip']);
  assert.deepEqual(followed, ['job1']);
  assert.match(String(llm.bodies[0].messages[0].content), /templateId/);
  assert.match(String(llm.bodies[0].messages[0].content), /template default/);
  const lastMessages = llm.bodies[2].messages;
  assert.equal(lastMessages.at(-1)?.content, JSON.stringify({ status: 'awaiting_confirmation' }));
});

test('agent loop: unknown tool is refused and loop stops after 8 iterations', async () => {
  const mcp = { listTools: async () => [], call: async () => assert.fail('must not call MCP') } as unknown as Mcp;
  const llm = fakeLlm(Array.from({ length: 8 }, (_, i) => call(String(i), 'drop_database', {})));
  try {
    const agent = createAgent(config, mcp, new AbortController().signal);
    const reply = await agent('u2', 'hai', async () => ({ status: 'x' }), () => undefined);
    assert.match(reply, /batas langkah/);
    assert.equal(llm.bodies.length, 8);
  } finally {
    llm.restore();
  }
});

test('agent keeps at most 20 history messages per chat', async () => {
  const mcp = { listTools: async () => [], call: async () => ({}) } as unknown as Mcp;
  const llm = fakeLlm(Array.from({ length: 15 }, () => say('ok')));
  try {
    const agent = createAgent(config, mcp, new AbortController().signal);
    for (let i = 0; i < 15; i++) await agent('u3', `pesan ${i}`, async () => ({ status: 'x' }), () => undefined);
    const nonSystem = llm.bodies[14].messages.filter((m) => m.role !== 'system');
    assert.equal(nonSystem.length, 20);
    assert.equal(nonSystem.at(-1)?.content, 'pesan 14');
  } finally {
    llm.restore();
  }
});
