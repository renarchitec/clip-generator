import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { Config } from './config.ts';
import { McpToolError, type Mcp, type ToolArgs } from './mcp.ts';

const HISTORY_LIMIT = 20;

export const GUARDED_TOOLS = [
  'publish_clip', 'schedule_job_publish', 'cancel_job', 'cancel_publication', 'retry_publication',
] as const;
export type GuardedTool = (typeof GUARDED_TOOLS)[number];

function isGuarded(name: string): name is GuardedTool {
  return GUARDED_TOOLS.some((tool) => tool === name);
}

export function toOpenAiTools(tools: Pick<Tool, 'name' | 'description' | 'inputSchema'>[]) {
  return tools.map(({ name, description, inputSchema }) => ({
    type: 'function' as const,
    function: {
      name,
      description,
      parameters: { ...inputSchema, properties: inputSchema.properties ?? {} },
    },
  }));
}

export async function runAgentTool(
  name: string,
  args: ToolArgs,
  run: (name: string, args: ToolArgs) => Promise<unknown>,
  propose: (name: GuardedTool, args: ToolArgs) => Promise<{ status: string }>,
) {
  return isGuarded(name) ? propose(name, args) : run(name, args);
}

const toolCallSchema = z.object({
  id: z.string().min(1),
  type: z.literal('function'),
  function: z.object({ name: z.string(), arguments: z.string() }),
});

const responseSchema = z.object({
  choices: z.array(z.object({
    message: z.object({
      content: z.string().nullish(),
      tool_calls: z.array(toolCallSchema).nullish(),
    }),
  })).nonempty(),
});

type TextMessage = { role: 'user' | 'assistant'; content: string };
type AgentMessage = TextMessage | { role: 'system'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls: z.infer<typeof toolCallSchema>[] }
  | { role: 'tool'; tool_call_id: string; content: string };

const SYSTEM_PROMPT = [
  'Kamu asisten DartClip di Telegram. Gunakan bahasa Indonesia yang singkat dan teks polos.',
  'Gunakan tool DartClip untuk tindakan dan data aktual. Sumber video harus berupa tautan.',
  'Jangan menebak ID. Cari lewat tool atau tanyakan detail yang kurang.',
  'Jika membuat job dari tautan, gunakan mode auto kecuali pengguna memberi rentang waktu.',
  'Jika pengguna menyebut nama template, panggil list_templates lalu kirim templateId yang dikembalikan ke create_job. Jangan mengarang templateId. Jika tidak, biarkan template default diterapkan.',
  'Publikasi dan pembatalan perlu konfirmasi tombol di Telegram. Status awaiting_confirmation berarti aksi belum dijalankan.',
  'Gunakan private untuk YouTube dan inbox untuk TikTok kecuali pengguna meminta opsi lain.',
  'Untuk jadwal, gunakan Asia/Jakarta (WIB, UTC+7) jika pengguna tidak menyebut zona waktu lain.',
  'Gunakan tanggal ISO dengan zona waktu untuk argumen jadwal. Untuk publish satu klip tanpa waktu yang pasti, minta detail.',
].join(' ');

function createdJob(value: unknown): { id: string; templateName?: string | null } | undefined {
  if (typeof value !== 'object' || value === null || !('id' in value) || typeof value.id !== 'string') return;
  const name = 'templateName' in value ? value.templateName : undefined;
  return {
    id: value.id,
    ...(typeof name === 'string' || name === null ? { templateName: name } : {}),
  };
}

export function createAgent(config: Config, mcp: Mcp, signal: AbortSignal) {
  const histories = new Map<string, TextMessage[]>();
  const endpoint = `${config.LLM_BASE_URL.replace(/\/+$/, '')}/chat/completions`;
  return async (
    owner: string,
    input: string,
    propose: Parameters<typeof runAgentTool>[3],
    followJob: (jobId: string, templateName?: string | null) => void,
  ) => {
    const tools = toOpenAiTools(await mcp.listTools());
    const toolNames = new Set(tools.map((tool) => tool.function.name));
    const userMessage: TextMessage = { role: 'user', content: input };
    const history: TextMessage[] = [...(histories.get(owner) ?? []), userMessage].slice(-HISTORY_LIMIT);
    const messages: AgentMessage[] = [
      { role: 'system', content: `${SYSTEM_PROMPT}${config.BOT_LANGUAGE === 'en' ? ' Reply in English.' : ''} Untuk create_job, pakai captionLanguage "${config.BOT_LANGUAGE}" kecuali diminta lain. Waktu sekarang: ${new Date().toISOString()}.` },
      ...history,
    ];
    const remember = (content: string) => {
      const reply: TextMessage = { role: 'assistant', content };
      histories.set(owner, [...history, reply].slice(-HISTORY_LIMIT));
      return content;
    };
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(150_000)]);
    for (let i = 0; i < 8; i++) {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { Authorization: `Bearer ${config.LLM_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: config.LLM_MODEL, messages, tools }),
        signal: requestSignal,
        redirect: 'error',
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`LLM HTTP ${response.status}`);
      }
      const { content, tool_calls } = responseSchema.parse(await response.json()).choices[0].message;
      if (!tool_calls?.length) return remember(content?.trim() || 'Coba kirim permintaanmu sekali lagi.');
      messages.push({ role: 'assistant', content: content ?? null, tool_calls });
      for (const call of tool_calls) {
        const name = call.function.name;
        let result: unknown;
        try {
          if (!toolNames.has(name)) throw new Error('Tool tidak dikenal.');
          const args = z.record(z.unknown()).parse(JSON.parse(call.function.arguments));
          result = await runAgentTool(name, args, async (tool, params) => {
            const data = await mcp.call(tool, params, requestSignal);
            const created = ['create_job', 'retry_job'].includes(tool) ? createdJob(data) : undefined;
            if (created) followJob(created.id, created.templateName);
            return data;
          }, propose);
        } catch (error) {
          if (requestSignal.aborted) throw error;
          result = {
            error: error instanceof McpToolError
              ? error.message
              : 'DartClip tidak bisa menjalankan permintaan ini. Periksa input dan ID.',
          };
        }
        messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
      }
    }
    return remember('Percakapan ini mencapai batas langkah. Coba lanjutkan dengan satu permintaan.');
  };
}
