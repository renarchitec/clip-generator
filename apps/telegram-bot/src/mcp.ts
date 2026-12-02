import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import type { JobStatus, PlatformCaptions, SocialAccountResponse } from '@clipper/shared';

export type ToolArgs = Record<string, unknown>;

export type ClipSummary = { id: string; title: string; durationSec: number; viralScore?: number | null };
export type Clip = ClipSummary & {
  caption: string | null;
  hashtags: string[];
  platformCaptions: PlatformCaptions | null;
};
export type Caption = Pick<Clip, 'caption' | 'hashtags' | 'platformCaptions'>;
export type JobSummary = { id: string; url: string; status: JobStatus; progress: number; stage: string | null };
export type Job = JobSummary & { clips: ClipSummary[] };
export type Account = SocialAccountResponse;
export type Publication = { id: string; status: string };

/** Error yang dikembalikan tool DartClip (validasi, izin, data tidak ditemukan). Aman ditampilkan. */
export class McpToolError extends Error {
  readonly tool: string;
  constructor(tool: string, message: string) {
    super(message);
    this.name = 'McpToolError';
    this.tool = tool;
  }
}

export function createMcp(url: string, token: string, signal: AbortSignal) {
  async function withClient<T>(run: (client: Client, requestSignal: AbortSignal) => Promise<T>, callSignal = signal) {
    const requestSignal = AbortSignal.any([signal, callSignal, AbortSignal.timeout(120_000)]);
    const client = new Client({ name: 'dartclip-telegram', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` }, redirect: 'error' },
      fetch: (input, init) => fetch(input, {
        ...init,
        signal: init?.signal ? AbortSignal.any([init.signal, requestSignal]) : requestSignal,
      }),
    });
    try {
      requestSignal.throwIfAborted();
      await client.connect(transport, { signal: requestSignal });
      return await run(client, requestSignal);
    } finally {
      await client.close();
    }
  }

  return {
    listTools: () => withClient(async (client, requestSignal) => {
      const tools: Tool[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.listTools({ cursor }, { signal: requestSignal });
        tools.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor);
      return tools;
    }),
    call: <T = unknown>(name: string, args: ToolArgs = {}, callSignal = signal) => withClient(async (client, requestSignal) => {
      const result: CallToolResult = await client.callTool({ name, arguments: args }, CallToolResultSchema, {
        signal: requestSignal,
        timeout: 110_000,
      }) as CallToolResult;
      const text = result.content.find((item) => item.type === 'text')?.text;
      if (result.isError) throw new McpToolError(name, (text || 'Tool gagal.').slice(0, 500));
      return (result.structuredContent ?? JSON.parse(text ?? '{}')) as T;
    }, callSignal),
  };
}

export type Mcp = ReturnType<typeof createMcp>;
