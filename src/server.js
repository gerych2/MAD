'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

const { openDb } = require('./db.js');
const { createAuth, ensureAdmin } = require('./auth.js');
const { createNotifier } = require('./telegram.js');
const { createOrder, slotCounts, code, when } = require('./orders.js');
const schedule = require('./schedule.js');
const menu = require('./menu.js');
const admin = require('./admin.js');
const { maintain } = require('./maintenance.js');
const { HttpError } = require('./util.js');

const PUBLIC = path.join(__dirname, '..', 'public');
const ADMIN = path.join(__dirname, '..', 'admin');
const ADMIN_FILES = { '': 'index.html', 'admin.js': 'admin.js', 'admin.css': 'admin.css', 'manifest.json': 'manifest.json' };
// что можно сотруднику; всё остальное — только владельцу
const STAFF = new Set(['GET state', 'GET orders', 'GET menu', 'POST stop', 'POST busy', 'POST orders', 'POST items/stop']);
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.webp': 'image/webp', '.png': 'image/png', '.jpg': 'image/jpeg'
};
const CSP = "default-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; " +
  "img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'self'; form-action 'self'";

function headers(res) {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': TYPES['.json'], 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size <= limit) chunks.push(c);
    });
    req.on('end', () => (size > limit ? reject(new HttpError(413, 'Слишком большой файл или запрос')) : resolve(Buffer.concat(chunks))));
    req.on('error', reject);
  });
}

async function readJson(req, limit = 100e3) {
  if (!String(req.headers['content-type']).startsWith('application/json')) throw new HttpError(415, 'Нужен JSON');
  const raw = await readBody(req, limit);
  try {
    const body = JSON.parse(raw.toString('utf8'));
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch { /* ниже */ }
  throw new HttpError(400, 'Не разобрали запрос');
}

// тип картинки проверяем по содержимому, а не по тому, что заявил браузер
function imageExt(b) {
  if (b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b.length > 8 && b.toString('hex', 0, 8) === '89504e470d0a1a0a') return 'png';
  return null;
}

function createApp({
  dataDir, token = '', chatId = '', telegramApi, production = false, trustProxy = false,
  clock = () => new Date(), log = console
}) {
  fs.mkdirSync(path.join(dataDir, 'uploads'), { recursive: true });
  const db = openDb(path.join(dataDir, 'mad.db'));
  ensureAdmin(db, dataDir);
  const notifier = createNotifier(db, { token, chatId, api: telegramApi, clock, log });
  const auth = createAuth(db, { dataDir, secure: production, clock, notifier });
  const hits = new Map();

  const ipOf = req => (trustProxy && String(req.headers['x-forwarded-for'] || '').split(',').pop().trim()) || req.socket.remoteAddress;

  function limit(key, max, ms) {
    const now = clock().getTime();
    const recent = (hits.get(key) || []).filter(t => now - t < ms);
    if (recent.length >= max) throw new HttpError(429, 'Слишком часто. Подожди пару минут или позвони нам');
    recent.push(now);
    if (hits.size > 20000) hits.clear();
    hits.set(key, recent);
  }

  // ---------- сайт гостя ----------
  function info() {
    const now = clock(), s = db.settings();
    const working = !production || notifier.ready();
    return {
      accepting: s.accepting && working,
      message: !working ? 'Заказ на сайте пока не работает — позвони нам' : s.accepting ? '' : (s.stopMessage || 'Сейчас не принимаем заказы'),
      status: schedule.status(now, s),
      busy: schedule.busyMinutes(now, s),
      slots: working ? schedule.slots(now, s, slotCounts(db, now)) : [],
      week: s.week, closed: s.closed.filter(c => c.date >= new Date(now.getTime()).toISOString().slice(0, 10)),
      phone: s.phone, address: s.address, mapUrl: s.mapUrl, operator: s.operator, operatorEmail: s.operatorEmail, keepDays: s.keepDays
    };
  }

  async function order(req, res) {
    const body = await readJson(req, 20e3);
    if (body.website) return json(res, 200, { code: 'M-000', delivery: 'sent' });   // ловушка для ботов
    limit('order:' + ipOf(req), 15, 10 * 6e4);
    if (production && !notifier.ready()) throw new HttpError(503, 'Заказ на сайте пока не работает — позвони нам');
    const { order: o, repeat } = createOrder(db, body, clock());
    let delivery = 'test';
    if (notifier.ready()) {
      if (!repeat) await Promise.race([notifier.pump(), new Promise(r => setTimeout(r, 9000).unref())]);
      delivery = db.prepare('SELECT sent_at FROM outbox WHERE order_id=?').get(o.id).sent_at ? 'sent' : 'queued';
    }
    json(res, 200, { code: code(o.id), time: when(o.pickup), total: o.total, delivery });
  }

  // ---------- админка ----------
  async function adminApi(req, res, url, rest) {
    const parts = rest.split('/');
    const [what, id, action] = parts;
    const route = `${req.method} ${what}`;

    if (route === 'POST login') return json(res, 200, await auth.login(res, ipOf(req), await readJson(req, 2e3)));
    if (route === 'POST code') return json(res, 200, auth.confirm(res, await readJson(req, 2e3)));
    const session = auth.require(req);
    if (route === 'GET me') return json(res, 200, session);
    if (route === 'POST logout') { auth.logout(req, res); return json(res, 200, {}); }
    if (route === 'POST password') return json(res, 200, auth.changePassword(res, session, await readJson(req, 2e3)));

    const allowed = STAFF.has(route + (what === 'items' && action ? '/' + action : ''));
    if (session.role !== 'owner' && !allowed) throw new HttpError(403, 'Это может только владелец');

    if (route === 'POST upload') {
      const file = await readBody(req, 3e6);
      const ext = imageExt(file);
      if (!ext) throw new HttpError(422, 'Нужна картинка: JPG, PNG или WEBP');
      const name = `${crypto.randomBytes(10).toString('hex')}.${ext}`;
      fs.writeFileSync(path.join(dataDir, 'uploads', name), file);
      return json(res, 200, { photo: '/uploads/' + name });
    }

    const now = clock();
    if (req.method === 'GET') {
      if (what === 'state') return json(res, 200, admin.state(db, notifier, now));
      if (what === 'orders') return json(res, 200, admin.orders(db, url.searchParams.get('day'), now));
      if (what === 'menu') return json(res, 200, menu.readMenu(db, now, { admin: true }));
      if (what === 'blacklist') return json(res, 200, admin.blacklist(db));
      if (what === 'stats') return json(res, 200, admin.stats(db, url.searchParams.get('period'), now));
      if (what === 'users') return json(res, 200, auth.users());
      if (what === 'chats') return json(res, 200, await notifier.chats());
      throw new HttpError(404, 'Не найдено');
    }

    const body = await readJson(req);
    let out = {};
    if (route === 'PUT settings') admin.saveSettings(db, body);
    else if (route === 'POST stop') admin.setStop(db, body);
    else if (route === 'POST busy') admin.setBusy(db, body, now);
    else if (route === 'POST orders' && action === 'status') admin.setStatus(db, Number(id), body.status, now);
    else if (route === 'POST blacklist') admin.ban(db, body.phone, body.note, now);
    else if (route === 'DELETE blacklist') admin.unban(db, id);
    else if (route === 'POST categories' && !id) out = menu.addCategory(db, body);
    else if (route === 'POST categories' && action === 'move') menu.move(db, 'categories', id, body.dir);
    else if (route === 'PUT categories') menu.editCategory(db, id, body);
    else if (route === 'DELETE categories') menu.deleteCategory(db, id);
    else if (route === 'POST items' && !id) out = menu.addItem(db, body);
    else if (route === 'POST items' && action === 'move') menu.move(db, 'items', id, body.dir);
    else if (route === 'POST items' && action === 'stop') menu.stopItem(db, id, body.mode, now);
    else if (route === 'PUT items') menu.editItem(db, id, body);
    else if (route === 'DELETE items') menu.deleteItem(db, id);
    else if (route === 'POST chat') {
      if (!/^-?\d{5,20}$/.test(String(body.id))) throw new HttpError(422, 'Неверный номер группы');
      db.saveSettings({ chatId: String(body.id) });
      notifier.pump();
    }
    else if (route === 'POST users' && !id) out = auth.addUser(body);
    else if (route === 'POST users' && action === 'reset') out = auth.resetUser(session, id);
    else if (route === 'DELETE users') auth.deleteUser(session, id);
    else if (route === 'POST link') out = auth.newLink();
    else if (route === 'POST test') await notifier.test();
    else throw new HttpError(404, 'Не найдено');
    json(res, 200, out);
  }

  // адрес админки не должен утечь ни в поиск, ни в чужие логи, ни в кэш
  function adminArea(req, res, url, rest) {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', CSP.replace("frame-ancestors 'self'", "frame-ancestors 'none'"));
    if (rest.startsWith('api/')) return adminApi(req, res, url, rest.slice(4));
    if (req.method !== 'GET' || !Object.hasOwn(ADMIN_FILES, rest)) throw new HttpError(404, 'Не найдено');
    const name = ADMIN_FILES[rest];
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(name)], 'Cache-Control': 'no-store' });
    res.end(fs.readFileSync(path.join(ADMIN, name)));
  }

  // ---------- файлы ----------
  function file(req, res, url) {
    let p;
    try { p = decodeURIComponent(url.pathname); } catch { throw new HttpError(400, 'Неверный адрес'); }
    let root = PUBLIC, page = false;
    const upload = /^\/uploads\/([a-f0-9]{20}\.(webp|jpg|png))$/.exec(p);
    if (upload) { root = path.join(dataDir, 'uploads'); p = '/' + upload[1]; }
    else if (p === '/') p = '/index.html';
    else if (p.endsWith('/')) { res.writeHead(302, { Location: '/' }); return res.end(); }
    else if (!path.extname(p)) { page = true; p += '.html'; }
    const full = path.join(root, path.normalize(p));
    if (!full.startsWith(root + path.sep) || p.includes('\0') || /(^|[\\/])\./.test(p)) throw new HttpError(404, 'Не найдено');
    fs.readFile(full, (err, data) => {
      // любой несуществующий адрес ведёт на главную — /admin ничем не отличается от остальных
      if (err && page) { res.writeHead(302, { Location: '/' }); return res.end(); }
      if (err) return json(res, 404, { error: 'Не найдено' });
      // телефон не качает заново то, что уже есть, а текст уходит сжатым
      const ext = path.extname(full), image = /^\.(webp|png|jpg)$/.test(ext);
      const etag = '"' + crypto.createHash('sha1').update(data).digest('base64url') + '"';
      res.setHeader('ETag', etag);
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('Cache-Control', upload ? 'public, max-age=31536000, immutable' : image ? 'public, max-age=86400' : 'no-cache');
      if (String(req.headers['if-none-match'] || '').replace(/W\//g, '').split(/,\s*/).includes(etag)) { res.writeHead(304); return res.end(); }
      res.setHeader('Content-Type', TYPES[ext] || 'application/octet-stream');
      if (!image && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
        data = zlib.gzipSync(data);
        res.setHeader('Content-Encoding', 'gzip');
      }
      res.writeHead(200, { 'Content-Length': data.length });
      res.end(req.method === 'HEAD' ? undefined : data);
    });
  }

  async function handle(req, res) {
    headers(res);
    if (production) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    const url = new URL(req.url, 'http://local');
    const secret = '/' + db.settings().adminPath;
    if (url.pathname === secret) { res.writeHead(302, { Location: secret + '/' }); return res.end(); }
    if (url.pathname.startsWith(secret + '/')) return adminArea(req, res, url, url.pathname.slice(secret.length + 1));
    if (req.method === 'POST' && url.pathname === '/api/order') return order(req, res);
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Метод не поддерживается');
    if (url.pathname === '/api/menu') return json(res, 200, menu.readMenu(db, clock()));
    if (url.pathname === '/api/info') return json(res, 200, info());
    if (url.pathname === '/healthz') { db.prepare('SELECT 1').get(); return json(res, 200, { ok: true }); }
    if (url.pathname.startsWith('/api/')) throw new HttpError(404, 'Не найдено');
    return file(req, res, url);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(e => {
      if (!(e instanceof HttpError)) log.error('Ошибка запроса:', req.method, req.url.replace(/^\/[a-f0-9]{24}/, '/***'), e.stack || e.message);
      if (res.headersSent) return res.end();
      json(res, e instanceof HttpError ? e.status : 500,
        { error: e instanceof HttpError ? e.message : 'Что-то сломалось. Позвони нам, пожалуйста', code: e.code });
    });
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 15000;

  const timers = [
    setInterval(() => notifier.pump(), 5000),
    setInterval(() => maintain(db, dataDir, clock(), log), 3600e3)
  ];
  timers.forEach(t => t.unref());
  maintain(db, dataDir, clock(), log);
  notifier.pump();

  async function close() {
    timers.forEach(clearInterval);
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    await notifier.pump();
    db.close();
  }

  return { server, db, notifier, close };
}

module.exports = { createApp };
