import { createBot } from './bot.ts';
import { readConfig } from './config.ts';
import { createMcp } from './mcp.ts';

const config = readConfig(process.env);
const controller = new AbortController();
const mcp = createMcp(config.DARTCLIP_MCP_URL, config.DARTCLIP_API_TOKEN, controller.signal);
const { bot, tracker } = createBot(config, mcp, controller.signal);

let stopping = false;
async function shutdown(signalName: string) {
  if (stopping) return;
  stopping = true;
  console.log(`${signalName} diterima, bot berhenti.`);
  controller.abort();
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await bot.stop().catch(() => undefined);
  await tracker.wait();
  process.exit(0);
}
process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));

await bot.api.setMyCommands([
  { command: 'clip', description: 'Buat klip dari link' },
  { command: 'jobs', description: 'Job terbaru' },
  { command: 'clips', description: 'Klip terbaru' },
  { command: 'accounts', description: 'Akun sosial terhubung' },
  { command: 'cancel', description: 'Batalkan job' },
  { command: 'help', description: 'Bantuan' },
]).catch(() => console.warn('Daftar perintah Telegram tidak bisa diperbarui.'));

await bot.start({
  drop_pending_updates: false,
  allowed_updates: ['message', 'callback_query'],
  onStart: (me) => console.log(`Bot @${me.username} berjalan (long polling).`),
});
