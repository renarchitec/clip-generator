import { randomBytes } from 'node:crypto';

const TEMPLATE_TOKEN = /(?:^|\s)t:(?:"([^"]+)"|(\S+))/i;

/** `/clip <link> [n] [t:<template>] [brief…]`; `t:"nama berspasi"` atau `t:nama_template`. */
export function parseClipArgs(input: string) {
  let rest = input.trim();
  if (/(?:^|\s)t:(?:"\s*"|(?=\s|$))/i.test(rest)) return null;
  let template: string | undefined;
  const match = TEMPLATE_TOKEN.exec(rest);
  if (match) {
    // Kutip menjaga nama apa adanya; tanpa kutip, `_` menggantikan spasi.
    template = (match[1] ?? (match[2] ?? '').replace(/_/g, ' ')).trim();
    if (!template) return null;
    rest = `${rest.slice(0, match.index)} ${rest.slice(match.index + match[0].length)}`.trim();
  }
  const [link = '', ...words] = rest.split(/\s+/);
  const url = URL.parse(link);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;

  let clipCount: number | undefined;
  if (/^[+-]?\d+(?:\.\d+)?$/.test(words[0] ?? '')) {
    clipCount = Number(words.shift());
    if (!Number.isInteger(clipCount) || clipCount < 1 || clipCount > 10) return null;
    if (words[0]?.toLowerCase() === 'klip') words.shift();
  }
  const description = words.join(' ');
  if (description.length > 2000) return null;
  return {
    url: url.href,
    mode: 'auto' as const,
    clipCount,
    description: description || undefined,
    ...(template ? { template } : {}),
  };
}

export type TemplateSummary = { id: string; name: string; isDefault: boolean; summary?: string };

/** Cocokkan nama template tanpa peduli huruf besar: nama persis dulu, lalu awalan yang unik. */
export function matchTemplate<T extends Pick<TemplateSummary, 'name'>>(templates: T[], query: string):
  | { ok: true; template: T }
  | { ok: false; reason: 'unknown' | 'ambiguous'; candidates: T[] } {
  const needle = query.trim().replace(/\s+/g, ' ').toLowerCase();
  const name = (t: T) => t.name.replace(/\s+/g, ' ').toLowerCase();
  const exact = templates.filter((t) => name(t) === needle);
  if (exact.length === 1) return { ok: true, template: exact[0] };
  const prefixed = exact.length > 1 ? exact : templates.filter((t) => name(t).startsWith(needle));
  if (prefixed.length === 1) return { ok: true, template: prefixed[0] };
  return prefixed.length
    ? { ok: false, reason: 'ambiguous', candidates: prefixed }
    : { ok: false, reason: 'unknown', candidates: templates };
}

export function formatTemplateList(templates: TemplateSummary[]) {
  return templates.map((t) => `• ${t.name}${t.isDefault ? ' (default)' : ''}${t.summary ? `\n  ${t.summary}` : ''}`).join('\n');
}

export function parseJobId(input: string) {
  const id = input.trim();
  return /^\S{1,64}$/.test(id) ? id : null;
}

export const jakartaTime = new Intl.DateTimeFormat('id-ID', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Jakarta',
});

const HOUR = 3_600_000;
const JAKARTA_OFFSET = 7 * HOUR;

export function parseScheduleTime(input: string, now = new Date()): string | null {
  const text = input.trim().toLowerCase();
  const relative = /^\+(\d+)\s*j$/.exec(text);
  const named = /^(hari ini|besok)\s+(\d{1,2}):(\d{2})$/.exec(text);
  const iso = /^(\d{4}-\d{2}-\d{2})t(\d{2}):(\d{2})(?::(\d{2})(\.\d{1,3})?)?(z|[+-]\d{2}:\d{2})?$/.exec(text);
  let date: Date;
  if (relative) {
    date = new Date(now.getTime() + Number(relative[1]) * HOUR);
  } else if (named) {
    const day = new Date(now.getTime() + JAKARTA_OFFSET);
    if (named[1] === 'besok') day.setUTCDate(day.getUTCDate() + 1);
    return parseScheduleTime(`${day.toISOString().slice(0, 10)}T${named[2].padStart(2, '0')}:${named[3]}`, now);
  } else if (iso) {
    const [, day, hour, minute, second = '00', fraction = '', offset = '+07:00'] = iso;
    const midnight = new Date(`${day}T00:00:00Z`);
    if (!Number.isFinite(+midnight) || midnight.toISOString().slice(0, 10) !== day
      || Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) return null;
    date = new Date(`${day}T${hour}:${minute}:${second}${fraction}${offset.toUpperCase()}`);
  } else {
    return null;
  }
  return Number.isFinite(+date) && date > now ? date.toISOString() : null;
}

export function createCallbackMap<T>(now = Date.now, limit = 5000) {
  const entries = new Map<string, { owner: string; expiresAt: number; value: T }>();
  return {
    add(owner: string, value: T, ttlMs: number) {
      const key = randomBytes(12).toString('base64url');
      entries.set(key, { owner, value, expiresAt: now() + ttlMs });
      if (entries.size > limit) entries.delete(entries.keys().next().value!);
      return key;
    },
    get(key: string, owner: string) {
      const entry = entries.get(key);
      if (!entry) return undefined;
      if (entry.expiresAt <= now()) {
        entries.delete(key);
        return undefined;
      }
      return entry.owner === owner ? entry.value : undefined;
    },
    delete(key: string) {
      entries.delete(key);
    },
  };
}
