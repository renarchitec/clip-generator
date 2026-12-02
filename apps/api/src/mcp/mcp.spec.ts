/**
 * Server MCP: daftar tool, validasi input, guard demo, dan transport Streamable HTTP stateless
 * diuji end-to-end dengan Client SDK (in-memory + HTTP lokal) dan service palsu.
 * Jalankan dari apps/api: node --experimental-strip-types src/mcp/mcp.spec.ts
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import test from 'node:test';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { loadSource } from '../testing/load-source.ts';

const require = createRequire(import.meta.url);
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { buildMcpServer, MCP_TOOL_NAMES } = loadSource<typeof import('./mcp-tools')>(
  require.resolve('./mcp-tools.ts'),
);

const { sanitizeTemplateSettings } = loadSource<typeof import('../templates/template-helpers')>(
  require.resolve('../templates/template-helpers.ts'),
);

type FakeTemplate = { id: string; name: string; isDefault: boolean; settings: ReturnType<typeof sanitizeTemplateSettings> };
const defaultTemplates: FakeTemplate[] = [
  {
    id: 't-default',
    name: 'Podcast',
    isDefault: true,
    settings: sanitizeTemplateSettings({
      reviewFirst: false, clipCount: 5, targetDurationSec: 60, aspectRatio: '9:16', twoSpeakers: true,
      captionLanguage: 'id', hookTemplate: 'breaking', description: 'momen debat',
      watermarks: [{ watermarkId: 'wm-1', x: 0.5, y: 0.1, scale: 0.2, opacity: 0.8 }, { watermarkId: 'wm-gone', x: 0.5, y: 0.5, scale: 0.2, opacity: 0.8 }],
      outroId: 'outro-gone',
    }),
  },
  {
    id: 't-gaming',
    name: 'Gaming Facecam',
    isDefault: false,
    settings: sanitizeTemplateSettings({ reviewFirst: false, clipCount: 4, aspectRatio: '9:16', facecam: true, captions: false }),
  },
];

const member = { id: 'u1', email: 'a@b.c', name: 'A', role: 'member', authProvider: 'password', avatarUrl: null };

function fakeDeps(templates: FakeTemplate[] = []) {
  const calls: { name: string; args: unknown[] }[] = [];
  const rec = (name: string, result: unknown) => async (...args: unknown[]) => {
    calls.push({ name, args });
    return result;
  };
  const clip = {
    id: 'c1', title: 'Hook', startSec: 10, endSec: 40.04, caption: 'cap', hashtags: ['#a'],
    platformCaptions: null, viralScore: 88, hookText: 'hey', createdAt: new Date('2026-01-01'),
    job: { id: 'j1', url: 'https://youtu.be/x', aspectRatio: '9:16' }, publications: [],
  };
  const deps = {
    jobs: {
      create: rec('jobs.create', { id: 'j1', status: 'queued', mode: 'auto', url: 'https://youtu.be/x', createdAt: new Date() }),
      findAll: rec('jobs.findAll', []),
      findOne: rec('jobs.findOne', { id: 'j1', url: 'u', status: 'done', stage: null, progress: 100, message: null, error: null, createdAt: new Date(), finishedAt: null, clips: [clip] }),
      cancel: rec('jobs.cancel', { id: 'j1', status: 'cancelled' }),
      retry: rec('jobs.retry', { id: 'j2', status: 'queued' }),
    },
    clips: { list: rec('clips.list', { items: [clip], total: 1, page: 1, limit: 24, totalPages: 1 }), get: rec('clips.get', clip) },
    captions: { regenerate: rec('captions.regenerate', { caption: 'x', hashtags: [], platformCaptions: null }) },
    publish: {
      publish: rec('publish.publish', []),
      batchSchedule: rec('publish.batchSchedule', { scheduled: [], skipped: [] }),
      listForClip: rec('publish.listForClip', []),
      cancel: rec('publish.cancel', {}),
      retry: rec('publish.retry', {}),
    },
    metrics: { refreshClipMetrics: rec('metrics.clip', {}), refreshUserMetrics: rec('metrics.user', {}) },
    social: { listAccounts: rec('social.listAccounts', [{ id: 'acc1', platform: 'youtube' }]) },
    demo: {
      assertPublishOrSocialAllowed: (role: string) => {
        if (role === 'demo') throw new ForbiddenException('Koneksi akun sosial dan publikasi tidak tersedia di mode demo.');
      },
    },
    templates: {
      list: rec('templates.list', templates.map(({ id, name, isDefault, settings }) => ({ id, name, isDefault, settings }))),
      resolveForJob: async (userId: string, opts: { templateId?: string; useDefault: boolean }) => {
        calls.push({ name: 'templates.resolveForJob', args: [userId, opts] });
        const row = opts.templateId
          ? templates.find((t) => t.id === opts.templateId)
          : opts.useDefault ? templates.find((t) => t.isDefault) : undefined;
        if (!row) {
          if (opts.templateId) throw new NotFoundException(`Template ${opts.templateId} tidak ditemukan.`);
          return null;
        }
        return {
          template: { id: row.id, name: row.name, settings: row.settings },
          watermarkKinds: new Map([['wm-1', 'image']]),
          outroIds: new Set<string>(),
        };
      },
    },
    publicWebUrl: 'https://clipper.example.com/',
  };
  return { deps, calls };
}

async function connect(user = member, templates = defaultTemplates) {
  const { deps, calls } = fakeDeps(templates);
  const server = buildMcpServer(deps as never, user as never);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'spec', version: '1' });
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  return { client, calls };
}

test('semua tool terdaftar dengan deskripsi dan input schema', async () => {
  const { client } = await connect();
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t: { name: string }) => t.name).sort(), [...MCP_TOOL_NAMES].sort());
  for (const tool of tools) {
    assert.ok(tool.description && tool.description.length > 20, `${tool.name} butuh deskripsi`);
    assert.equal(tool.inputSchema.type, 'object');
  }
  const createJob = tools.find((t: { name: string }) => t.name === 'create_job');
  assert.deepEqual(createJob.inputSchema.required, ['url']);
});

test('create_job: input valid diteruskan sebagai CreateJobDto dengan default DTO', async () => {
  const { client, calls } = await connect(member, []);
  const result = await client.callTool({ name: 'create_job', arguments: { url: 'https://youtu.be/abc', clipCount: 2 } });
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.id, 'j1');
  assert.equal(result.structuredContent.templateId, null);
  assert.equal(result.structuredContent.templateName, null);
  const [dto, userId, role] = calls.find((c) => c.name === 'jobs.create')!.args as [Record<string, unknown>, string, string];
  assert.equal(dto.constructor.name, 'CreateJobDto');
  assert.equal(dto.mode, 'auto');
  assert.equal(dto.clipCount, 2);
  assert.equal(dto.targetDurationSec, 45);
  assert.equal(dto.aspectRatio, '9:16');
  assert.equal(userId, 'u1');
  assert.equal(role, 'member');
});

test('list_templates: id, nama, default, dan ringkasan', async () => {
  const { client } = await connect();
  const result = await client.callTool({ name: 'list_templates', arguments: {} });
  const [first, second] = result.structuredContent.templates;
  assert.deepEqual(Object.keys(first).sort(), ['id', 'isDefault', 'name', 'summary']);
  assert.equal(first.isDefault, true);
  assert.match(first.summary, /two speakers · 5 clips × 60s · captions on \(hook\) · hook breaking · 2 watermarks · outro · language id/);
  assert.match(second.summary, /facecam .* captions off/);
});

function createdDto(calls: { name: string; args: unknown[] }[]) {
  return calls.find((c) => c.name === 'jobs.create')!.args[0] as Record<string, any>;
}

test('create_job: template default dipakai otomatis; referensi terhapus dilewati', async () => {
  const { client, calls } = await connect();
  const result = await client.callTool({ name: 'create_job', arguments: { url: 'https://youtu.be/abc' } });
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.templateId, 't-default');
  assert.equal(result.structuredContent.templateName, 'Podcast');
  assert.deepEqual(result.structuredContent.templateSkipped, [
    'watermark wm-gone: deleted from the library',
    'outro outro-gone: deleted from the library',
  ]);
  const dto = createdDto(calls);
  assert.equal(dto.constructor.name, 'CreateJobDto');
  assert.equal(dto.clipCount, 5);
  assert.equal(dto.targetDurationSec, 60);
  assert.equal(dto.twoSpeakers, true);
  assert.equal(dto.hookTemplate, 'breaking');
  assert.equal(dto.captionLanguage, 'id');
  assert.equal(dto.description, 'momen debat');
  assert.equal(dto.watermark.watermarkId, 'wm-1');
  assert.equal(dto.outro, null);
});

test('create_job: argumen eksplisit menimpa template', async () => {
  const { client, calls } = await connect();
  await client.callTool({
    name: 'create_job',
    arguments: { url: 'https://youtu.be/abc', clipCount: 2, targetDurationSec: 30, description: 'lucu', captionLanguage: 'en', aspectRatio: '1:1' },
  });
  const dto = createdDto(calls);
  assert.equal(dto.clipCount, 2);
  assert.equal(dto.targetDurationSec, 30);
  assert.equal(dto.description, 'lucu');
  assert.equal(dto.captionLanguage, 'en');
  assert.equal(dto.aspectRatio, '1:1');
  assert.equal(dto.twoSpeakers, false);
  assert.equal(dto.hookTemplate, 'breaking');
});

test('create_job: templateId memilih template tertentu', async () => {
  const { client, calls } = await connect();
  const result = await client.callTool({ name: 'create_job', arguments: { url: 'https://youtu.be/abc', templateId: 't-gaming' } });
  assert.equal(result.structuredContent.templateName, 'Gaming Facecam');
  const dto = createdDto(calls);
  assert.equal(dto.facecam, true);
  assert.equal(dto.captions, false);
  assert.equal(dto.captionStyle, null);
  assert.equal(dto.clipCount, 4);
});

test('create_job: useDefaultTemplate false memakai default DTO polos', async () => {
  const { client, calls } = await connect();
  const result = await client.callTool({ name: 'create_job', arguments: { url: 'https://youtu.be/abc', useDefaultTemplate: false } });
  assert.equal(result.structuredContent.templateId, null);
  const dto = createdDto(calls);
  assert.equal(dto.clipCount, 3);
  assert.equal(dto.twoSpeakers, false);
  assert.equal(dto.hookTemplate, undefined);
});

test('create_job: templateId tidak dikenal → galat tool tanpa membuat job', async () => {
  const { client, calls } = await connect();
  const result = await client.callTool({ name: 'create_job', arguments: { url: 'https://youtu.be/abc', templateId: 'nope' } });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Template nope tidak ditemukan/);
  assert.equal(calls.some((c) => c.name === 'jobs.create'), false);
});

test('tool menolak input tidak valid tanpa memanggil service', async () => {
  const { client, calls } = await connect();
  for (const [name, args] of [
    ['create_job', { url: 'bukan-url' }],
    ['create_job', { url: 'https://youtu.be/a', clipCount: 99 }],
    ['create_job', { url: 'https://youtu.be/a', mode: 'magic' }],
    ['get_job', {}],
    ['regenerate_caption', { clipId: 'c1', language: 'fr' }],
    ['publish_clip', { clipId: 'c1', targets: [] }],
    ['schedule_job_publish', { jobId: 'j1', accountIds: ['a'], intervalHours: 0.1 }],
  ] as const) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, true, `${name} ${JSON.stringify(args)} harus ditolak`);
  }
  // Validasi DTO class-validator tetap berlaku untuk aturan yang tidak ada di zod (ISO 8601).
  const bad = await client.callTool({
    name: 'publish_clip',
    arguments: { clipId: 'c1', scheduledAt: 'besok', targets: [{ accountId: 'a', caption: 'x' }] },
  });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /scheduledAt/);
  assert.deepEqual(calls, []);
});

test('get_clip menyertakan downloadUrl absolut dan durasi', async () => {
  const { client } = await connect();
  const result = await client.callTool({ name: 'get_clip', arguments: { clipId: 'c1' } });
  assert.equal(result.structuredContent.downloadUrl, 'https://clipper.example.com/api/clips/c1/download');
  assert.equal(result.structuredContent.durationSec, 30);
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
});

test('role demo ditolak untuk tool publikasi dan melihat daftar akun kosong', async () => {
  const { client, calls } = await connect({ ...member, role: 'demo' });
  const publish = await client.callTool({
    name: 'publish_clip',
    arguments: { clipId: 'c1', targets: [{ accountId: 'a', caption: 'x' }] },
  });
  assert.equal(publish.isError, true);
  assert.match(publish.content[0].text, /mode demo/);
  const accounts = await client.callTool({ name: 'list_social_accounts', arguments: {} });
  assert.deepEqual(accounts.structuredContent, { accounts: [] });
  assert.deepEqual(calls, []);
});

test('Streamable HTTP stateless: initialize + tools/call lewat HTTP nyata', async () => {
  const { deps } = fakeDeps();
  const http = createServer(async (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    const server = buildMcpServer(deps as never, member as never);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  });
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  const { port } = http.address() as AddressInfo;
  try {
    const client = new Client({ name: 'spec-http', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/api/mcp`)));
    const { tools } = await client.listTools();
    assert.equal(tools.length, MCP_TOOL_NAMES.length);
    const result = await client.callTool({ name: 'retry_job', arguments: { jobId: 'j1' } });
    assert.deepEqual(result.structuredContent, { id: 'j2', status: 'queued' });
    await client.close();
  } finally {
    http.close();
  }
});
