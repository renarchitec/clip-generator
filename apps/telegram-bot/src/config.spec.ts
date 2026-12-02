import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readConfig } from './config.ts';
import { createRedactor } from './redact.ts';

const base = {
  TELEGRAM_BOT_TOKEN: '123456:ABCdef_ghi-jkl',
  TELEGRAM_ALLOWED_USER_IDS: '111, 222',
  DARTCLIP_MCP_URL: 'https://clipper.example.com/api/mcp',
  DARTCLIP_API_TOKEN: 'dc_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG',
  LLM_BASE_URL: 'https://llm.example.com/v1',
  LLM_API_KEY: 'sk-test',
};

test('readConfig parses allow-list and defaults', () => {
  const config = readConfig({ ...base, LLM_MODEL: '' });
  assert.deepEqual([...config.TELEGRAM_ALLOWED_USER_IDS], [111, 222]);
  assert.equal(config.LLM_MODEL, 'clipper-llm');
  assert.equal(config.BOT_LANGUAGE, 'id');
});

test('readConfig names bad fields without echoing values', () => {
  assert.throws(
    () => readConfig({ ...base, TELEGRAM_ALLOWED_USER_IDS: '111,abc', DARTCLIP_API_TOKEN: 'secret-value' }),
    (error: Error) => /TELEGRAM_ALLOWED_USER_IDS/.test(error.message)
      && /DARTCLIP_API_TOKEN/.test(error.message)
      && !error.message.includes('secret-value'),
  );
});

test('redactor hides configured secrets and token-shaped strings', () => {
  const redact = createRedactor([base.LLM_API_KEY + '-long', base.TELEGRAM_BOT_TOKEN]);
  const out = redact(`https://api.telegram.org/bot${base.TELEGRAM_BOT_TOKEN}/getMe ${base.DARTCLIP_API_TOKEN}`);
  assert.ok(!out.includes(base.TELEGRAM_BOT_TOKEN));
  assert.ok(!out.includes(base.DARTCLIP_API_TOKEN));
});
