'use strict';
// Читает .env из корня проекта. Переменные окружения сервера важнее файла.
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');

function loadEnv() {
  let text = '';
  try { text = fs.readFileSync(path.join(root, '.env'), 'utf8'); } catch { /* файла может не быть */ }
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && m[2] && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  const env = process.env;
  return {
    port: Number(env.PORT) || 8642,
    host: env.HOST || '127.0.0.1',
    dataDir: env.DATA_DIR || path.join(root, 'data'),
    token: env.TELEGRAM_BOT_TOKEN || '',
    chatId: env.TELEGRAM_CHAT_ID || '',
    production: env.NODE_ENV === 'production',
    trustProxy: env.TRUST_PROXY === '1'
  };
}

module.exports = { loadEnv };
