// Сервер сайта MAD: отдаёт public/ и принимает заказы самовывоза. Без зависимостей.
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const Hours = require('./public/js/hours.js');

const ROOT = path.join(__dirname, 'public');
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');

// .env (необязательный): TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, PORT
try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
} catch { /* файла нет — тестовый режим */ }

const PORT = Number(process.env.PORT) || 8642;
const HOST = process.env.HOST || '127.0.0.1';

const MENU = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'menu.json'), 'utf8'));
const ITEMS = new Map(MENU.flatMap(c => c.items).map(i => [i.id, i]));

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.webp': 'image/webp', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8'
};

function send(res, code, body, type = 'application/json; charset=utf-8') {
  res.writeHead(code, {
    'Content-Type': type,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Cache-Control': 'no-cache'
  });
  res.end(typeof body === 'object' && !Buffer.isBuffer(body) ? JSON.stringify(body) : body);
}

function serveStatic(req, res) {
  let url;
  try { url = decodeURIComponent(req.url.split('?')[0]); } catch { return send(res, 400, { error: 'bad url' }); }
  if (url === '/') url = '/index.html';
  else if (!path.extname(url)) url += '.html';
  const file = path.normalize(path.join(ROOT, url));
  if (!file.startsWith(ROOT + path.sep) || url.includes('\0')) return send(res, 404, 'Не найдено', TYPES['.txt']);
  fs.readFile(file, (err, buf) => {
    if (err) return send(res, 404, 'Не найдено', TYPES['.txt']);
    send(res, 200, buf, TYPES[path.extname(file)] || 'application/octet-stream');
  });
}

// ---------- заказы ----------
const hits = new Map();      // ip -> времена запросов
const done = new Map();      // ключ повторной отправки -> ответ

function limited(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter(t => now - t < 10 * 60e3);
  list.push(now);
  hits.set(ip, list);
  if (hits.size > 5000) hits.clear();
  return list.length > 12;
}

const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);

// Цены берём только из своего меню — присланным из браузера не верим.
function buildOrder(body, now = new Date()) {
  const name = clean(body.name, 40);
  const phone = clean(body.phone, 24);
  const comment = clean(body.comment, 300);
  if (name.length < 2) return { error: 'Напиши, как тебя зовут' };
  const digits = phone.replace(/\D/g, '');
  if (!/^(375(25|29|33|44)\d{7}|80(25|29|33|44)\d{7})$/.test(digits)) return { error: 'Проверь номер: +375 29 123-45-67' };
  if (body.consent !== true) return { error: 'Нужно согласие на обработку данных' };
  const slot = Hours.slots(now).find(s => s.value === body.time);
  if (!slot) return { error: 'Это время уже недоступно, выбери другое' };
  if (!Array.isArray(body.items) || !body.items.length || body.items.length > 40) return { error: 'Корзина пустая' };

  const lines = [];
  let total = 0;
  for (const row of body.items) {
    const item = ITEMS.get(row && row.id);
    const qty = Number(row && row.qty);
    if (!item || !Number.isInteger(qty) || qty < 1 || qty > 20) return { error: 'Корзина устарела, обнови страницу' };
    const variant = item.variants ? item.variants[row.variant] : null;
    if (item.variants && !variant) return { error: 'Корзина устарела, обнови страницу' };
    const price = variant ? variant.price : item.price;
    total += Math.round(price * 100) * qty;
    lines.push({ title: item.name + (variant ? ` (${variant.label})` : ''), qty, price });
  }
  return {
    order: {
      id: 'M-' + crypto.randomBytes(3).toString('hex').toUpperCase(),
      created: now.toISOString(), name, phone, comment, time: slot.value, timeLabel: slot.label,
      lines, total: total / 100
    }
  };
}

function orderText(o) {
  return [
    `Самовывоз ${o.id}`,
    `Забрать: ${o.timeLabel} (${o.time.slice(8, 10)}.${o.time.slice(5, 7)})`,
    `${o.name}, ${o.phone}`,
    '',
    ...o.lines.map(l => `${l.qty} × ${l.title} — ${(l.qty * l.price).toFixed(2)}`),
    '',
    `Итого: ${o.total.toFixed(2)} BYN, оплата при получении`,
    o.comment ? `Комментарий: ${o.comment}` : ''
  ].join('\n').trim();
}

async function notify(order) {
  const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_CHAT_ID: chat } = process.env;
  if (!token || !chat) return 'test';
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text: orderText(order) }),
      signal: AbortSignal.timeout(8000)
    });
    return r.ok ? 'sent' : 'failed';
  } catch { return 'failed'; } // токен в логи не пишем
}

function handleOrder(req, res) {
  if (!String(req.headers['content-type']).startsWith('application/json')) return send(res, 415, { error: 'Нужен JSON' });
  if (limited(req.socket.remoteAddress)) return send(res, 429, { error: 'Слишком часто. Подожди пару минут или позвони нам' });
  const chunks = [];
  let size = 0;
  req.on('data', c => {
    size += c.length;
    if (size > 20000) { send(res, 413, { error: 'Слишком большой заказ' }); req.destroy(); }
    else chunks.push(c);
  });
  req.on('end', async () => {
    if (res.writableEnded) return;
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(res, 400, { error: 'Не разобрали заказ' }); }
    if (!body || typeof body !== 'object') return send(res, 400, { error: 'Не разобрали заказ' });
    if (body.website) return send(res, 200, { id: 'M-000000', delivery: 'sent' }); // ловушка для ботов
    const key = clean(body.key, 60);
    if (key && done.has(key)) return send(res, 200, await done.get(key));

    const { order, error } = buildOrder(body);
    if (error) return send(res, 422, { error });

    const result = (async () => {
      fs.mkdirSync(DATA, { recursive: true });
      const file = path.join(DATA, 'orders.jsonl');
      fs.appendFileSync(file, JSON.stringify(order) + '\n');
      const delivery = await notify(order);
      fs.appendFileSync(file, JSON.stringify({ id: order.id, delivery }) + '\n');
      return { id: order.id, total: order.total, time: order.timeLabel, delivery };
    })();
    if (key) { done.set(key, result); if (done.size > 500) done.delete(done.keys().next().value); }
    try { send(res, 200, await result); }
    catch (e) {
      done.delete(key);
      console.error('Не удалось сохранить заказ:', e.code || e.message);
      send(res, 500, { error: 'Заказ не сохранился. Позвони нам, пожалуйста' });
    }
  });
}

const server = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/api/order') return handleOrder(req, res);
  if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res);
  send(res, 405, { error: 'Метод не поддерживается' });
});

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`MAD: http://localhost:${PORT}`);
    console.log(process.env.TELEGRAM_BOT_TOKEN ? 'Заказы уходят в Telegram' : 'Тестовый режим: заказы только в data/orders.jsonl');
  });
}

module.exports = { server, buildOrder, orderText };
