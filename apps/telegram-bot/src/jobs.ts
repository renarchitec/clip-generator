import { setTimeout as delay } from 'node:timers/promises';
import { type Api, InlineKeyboard, InputFile } from 'grammy';
import type { Config } from './config.ts';
import type { ClipSummary, Job, JobSummary, Mcp } from './mcp.ts';

const MAX_VIDEO_BYTES = 50_000_000;
const POLL_INTERVAL_MS = 15_000;
const JOB_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const statusLabel = {
  queued: 'Dalam antrean',
  running: 'Sedang diproses',
  done: 'Selesai',
  failed: 'Gagal',
  cancelled: 'Dibatalkan',
};
const stageLabel: Record<string, string> = {
  download: 'Mengambil video',
  transcribe: 'Membuat transkrip',
  select: 'Memilih momen',
  render: 'Membuat klip',
  save: 'Menyimpan klip',
};

export function formatJob(job: Pick<JobSummary, 'id' | 'status' | 'progress' | 'stage'>) {
  const status = job.status === 'running'
    ? `${stageLabel[job.stage ?? ''] ?? statusLabel.running} (${Math.round(job.progress ?? 0)}%)`
    : statusLabel[job.status];
  return `${status} · ${job.id}`;
}

function clipUrl(mcpUrl: string, clipId: string) {
  return new URL(`/api/clips/${encodeURIComponent(clipId)}/download`, mcpUrl);
}

async function downloadVideo(url: URL, token: string, signal: AbortSignal) {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('Unduhan klip gagal.');
  }
  if (Number(response.headers.get('content-length')) > MAX_VIDEO_BYTES) {
    await response.body.cancel();
    return null;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_VIDEO_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

export function createJobTracker(
  api: Api,
  mcp: Mcp,
  config: Config,
  signal: AbortSignal,
  clipKeyboard: (owner: string, clipId: string) => InlineKeyboard,
) {
  // grammY tipe-kan AbortSignal dari polyfill abort-controller; runtime-nya AbortSignal Node biasa.
  const tgSignal = signal as unknown as Parameters<Api['sendMessage']>[3];
  const trackers = new Map<string, Promise<void>>();
  let delivery = Promise.resolve();

  async function sendClip(chatId: number, owner: string, clip: ClipSummary) {
    signal.throwIfAborted();
    const url = clipUrl(config.DARTCLIP_MCP_URL, clip.id);
    const title = clip.title || 'Klip';
    try {
      const video = await downloadVideo(url, config.DARTCLIP_API_TOKEN, signal);
      if (video) {
        await api.sendVideo(chatId, new InputFile(video, 'clip.mp4'), {
          caption: title.slice(0, 1000),
          reply_markup: clipKeyboard(owner, clip.id),
          supports_streaming: true,
        }, tgSignal);
        return;
      }
    } catch {
      if (signal.aborted) return;
      console.warn('Klip tidak bisa dikirim sebagai video.');
    }
    await api.sendMessage(chatId, `${title.slice(0, 1000)}\n\nUnduh dengan sesi DartClip atau token API.\n${url.href}`, {
      reply_markup: clipKeyboard(owner, clip.id),
      link_preview_options: { is_disabled: true },
    }, tgSignal);
  }

  async function follow(chatId: number, owner: string, jobId: string, templateName?: string | null) {
    const expiry = AbortSignal.timeout(JOB_TIMEOUT_MS);
    const pollSignal = AbortSignal.any([signal, expiry]);
    let messageId: number | undefined;
    let lastText = '';
    let lastEdit = 0;

    const withTemplate = (text: string) => (templateName ? `${text}\nTemplate: ${templateName}` : text);

    async function update(text: string) {
      const full = withTemplate(text);
      if (lastText === full) return;
      try {
        if (messageId === undefined) {
          messageId = (await api.sendMessage(chatId, full, {}, tgSignal)).message_id;
        } else {
          await api.editMessageText(chatId, messageId, full, {}, tgSignal);
        }
        lastText = full;
        lastEdit = Date.now();
      } catch {
        if (!signal.aborted) console.warn('Status job tidak bisa dikirim ke Telegram.');
      }
    }

    await update(`Job dibuat · ${jobId}`);
    try {
      while (!pollSignal.aborted) {
        let job: Job | undefined;
        try {
          job = await mcp.call<Job>('get_job', { jobId }, pollSignal);
        } catch {
          if (!pollSignal.aborted) console.warn('DartClip tidak bisa mengambil status job.');
        }
        if (job && !pollSignal.aborted) {
          const terminal = !['queued', 'running'].includes(job.status);
          if (terminal || Date.now() - lastEdit >= 45_000) {
            await update(job.status === 'done' ? `${formatJob(job)}\n${job.clips.length} klip siap.` : formatJob(job));
          }
          if (job.status === 'done') {
            delivery = delivery.then(async () => {
              for (const clip of job.clips) {
                if (signal.aborted) break;
                try {
                  await sendClip(chatId, owner, clip);
                } catch {
                  if (!signal.aborted) console.warn('Klip tidak bisa dikirim ke Telegram.');
                }
              }
            });
            await delivery;
          }
          if (terminal) return;
        }
        await delay(POLL_INTERVAL_MS, undefined, { signal: pollSignal });
      }
    } catch (error) {
      if (!pollSignal.aborted) throw error;
    }
    if (expiry.aborted && !signal.aborted) {
      await update(`Pemantauan berhenti setelah 2 jam · ${jobId}\nCek /jobs untuk status terbaru.`);
    }
  }

  return {
    start(chatId: number, owner: string, jobId: string, templateName?: string | null) {
      const key = `${owner}:${jobId}`;
      if (signal.aborted || trackers.has(key)) return;
      trackers.set(key, follow(chatId, owner, jobId, templateName)
        .catch(() => { if (!signal.aborted) console.warn('Pemantauan job berhenti.'); })
        .finally(() => { trackers.delete(key); }));
    },
    sendClip: (chatId: number, owner: string, clip: ClipSummary) => sendClip(chatId, owner, clip),
    wait: () => Promise.allSettled(trackers.values()),
  };
}
