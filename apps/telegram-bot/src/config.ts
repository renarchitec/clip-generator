import { z } from 'zod';

const httpUrl = z.string().url().refine((value) => {
  const url = URL.parse(value);
  return url && ['http:', 'https:'].includes(url.protocol)
    && !url.username && !url.password && !url.search && !url.hash;
});

const defaultWhenBlank = (value: unknown) => value === '' ? undefined : value;

const schema = z.object({
  TELEGRAM_BOT_TOKEN: z.string().regex(/^\d+:[\w-]+$/),
  TELEGRAM_ALLOWED_USER_IDS: z.string()
    .transform((value) => value.split(',').map((id) => id.trim()))
    .pipe(z.array(z.string().regex(/^[1-9]\d*$/).refine((id) => Number.isSafeInteger(Number(id)))).min(1))
    .transform((ids) => new Set(ids.map(Number))),
  DARTCLIP_MCP_URL: httpUrl,
  DARTCLIP_API_TOKEN: z.string().regex(/^dc_[\w-]+$/),
  LLM_BASE_URL: httpUrl,
  LLM_API_KEY: z.string().trim().min(1),
  LLM_MODEL: z.preprocess(defaultWhenBlank, z.string().trim().min(1).default('clipper-llm')),
  BOT_LANGUAGE: z.preprocess(defaultWhenBlank, z.enum(['id', 'en']).default('id')),
});

export type Config = z.infer<typeof schema>;

export function readConfig(env: NodeJS.ProcessEnv): Config {
  const result = schema.safeParse(env);
  if (result.success) return result.data;
  const fields = [...new Set(result.error.issues.map((issue) => issue.path[0]))];
  throw new Error(`Periksa variabel lingkungan berikut. ${fields.join(', ')}`);
}
