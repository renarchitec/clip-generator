/** Hapus rahasia (token bot, token API, kunci LLM) dari teks log; token bot juga muncul di URL API Telegram. */
export function createRedactor(secrets: string[]) {
  const values = secrets.filter((secret) => secret.length >= 8).sort((a, b) => b.length - a.length);
  return (text: string) => {
    let out = text;
    for (const secret of values) out = out.split(secret).join('[redacted]');
    return out.replace(/\bdc_[\w-]{20,}/g, '[redacted]').replace(/\bbot\d+:[\w-]{20,}/g, 'bot[redacted]');
  };
}
