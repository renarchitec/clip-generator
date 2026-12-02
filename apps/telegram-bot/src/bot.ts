import { autoRetry } from '@grammyjs/auto-retry';
import { Bot, type Context, InlineKeyboard } from 'grammy';
import { createAgent, type GuardedTool } from './agent.ts';
import type { Config } from './config.ts';
import { buildPublishArgs, describeGuardedAction, formatCaption, formatPublishSummary, accountLabel, PRIVACY_LABEL, type Privacy, type PublishDraft } from './flows.ts';
import { createCallbackMap, formatTemplateList, jakartaTime, matchTemplate, parseClipArgs, parseJobId, parseScheduleTime, type TemplateSummary } from './interactions.ts';
import { createJobTracker, formatJob } from './jobs.ts';
import { McpToolError, type Account, type Clip, type ClipSummary, type JobSummary, type Mcp, type ToolArgs } from './mcp.ts';
import { createRedactor } from './redact.ts';

const BUTTON_TTL_MS = 24 * 60 * 60 * 1000;
const SCHEDULE_INPUT_TTL_MS = 10 * 60 * 1000;
const TELEGRAM_TEXT_MAX = 4000;

type PublishSession = PublishDraft & { clip: Clip; accounts: Account[]; done?: boolean };

type Action =
  | { kind: 'publish'; clipId: string }
  | { kind: 'schedule'; clipId: string }
  | { kind: 'caption'; clipId: string }
  | { kind: 'regen'; clipId: string; language: 'id' | 'en' }
  | { kind: 'show_clip'; clip: ClipSummary }
  | { kind: 'toggle'; session: PublishSession; accountId: string }
  | { kind: 'accounts_done'; session: PublishSession }
  | { kind: 'privacy'; session: PublishSession; privacy: Privacy }
  | { kind: 'confirm'; session: PublishSession }
  | { kind: 'abort'; session: PublishSession }
  | { kind: 'guarded'; name: GuardedTool; args: ToolArgs; state: { done?: boolean }; confirm: boolean };

const HELP = [
  'DartClip di Telegram.',
  '',
  '/clip <link> [n klip] [t:<template>] [brief] — buat klip dari link',
  'Tanpa t: template default dipakai. Nama berspasi: t:"Nama Template".',
  '/templates — daftar template (default ditandai)',
  '/jobs — job terbaru',
  '/clips — klip terbaru',
  '/accounts — akun sosial yang terhubung',
  '/cancel <jobId> — batalkan job',
  '',
  'Bisa juga tulis bebas, misalnya: "buat 3 klip dari <link> soal tips investasi".',
  'Publish dan pembatalan selalu minta konfirmasi tombol dulu.',
].join('\n');

const truncate = (text: string, max = TELEGRAM_TEXT_MAX) =>
  Array.from(text).length > max ? `${Array.from(text).slice(0, max - 1).join('')}…` : text;

export function createBot(config: Config, mcp: Mcp, signal: AbortSignal) {
  const redact = createRedactor([config.TELEGRAM_BOT_TOKEN, config.DARTCLIP_API_TOKEN, config.LLM_API_KEY]);
  const logError = (label: string, error: unknown) =>
    console.error(`${label}: ${redact(error instanceof Error ? error.message : String(error))}`);

  const bot = new Bot(config.TELEGRAM_BOT_TOKEN);
  bot.api.config.use(autoRetry({ maxRetryAttempts: 3, maxDelaySeconds: 60 }));

  const actions = createCallbackMap<Action>();
  const pendingSchedule = new Map<string, { clipId: string; expiresAt: number }>();
  const busyAgents = new Set<string>();
  const agent = createAgent(config, mcp, signal);

  const button = (owner: string, label: string, action: Action) =>
    InlineKeyboard.text(label, actions.add(owner, action, BUTTON_TTL_MS));

  const clipKeyboard = (owner: string, clipId: string) => new InlineKeyboard()
    .add(button(owner, 'Publish', { kind: 'publish', clipId }))
    .add(button(owner, 'Caption', { kind: 'caption', clipId }))
    .add(button(owner, 'Jadwalkan', { kind: 'schedule', clipId }));

  const tracker = createJobTracker(bot.api, mcp, config, signal, clipKeyboard);

  const ownerOf = (ctx: Context) => String(ctx.from?.id ?? '');
  const userMessage = (error: unknown) => error instanceof McpToolError
    ? `DartClip menolak: ${error.message}`
    : 'DartClip sedang tidak bisa dihubungi. Coba lagi sebentar lagi.';

  async function safeReply(ctx: Context, text: string, keyboard?: InlineKeyboard) {
    await ctx.reply(truncate(text), {
      reply_markup: keyboard,
      link_preview_options: { is_disabled: true },
    });
  }

  // --- Allow-list: pengguna lain hanya dapat satu kalimat penolakan. ---
  bot.use(async (ctx, next) => {
    const id = ctx.from?.id;
    if (id !== undefined && config.TELEGRAM_ALLOWED_USER_IDS.has(id)) return next();
    if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: 'Bot ini privat.' }).catch(() => undefined);
    else if (ctx.chat?.type === 'private' && ctx.message) await ctx.reply('Bot ini privat.').catch(() => undefined);
  });

  bot.command(['start', 'help'], (ctx) => safeReply(ctx, HELP));

  bot.command('clip', async (ctx) => {
    const args = parseClipArgs(ctx.match);
    if (!args) {
      await safeReply(ctx, 'Format: /clip <link> [n klip] [t:<template>] [brief]\nContoh: /clip https://youtu.be/abc 3 t:gaming klip momen lucu');
      return;
    }
    try {
      const { template, ...jobArgs } = args;
      let templateId: string | undefined;
      if (template) {
        const { templates } = await mcp.call<{ templates: TemplateSummary[] }>('list_templates');
        const matched = matchTemplate(templates, template);
        if (!matched.ok) {
          const head = matched.reason === 'ambiguous'
            ? 'Nama itu cocok dengan lebih dari satu template. Sebut yang lebih spesifik:'
            : 'Template tidak ditemukan. Yang tersedia:';
          const list = matched.candidates.length ? formatTemplateList(matched.candidates) : 'Belum ada template.';
          await safeReply(ctx, `${head}\n\n${list}`);
          return;
        }
        templateId = matched.template.id;
      }
      const job = await mcp.call<{ id: string; templateName: string | null }>('create_job', {
        ...jobArgs,
        ...(templateId ? { templateId } : {}),
        captionLanguage: config.BOT_LANGUAGE,
      });
      tracker.start(ctx.chat.id, ownerOf(ctx), job.id, job.templateName);
    } catch (error) {
      logError('create_job', error);
      await safeReply(ctx, userMessage(error));
    }
  });

  bot.command('templates', async (ctx) => {
    try {
      const { templates } = await mcp.call<{ templates: TemplateSummary[] }>('list_templates');
      if (!templates.length) return void await safeReply(ctx, 'Belum ada template. Buat lewat web DartClip.');
      await safeReply(ctx, `Template:\n\n${formatTemplateList(templates)}\n\nPakai /clip <link> t:nama. Tanpa t: template default dipakai.`);
    } catch (error) {
      logError('list_templates', error);
      await safeReply(ctx, userMessage(error));
    }
  });

  bot.command('jobs', async (ctx) => {
    try {
      const { jobs } = await mcp.call<{ jobs: (JobSummary & { clipsCount?: number; createdAt?: string })[] }>('list_jobs');
      if (!jobs.length) return void await safeReply(ctx, 'Belum ada job. Mulai dengan /clip <link>.');
      const lines = jobs.slice(0, 10).map((job) => {
        const when = job.createdAt ? jakartaTime.format(new Date(job.createdAt)) : '';
        const clips = job.status === 'done' && job.clipsCount !== undefined ? ` · ${job.clipsCount} klip` : '';
        return `• ${formatJob(job)}${clips}\n  ${when} · ${job.url}`;
      });
      await safeReply(ctx, `Job terbaru:\n\n${lines.join('\n')}`);
    } catch (error) {
      logError('list_jobs', error);
      await safeReply(ctx, userMessage(error));
    }
  });

  bot.command('clips', async (ctx) => {
    try {
      const { items } = await mcp.call<{ items: ClipSummary[] }>('list_clips', { limit: 8 });
      if (!items.length) return void await safeReply(ctx, 'Belum ada klip.');
      const owner = ownerOf(ctx);
      const keyboard = new InlineKeyboard();
      for (const clip of items) {
        const label = truncate(`${clip.title || clip.id} · ${Math.round(clip.durationSec)}d`, 50);
        keyboard.add(button(owner, label, { kind: 'show_clip', clip })).row();
      }
      await safeReply(ctx, 'Klip terbaru. Ketuk untuk membuka klip dan tombol aksinya.', keyboard);
    } catch (error) {
      logError('list_clips', error);
      await safeReply(ctx, userMessage(error));
    }
  });

  bot.command('accounts', async (ctx) => {
    try {
      const { accounts } = await mcp.call<{ accounts: Account[] }>('list_social_accounts');
      if (!accounts.length) {
        return void await safeReply(ctx, 'Belum ada akun sosial terhubung. Hubungkan lewat web DartClip.');
      }
      const lines = accounts.map((account) => `• ${accountLabel(account)}${account.needsReconnect ? ' (perlu dihubungkan ulang)' : ''}`);
      await safeReply(ctx, `Akun terhubung:\n${lines.join('\n')}`);
    } catch (error) {
      logError('list_social_accounts', error);
      await safeReply(ctx, userMessage(error));
    }
  });

  bot.command('cancel', async (ctx) => {
    const jobId = parseJobId(ctx.match);
    if (!jobId) return void await safeReply(ctx, 'Format: /cancel <jobId>');
    try {
      const job = await mcp.call<{ id: string; status: string }>('cancel_job', { jobId });
      await safeReply(ctx, `Job ${job.id}: ${job.status === 'cancelled' ? 'dibatalkan' : `tetap ${job.status}`}.`);
    } catch (error) {
      logError('cancel_job', error);
      await safeReply(ctx, userMessage(error));
    }
  });

  // --- Alur publish via tombol ---
  async function startPublish(ctx: Context, clipId: string, scheduledAt?: string) {
    const owner = ownerOf(ctx);
    const [clip, { accounts }] = await Promise.all([
      mcp.call<Clip>('get_clip', { clipId }),
      mcp.call<{ accounts: Account[] }>('list_social_accounts'),
    ]);
    const usable = accounts.filter((account) => !account.needsReconnect);
    if (!usable.length) {
      await safeReply(ctx, 'Belum ada akun sosial yang siap. Hubungkan lewat web DartClip, lalu coba lagi.');
      return;
    }
    const session: PublishSession = { clipId, clip, accounts: usable, selected: [], privacy: 'private', scheduledAt };
    if (usable.length === 1) {
      session.selected = [usable[0].id];
      await nextAfterAccounts(ctx, owner, session, false);
      return;
    }
    await safeReply(ctx, accountPrompt(session), accountKeyboard(owner, session));
  }

  const accountPrompt = (session: PublishSession) => {
    const when = session.scheduledAt ? `\nJadwal: ${jakartaTime.format(new Date(session.scheduledAt))} WIB` : '';
    return `Pilih akun untuk "${session.clip.title || session.clipId}".${when}`;
  };

  function accountKeyboard(owner: string, session: PublishSession) {
    const keyboard = new InlineKeyboard();
    for (const account of session.accounts) {
      const mark = session.selected.includes(account.id) ? '✅ ' : '';
      keyboard.add(button(owner, truncate(`${mark}${accountLabel(account)}`, 50), { kind: 'toggle', session, accountId: account.id })).row();
    }
    keyboard.add(button(owner, 'Lanjut', { kind: 'accounts_done', session }));
    keyboard.add(button(owner, 'Batal', { kind: 'abort', session }));
    return keyboard;
  }

  async function nextAfterAccounts(ctx: Context, owner: string, session: PublishSession, edit: boolean) {
    const hasYoutube = session.selected.some((id) => session.accounts.find((a) => a.id === id)?.platform === 'youtube');
    if (hasYoutube) {
      const keyboard = new InlineKeyboard();
      for (const privacy of ['private', 'unlisted', 'public'] as const) {
        keyboard.add(button(owner, PRIVACY_LABEL[privacy], { kind: 'privacy', session, privacy }));
      }
      keyboard.row().add(button(owner, 'Batal', { kind: 'abort', session }));
      await show(ctx, edit, 'Privasi video YouTube? Default aman: Private.', keyboard);
      return;
    }
    await showConfirm(ctx, owner, session, edit);
  }

  async function showConfirm(ctx: Context, owner: string, session: PublishSession, edit: boolean) {
    const keyboard = new InlineKeyboard()
      .add(button(owner, session.scheduledAt ? 'Ya, jadwalkan' : 'Ya, publish', { kind: 'confirm', session }))
      .add(button(owner, 'Batal', { kind: 'abort', session }));
    await show(ctx, edit, formatPublishSummary(session.clip, session.accounts, session), keyboard);
  }

  async function show(ctx: Context, edit: boolean, text: string, keyboard?: InlineKeyboard) {
    if (edit && ctx.callbackQuery?.message) {
      await ctx.editMessageText(truncate(text), { reply_markup: keyboard, link_preview_options: { is_disabled: true } });
    } else {
      await safeReply(ctx, text, keyboard);
    }
  }

  async function runPublish(ctx: Context, session: PublishSession) {
    const args = buildPublishArgs(session.clip, session.accounts, session);
    const { publications } = await mcp.call<{ publications: { id: string; status: string }[] }>('publish_clip', args);
    const verb = session.scheduledAt ? 'dijadwalkan' : 'dikirim ke antrean publish';
    await show(ctx, true, `${formatPublishSummary(session.clip, session.accounts, session)}\n\n✅ ${publications.length} publikasi ${verb}.`);
  }

  async function sendCaption(ctx: Context, clipId: string) {
    const owner = ownerOf(ctx);
    const clip = await mcp.call<Clip>('get_clip', { clipId });
    const parts = [`Caption "${clip.title || clip.id}":`, '', formatCaption(clip.caption, clip.hashtags) || '(kosong)'];
    for (const [platform, variant] of Object.entries(clip.platformCaptions ?? {})) {
      if (!variant) continue;
      parts.push('', `— ${platform}${variant.title ? `: ${variant.title}` : ''}`, formatCaption(variant.caption, variant.hashtags));
    }
    const keyboard = new InlineKeyboard()
      .add(button(owner, 'Buat ulang (ID)', { kind: 'regen', clipId, language: 'id' }))
      .add(button(owner, 'Buat ulang (EN)', { kind: 'regen', clipId, language: 'en' }));
    await safeReply(ctx, parts.join('\n'), keyboard);
  }

  async function runGuarded(ctx: Context, name: GuardedTool, args: ToolArgs) {
    const result = await mcp.call<Record<string, unknown>>(name, args);
    const summary = describeGuardedAction(name, args);
    if (name === 'publish_clip') {
      const count = Array.isArray(result.publications) ? result.publications.length : 0;
      return show(ctx, true, `${summary}\n\n✅ ${count} publikasi dibuat.`);
    }
    if (name === 'schedule_job_publish') return show(ctx, true, `${summary}\n\n✅ Jadwal dibuat.`);
    const status = typeof result.status === 'string' ? ` Status: ${result.status}.` : '';
    return show(ctx, true, `${summary}\n\n✅ Selesai.${status}`);
  }

  bot.on('callback_query:data', async (ctx) => {
    const owner = ownerOf(ctx);
    const action = actions.get(ctx.callbackQuery.data, owner);
    if (!action) {
      await ctx.answerCallbackQuery({ text: 'Tombol ini sudah kedaluwarsa.' });
      return;
    }
    await ctx.answerCallbackQuery().catch(() => undefined);
    try {
      switch (action.kind) {
        case 'publish':
          return await startPublish(ctx, action.clipId);
        case 'schedule':
          pendingSchedule.set(owner, { clipId: action.clipId, expiresAt: Date.now() + SCHEDULE_INPUT_TTL_MS });
          return await safeReply(ctx, 'Kapan dipublikasikan? Zona waktu WIB.\nContoh: besok 19:00, hari ini 21:30, +3j, atau 2026-12-24T19:00.\nKetik "batal" untuk membatalkan.');
        case 'caption':
          return await sendCaption(ctx, action.clipId);
        case 'regen': {
          await safeReply(ctx, 'Membuat ulang caption, bisa sampai satu menit…');
          await mcp.call('regenerate_caption', { clipId: action.clipId, language: action.language });
          return await sendCaption(ctx, action.clipId);
        }
        case 'show_clip':
          return await tracker.sendClip(ctx.chat?.id ?? Number(owner), owner, action.clip);
        case 'toggle': {
          if (action.session.done) return;
          const { session, accountId } = action;
          session.selected = session.selected.includes(accountId)
            ? session.selected.filter((id) => id !== accountId)
            : [...session.selected, accountId];
          return await ctx.editMessageReplyMarkup({ reply_markup: accountKeyboard(owner, session) });
        }
        case 'accounts_done':
          if (action.session.done) return;
          if (!action.session.selected.length) return await safeReply(ctx, 'Pilih minimal satu akun dulu.');
          return await nextAfterAccounts(ctx, owner, action.session, true);
        case 'privacy':
          if (action.session.done) return;
          action.session.privacy = action.privacy;
          return await showConfirm(ctx, owner, action.session, true);
        case 'confirm':
          if (action.session.done) return;
          action.session.done = true;
          return await runPublish(ctx, action.session);
        case 'abort':
          action.session.done = true;
          return await show(ctx, true, 'Dibatalkan. Tidak ada yang dipublikasikan.');
        case 'guarded': {
          if (action.state.done) return;
          action.state.done = true;
          if (!action.confirm) return await show(ctx, true, `${describeGuardedAction(action.name, action.args)}\n\nDibatalkan.`);
          return await runGuarded(ctx, action.name, action.args);
        }
      }
    } catch (error) {
      logError(`callback ${action.kind}`, error);
      if ('session' in action && action.kind === 'confirm') action.session.done = false;
      if (action.kind === 'guarded') action.state.done = false;
      await safeReply(ctx, userMessage(error)).catch(() => undefined);
    }
  });

  bot.on('message:text', async (ctx) => {
    const owner = ownerOf(ctx);
    const text = ctx.message.text;
    if (text.startsWith('/')) return void await safeReply(ctx, 'Perintah tidak dikenal. Lihat /help.');

    const pending = pendingSchedule.get(owner);
    if (pending && pending.expiresAt > Date.now()) {
      if (/^batal$/i.test(text.trim())) {
        pendingSchedule.delete(owner);
        return void await safeReply(ctx, 'Penjadwalan dibatalkan.');
      }
      const scheduledAt = parseScheduleTime(text);
      if (!scheduledAt) {
        return void await safeReply(ctx, 'Waktunya belum terbaca atau sudah lewat. Contoh: besok 19:00, +3j, 2026-12-24T19:00. Ketik "batal" untuk berhenti.');
      }
      pendingSchedule.delete(owner);
      try {
        await startPublish(ctx, pending.clipId, scheduledAt);
      } catch (error) {
        logError('schedule', error);
        await safeReply(ctx, userMessage(error));
      }
      return;
    }
    pendingSchedule.delete(owner);

    if (busyAgents.has(owner)) return void await safeReply(ctx, 'Masih memproses pesan sebelumnya. Tunggu sebentar.');
    busyAgents.add(owner);
    const typing = setInterval(() => void ctx.replyWithChatAction('typing').catch(() => undefined), 4500);
    void ctx.replyWithChatAction('typing').catch(() => undefined);
    try {
      const reply = await agent(
        owner,
        text,
        async (name, args) => {
          const state = { done: false };
          const keyboard = new InlineKeyboard()
            .add(button(owner, name === 'publish_clip' ? 'Ya, publish' : 'Ya, jalankan', { kind: 'guarded', name, args, state, confirm: true }))
            .add(button(owner, 'Batal', { kind: 'guarded', name, args, state, confirm: false }));
          await safeReply(ctx, `Perlu konfirmasi:\n${describeGuardedAction(name, args)}`, keyboard);
          return { status: 'awaiting_confirmation' };
        },
        (jobId, templateName) => tracker.start(ctx.chat.id, owner, jobId, templateName),
      );
      await safeReply(ctx, reply);
    } catch (error) {
      if (signal.aborted) return;
      logError('agent', error);
      await safeReply(ctx, 'Asisten sedang bermasalah. Coba lagi, atau pakai perintah seperti /clip dan /jobs.').catch(() => undefined);
    } finally {
      clearInterval(typing);
      busyAgents.delete(owner);
    }
  });

  bot.on('message', (ctx) => safeReply(ctx, 'Kirim link video sebagai teks, misalnya /clip <link>. Unggahan file belum didukung.'));

  bot.catch((error) => logError('bot', error.error));

  return { bot, tracker };
}
