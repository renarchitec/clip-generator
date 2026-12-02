import type { PlatformCaptionVariant, SocialPlatform } from '@clipper/shared';
import { jakartaTime } from './interactions.ts';
import type { Account, Clip, ToolArgs } from './mcp.ts';

export type Privacy = 'private' | 'unlisted' | 'public';

export const PRIVACY_LABEL: Record<Privacy, string> = {
  private: 'Private',
  unlisted: 'Unlisted',
  public: 'Publik',
};

const PLATFORM_LABEL: Record<SocialPlatform, string> = {
  youtube: 'YouTube',
  tiktok: 'TikTok',
  instagram: 'Instagram',
};

const CAPTION_MAX: Record<SocialPlatform, number> = { youtube: 5000, tiktok: 2200, instagram: 2200 };
const TITLE_MAX = 100;

export function accountLabel(account: Pick<Account, 'platform' | 'displayName'>) {
  return `${PLATFORM_LABEL[account.platform] ?? account.platform} · ${account.displayName}`;
}

export function formatCaption(caption: string | null | undefined, hashtags: string[] | undefined) {
  const tags = (hashtags ?? [])
    .map((tag) => tag.trim().replace(/^#+/, ''))
    .filter(Boolean)
    .map((tag) => `#${tag}`)
    .join(' ');
  return [caption?.trim(), tags].filter(Boolean).join('\n\n');
}

function variantFor(clip: Clip, platform: SocialPlatform): PlatformCaptionVariant | undefined {
  return clip.platformCaptions?.[platform] ?? undefined;
}

/** Caption per platform: varian platformCaptions bila ada, jika tidak caption umum + hashtag. */
export function captionFor(clip: Clip, platform: SocialPlatform) {
  const variant = variantFor(clip, platform);
  const text = (variant && formatCaption(variant.caption, variant.hashtags))
    || formatCaption(clip.caption, clip.hashtags)
    || clip.title;
  return Array.from(text).slice(0, CAPTION_MAX[platform] ?? 2200).join('');
}

export function youtubeTitle(clip: Clip) {
  const raw = variantFor(clip, 'youtube')?.title?.trim() || clip.title.trim() || 'Klip DartClip';
  return Array.from(raw.replace(/[<>]/g, '')).slice(0, TITLE_MAX).join('');
}

export type PublishDraft = {
  clipId: string;
  selected: string[];
  privacy: Privacy;
  scheduledAt?: string;
};

/**
 * Target publish_clip dengan default aman: YouTube `private` (kecuali dipilih lain),
 * TikTok mode `inbox` (draf di aplikasi TikTok, tanpa opsi Direct Post).
 */
export function buildTargets(clip: Clip, accounts: Account[], draft: PublishDraft) {
  return draft.selected.flatMap((accountId) => {
    const account = accounts.find((item) => item.id === accountId);
    if (!account) return [];
    const target: ToolArgs = { accountId, caption: captionFor(clip, account.platform) };
    if (account.platform === 'youtube') {
      target.title = youtubeTitle(clip);
      target.privacy = draft.privacy;
    }
    if (account.platform === 'tiktok') target.mode = 'inbox';
    return [target];
  });
}

export function buildPublishArgs(clip: Clip, accounts: Account[], draft: PublishDraft): ToolArgs {
  const args: ToolArgs = { clipId: clip.id, targets: buildTargets(clip, accounts, draft) };
  if (draft.scheduledAt) args.scheduledAt = draft.scheduledAt;
  return args;
}

const clip = (text: string, max: number) => (Array.from(text).length > max ? `${Array.from(text).slice(0, max - 1).join('')}…` : text);

export function formatPublishSummary(clipData: Clip, accounts: Account[], draft: PublishDraft) {
  const lines = [`Konfirmasi publish: ${clipData.title || clipData.id}`];
  lines.push(draft.scheduledAt ? `Waktu: ${jakartaTime.format(new Date(draft.scheduledAt))} WIB` : 'Waktu: sekarang');
  for (const accountId of draft.selected) {
    const account = accounts.find((item) => item.id === accountId);
    if (!account) continue;
    lines.push('', `• ${accountLabel(account)}`);
    if (account.platform === 'youtube') {
      lines.push(`  Judul: ${youtubeTitle(clipData)}`, `  Privasi: ${PRIVACY_LABEL[draft.privacy]}`);
    }
    if (account.platform === 'tiktok') lines.push('  Mode: draf inbox TikTok');
    lines.push(`  Caption: ${clip(captionFor(clipData, account.platform).replace(/\s+/g, ' '), 160)}`);
  }
  return lines.join('\n');
}

/** Ringkasan aksi berisiko yang diminta agen, ditampilkan sebelum tombol konfirmasi. */
export function describeGuardedAction(name: string, args: ToolArgs) {
  const str = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value));
  switch (name) {
    case 'publish_clip': {
      const targets = Array.isArray(args.targets) ? (args.targets as ToolArgs[]) : [];
      const when = typeof args.scheduledAt === 'string' ? args.scheduledAt : null;
      const lines = [`Publish klip ${str(args.clipId)} ke ${targets.length} akun.`];
      lines.push(when ? `Waktu: ${formatWhen(when)}` : 'Waktu: sekarang');
      for (const target of targets) {
        const extra = [target.privacy && `privasi ${str(target.privacy)}`, target.mode && `mode ${str(target.mode)}`]
          .filter(Boolean).join(', ');
        lines.push(`• Akun ${str(target.accountId)}${extra ? ` (${extra})` : ''}`);
        if (target.title) lines.push(`  Judul: ${clip(str(target.title), 100)}`);
        if (target.caption) lines.push(`  Caption: ${clip(str(target.caption).replace(/\s+/g, ' '), 160)}`);
      }
      return lines.join('\n');
    }
    case 'schedule_job_publish': {
      const accounts = Array.isArray(args.accountIds) ? args.accountIds.length : 0;
      const clips = Array.isArray(args.clipIds) ? `${args.clipIds.length} klip` : 'semua klip';
      const start = typeof args.startAt === 'string' ? formatWhen(args.startAt) : 'sekarang';
      return [
        `Jadwalkan ${clips} dari job ${str(args.jobId)} ke ${accounts} akun.`,
        `Mulai: ${start}, jeda ${str(args.intervalHours)} jam.`,
        args.privacy ? `Privasi YouTube: ${str(args.privacy)}` : '',
        args.tiktokMode ? `Mode TikTok: ${str(args.tiktokMode)}` : '',
      ].filter(Boolean).join('\n');
    }
    case 'cancel_job':
      return `Batalkan job ${str(args.jobId)}.`;
    case 'cancel_publication':
      return `Batalkan publikasi ${str(args.publicationId)}.`;
    case 'retry_publication':
      return `Ulangi publikasi ${str(args.publicationId)}.`;
    default:
      return `Jalankan ${name}.`;
  }
}

function formatWhen(value: string) {
  const date = new Date(value);
  return Number.isFinite(+date) ? `${jakartaTime.format(date)} WIB` : value;
}
