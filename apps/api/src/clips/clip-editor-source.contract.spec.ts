import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { NotFoundException } from '@nestjs/common';
import { loadSource } from '../testing/load-source.ts';

const resolve = createRequire(import.meta.url).resolve;
const { ClipEditorSourceService } = loadSource<typeof import('./clip-editor-source.service')>(
  resolve('./clip-editor-source.service.ts'),
);

test('fingerprint cache reuses prepared section without re-queueing', async (t) => {
  const clipsDir = await mkdtemp(join(tmpdir(), 'editor-source-'));
  t.after(async () => {
    const { rm } = await import('node:fs/promises');
    await rm(clipsDir, { recursive: true, force: true });
  });
  const fingerprint = 'abc123';
  const outPath = `.editor-source/${fingerprint}/source.mp4`;
  await mkdir(join(clipsDir, '.editor-source', fingerprint), { recursive: true });
  await writeFile(join(clipsDir, '.editor-source', fingerprint, 'source.mp4'), 'mp4-bytes');

  const calls: string[] = [];
  const service = new ClipEditorSourceService(...[
    { clipsDir },
    {
      add: async (name: string) => {
        calls.push(name);
        throw new Error('should not queue');
      },
    },
    { close: async () => undefined },
  ] as unknown as ConstructorParameters<typeof ClipEditorSourceService>);

  const orig = (service as unknown as { readCachedFingerprint: (url: string, s: number, e: number) => Promise<string | null> })
    .readCachedFingerprint.bind(service);
  (service as unknown as { readCachedFingerprint: () => Promise<string> }).readCachedFingerprint = async () => outPath;

  const ready = await service.resolveForGet('clip-1', 'owner', 'https://youtube.test/v', 1, 9);
  assert.equal(ready.sourceUrl, '/clips/clip-1/editor/source');
  assert.equal(ready.sourceTimelineOffset, 1);
  assert.equal(ready.sourcePrep?.status, 'ready');
  assert.equal(calls.length, 0);
  void orig;
});

test('stream requires owner-scoped ready preparation', async (t) => {
  const clipsDir = await mkdtemp(join(tmpdir(), 'editor-source-'));
  t.after(async () => {
    const { rm } = await import('node:fs/promises');
    await rm(clipsDir, { recursive: true, force: true });
  });
  const service = new ClipEditorSourceService(...[
    { clipsDir },
    { add: async () => ({ waitUntilFinished: async () => ({}) }) },
    { close: async () => undefined },
  ] as unknown as ConstructorParameters<typeof ClipEditorSourceService>);

  const states = (service as unknown as { states: Map<string, unknown> }).states;
  states.set('clip-1', {
    clipId: 'clip-1',
    userId: 'owner',
    rangeKey: '1:9',
    status: 'ready',
    filePath: 'missing/source.mp4',
    updatedAt: Date.now(),
  });

  const res = {
    setHeader: () => undefined,
    status: () => res,
    end: () => undefined,
    pipe: () => undefined,
  };
  await assert.rejects(
    service.stream('clip-1', 'other', undefined, res as never),
    (error) => error instanceof NotFoundException,
  );
});