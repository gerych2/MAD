'use strict';
// Проверяет весь путь: гость → заказ → Telegram → админка. Настоящий Telegram не трогаем.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const { createApp } = require('../src/server.js');
const schedule = require('../src/schedule.js');
const { DEFAULT_SETTINGS } = require('../src/db.js');

const at = s => new Date(s + '+03:00');            // минское время
const MONDAY = '2026-12-07T17:00:00';
const settings = patch => ({ ...structuredClone(DEFAULT_SETTINGS), ...patch });
const values = (now, s, counts) => schedule.slots(at(now), s, counts).map(x => x.value);

// ---------- расписание ----------
test('время самовывоза: не раньше приготовления и не позже последнего заказа', () => {
  const v = values(MONDAY, settings());
  assert.strictEqual(v[0], '2026-12-07T17:30');
  assert.ok(v.includes('2026-12-08T00:30') && !v.includes('2026-12-08T00:45'));
});

test('ночь пятницы относится к пятнице', () => {
  assert.strictEqual(schedule.status(at('2026-12-12T01:30:00'), settings()).open, true);
  assert.strictEqual(schedule.status(at('2026-12-12T02:30:00'), settings()).open, false);
});

test('санитарный день, запреты, лимит, загруженная кухня, общий стоп', () => {
  assert.ok(!values(MONDAY, settings({ closed: [{ date: '2026-12-07', note: '' }] })).some(v => v.startsWith('2026-12-07')));

  const block = values('2026-12-11T18:00:00', settings({ blocks: [{ days: [5], date: '', from: '20:00', to: '23:00' }] }));
  assert.ok(block.includes('2026-12-11T19:45') && !block.includes('2026-12-11T20:00') && !block.includes('2026-12-11T22:45'));
  assert.ok(block.includes('2026-12-11T23:00'));

  const night = values('2026-12-11T23:00:00', settings({ blocks: [{ days: [5], date: '', from: '00:00', to: '01:00' }] }));
  assert.ok(!night.includes('2026-12-12T00:30') && night.includes('2026-12-12T01:00'));

  assert.ok(!values(MONDAY, settings(), { '2026-12-07T17:30': 4 }).includes('2026-12-07T17:30'));
  assert.strictEqual(values(MONDAY, settings({ busy: { minutes: 30, until: at(MONDAY).getTime() + 1e6 } }))[0], '2026-12-07T18:00');
  assert.deepStrictEqual(values(MONDAY, settings({ accepting: false })), []);
});

// ---------- сервер целиком ----------
async function start(t, options = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mad-'));
  const clock = { now: at(MONDAY) };
  const app = createApp({ dataDir, clock: () => clock.now, log: { error() {} }, ...options });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => { await app.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });

  const session = { cookie: '', csrf: '' };
  async function req(method, url, body, headers = {}) {
    url = url.replace('/api/admin/', `/${app.db.settings().adminPath}/api/`);
    const res = await fetch(base + url, {
      method, redirect: 'manual',
      headers: { 'Content-Type': 'application/json', Cookie: session.cookie, 'X-CSRF': session.csrf, ...headers },
      body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body)
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data, headers: res.headers };
  }
  const password = () => fs.readFileSync(path.join(dataDir, 'admin-password.txt'), 'utf8').match(/Пароль: (\S+)/)[1];
  async function login() {
    const r = await req('POST', '/api/admin/login', { login: 'admin', password: password() });
    assert.strictEqual(r.status, 200);
    session.cookie = r.headers.get('set-cookie').split(';')[0];
    session.csrf = r.data.csrf;
  }
  let n = 0;
  async function body(patch = {}) {
    const { data } = await req('GET', '/api/info');
    return { name: 'Тест', phone: '+375 29 000-00-00', consent: true, key: 'k' + ++n, time: data.slots[0]?.value,
      items: [{ id: 'honey', qty: 2 }], total: 2800, ...patch };
  }
  const honey = async () => (await req('GET', '/api/menu')).data.flatMap(c => c.items).find(i => i.id === 'honey');
  return { app, dataDir, clock, req, login, body, session, password, honey };
}

test('заказ: цену считает сервер, повтор не дублирует, мусор не проходит', async t => {
  const s = await start(t);
  const price = (await s.honey()).price;
  const good = await s.body({ total: price * 2 });
  const first = await s.req('POST', '/api/order', good);
  assert.strictEqual(first.status, 200);
  assert.deepStrictEqual([first.data.code, first.data.total, first.data.delivery], ['M-001', price * 2, 'test']);
  assert.strictEqual((await s.req('POST', '/api/order', good)).data.code, 'M-001');
  assert.strictEqual(s.app.db.prepare('SELECT COUNT(*) n FROM orders').get().n, 1);

  for (const patch of [{ name: '' }, { phone: '123' }, { consent: false }, { time: '2020-01-01T10:00' }, { items: [] }, { total: 1 },
    { items: [{ id: 'нет', qty: 1 }] }, { items: [{ id: 'honey', qty: -1 }] }, { items: [{ id: 'honey', qty: 1.5 }] }]) {
    const r = await s.req('POST', '/api/order', await s.body({ total: price * 2, ...patch }));
    assert.strictEqual(r.status, 422, JSON.stringify(patch));
  }
  assert.strictEqual(s.app.db.prepare('SELECT COUNT(*) n FROM orders').get().n, 1);
  assert.strictEqual((await s.req('POST', '/api/order', 'не json', { 'Content-Type': 'text/plain' })).status, 415);
});

test('на боевом сервере без Telegram заказы не принимаются', async t => {
  const s = await start(t, { production: true });
  const info = (await s.req('GET', '/api/info')).data;
  assert.strictEqual(info.accepting, false);
  assert.strictEqual((await s.req('POST', '/api/order', await s.body())).status, 503);
});

test('админка закрыта без входа и без CSRF, пароль не подобрать', async t => {
  const s = await start(t);
  for (const url of ['state', 'orders', 'menu', 'blacklist']) assert.strictEqual((await s.req('GET', '/api/admin/' + url)).status, 401);
  assert.strictEqual((await s.req('POST', '/api/admin/stop', { accepting: false })).status, 401);
  await s.login();
  assert.strictEqual((await s.req('GET', '/api/admin/state')).status, 200);
  assert.strictEqual((await s.req('POST', '/api/admin/stop', { accepting: false }, { 'X-CSRF': 'чужой'.length + '' })).status, 403);

  const changed = await s.req('POST', '/api/admin/password', { current: s.password(), next: 'новый-пароль-1' });
  assert.strictEqual(changed.status, 200);
  assert.strictEqual((await s.req('GET', '/api/admin/state')).status, 401, 'старая сессия отозвана');
  assert.ok(!fs.existsSync(path.join(s.dataDir, 'admin-password.txt')));

  s.session.cookie = '';
  for (let i = 0; i < 5; i++) assert.strictEqual((await s.req('POST', '/api/admin/login', { login: 'admin', password: 'x' })).status, 401);
  assert.strictEqual((await s.req('POST', '/api/admin/login', { login: 'admin', password: 'новый-пароль-1' })).status, 429);
});

test('стоп, меню, фото и настройки из админки сразу видны гостю', async t => {
  const s = await start(t);
  await s.login();
  const honeyPrice = (await s.honey()).price;

  await s.req('POST', '/api/admin/items/honey/stop', { mode: 'tomorrow' });
  assert.strictEqual((await s.honey()).stopped, true);
  assert.strictEqual((await s.req('POST', '/api/order', await s.body({ total: honeyPrice * 2 }))).status, 422);
  s.clock.now = at('2026-12-08T06:01:00');
  assert.strictEqual((await s.honey()).stopped, false, 'вернулось само');
  s.clock.now = at(MONDAY);

  await s.req('POST', '/api/admin/stop', { accepting: false, message: 'Санитарный час' });
  const info = (await s.req('GET', '/api/info')).data;
  assert.deepStrictEqual([info.accepting, info.message, info.slots.length], [false, 'Санитарный час', 0]);
  await s.req('POST', '/api/admin/stop', { accepting: true });

  const upload = await s.req('POST', '/api/admin/upload', Buffer.from('89504e470d0a1a0a00000000', 'hex'));
  assert.match(upload.data.photo, /^\/uploads\/[a-f0-9]{20}\.png$/);
  assert.strictEqual((await s.req('GET', upload.data.photo)).status, 200);
  assert.strictEqual((await s.req('POST', '/api/admin/upload', Buffer.from('<script>alert(1)</script>'))).status, 422);

  const cat = (await s.req('POST', '/api/admin/categories', { title: 'Новинки' })).data.id;
  const dish = { name: 'Суп', category: cat, price: '12,50', variants: [], photo: upload.data.photo };
  const id = (await s.req('POST', '/api/admin/items', dish)).data.id;
  const find = async () => (await s.req('GET', '/api/menu')).data.flatMap(c => c.items).find(i => i.id === id);
  assert.strictEqual((await find()).price, 1250);
  await s.req('PUT', '/api/admin/items/' + id, { ...dish, variants: [{ label: 'большой', price: 15 }] });
  assert.strictEqual((await find()).variants[0].price, 1500);
  assert.strictEqual((await s.req('DELETE', '/api/admin/categories/' + cat, {})).status, 409);
  await s.req('PUT', '/api/admin/items/' + id, { ...dish, hidden: true });
  assert.strictEqual(await find(), undefined);
  await s.req('DELETE', '/api/admin/items/' + id, {});
  assert.strictEqual((await s.req('DELETE', '/api/admin/categories/' + cat, {})).status, 200);

  for (const bad of [{ prepMin: -1 }, { week: [] }, { closed: [{ date: '2026-02-30' }] }, { mapUrl: 'javascript:alert(1)' },
    { blocks: [{ days: [], from: '10:00', to: '11:00' }] }]) {
    assert.strictEqual((await s.req('PUT', '/api/admin/settings', bad)).status, 422, JSON.stringify(bad));
  }
  assert.strictEqual((await s.req('PUT', '/api/admin/settings', { prepMin: '60' })).status, 200);
  assert.strictEqual((await s.req('GET', '/api/info')).data.slots[0].value, '2026-12-07T18:00');
});

test('статусы, чёрный список и цифры', async t => {
  const s = await start(t);
  await s.login();
  const total = (await s.honey()).price * 2;
  await s.req('POST', '/api/order', await s.body({ total }));
  await s.req('POST', '/api/order', await s.body({ total, phone: '80291112233' }));
  let stats = (await s.req('GET', '/api/admin/stats?period=day')).data;
  assert.deepStrictEqual([stats.orders, stats.revenue, stats.average, stats.top[0].qty], [2, total * 2, total, 4]);

  await s.req('POST', '/api/admin/orders/1/status', { status: 'noshow' });
  assert.strictEqual((await s.req('POST', '/api/order', await s.body({ total }))).status, 403);
  await s.req('POST', '/api/admin/orders/1/status', { status: 'new' });
  assert.strictEqual((await s.req('POST', '/api/order', await s.body({ total }))).status, 200);
  stats = (await s.req('GET', '/api/admin/stats?period=month')).data;
  assert.strictEqual(stats.orders, 3);
});

test('лимит на одно время соблюдается', async t => {
  const s = await start(t);
  await s.login();
  await s.req('PUT', '/api/admin/settings', { slotLimit: 1 });
  const total = (await s.honey()).price * 2;
  const same = await s.body({ total });
  assert.strictEqual((await s.req('POST', '/api/order', same)).status, 200);
  const second = await s.req('POST', '/api/order', { ...same, key: 'другой', phone: '+375 33 111-22-33' });
  assert.deepStrictEqual([second.status, second.data.code], [422, 'time']);
});

test('Telegram: если не дошло, отправляется повторно и только один раз', async t => {
  let down = true;
  const sent = [];
  const fake = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => raw += c);
    req.on('end', () => {
      if (!down) sent.push(JSON.parse(raw));
      res.end(JSON.stringify(down ? { ok: false, description: 'Bad Gateway' } : { ok: true }));
    });
  });
  await new Promise(r => fake.listen(0, '127.0.0.1', r));
  t.after(() => fake.close());
  const s = await start(t, { token: 'тест', chatId: '-100500', telegramApi: `http://127.0.0.1:${fake.address().port}` });

  const total = (await s.honey()).price * 2;
  const r = await s.req('POST', '/api/order', await s.body({ total, comment: 'без лука' }));
  assert.strictEqual(r.data.delivery, 'queued');
  down = false;
  await s.app.notifier.pump();
  assert.strictEqual(sent.length, 0, 'ждёт паузу перед повтором');
  s.clock.now = at('2026-12-07T17:01:00');
  await Promise.all([s.app.notifier.pump(), s.app.notifier.pump()]);
  assert.strictEqual(sent.length, 1);
  assert.match(sent[0].text, /Самовывоз M-001[\s\S]*\+375 29 000-00-00[\s\S]*без лука/);
  assert.strictEqual(sent[0].chat_id, '-100500');
});

test('чужие файлы не отдаются, старые данные стираются, копия базы создаётся', async t => {
  const s = await start(t);
  for (const url of ['/.env', '/..%2f.env', '/..%5c..%5cpackage.json', '/data/mad.db', '/uploads/..%2fmad.db', '/admin/.html', '/admin.js', '/js/admin.js', '/api/login']) {
    assert.strictEqual((await s.req('GET', url)).status, 404, url);
  }
  for (const url of ['/', '/menu', '/privacy', '/js/app.js', '/healthz']) {
    assert.strictEqual((await s.req('GET', url)).status, 200, url);
  }
  assert.ok(fs.existsSync(path.join(s.dataDir, 'backups', 'mad-2026-12-07.db')));

  const total = (await s.honey()).price * 2;
  await s.req('POST', '/api/order', await s.body({ total }));
  require('../src/maintenance.js').maintain(s.app.db, s.dataDir, at('2027-06-01T12:00:00'), { error: assert.fail });
  assert.deepStrictEqual({ ...s.app.db.prepare('SELECT name, phone, total FROM orders').get() }, { name: '—', phone: '', total });
});

test('админку не найти: /admin ведёт на главную, как любой чужой адрес', async t => {
  const s = await start(t);
  for (const url of ['/admin', '/admin/', '/login', '/' + '0'.repeat(24) + '/']) {
    const r = await s.req('GET', url);
    assert.deepStrictEqual([r.status, r.headers.get('location')], [302, '/'], url);
  }
  const old = s.app.db.settings().adminPath;
  assert.ok(!JSON.stringify((await s.req('GET', '/api/info')).data).includes(old));
  const page = await s.req('GET', `/${old}/`);
  assert.deepStrictEqual([page.status, page.headers.get('x-robots-tag')], [200, 'noindex, nofollow']);
  await s.login();
  assert.ok(!JSON.stringify((await s.req('GET', '/api/admin/state')).data).includes(old));
  const fresh = (await s.req('POST', '/api/admin/link', {})).data.path;
  assert.strictEqual((await s.req('GET', `/${old}/`)).status, 302);
  assert.strictEqual((await s.req('GET', `/${fresh}/`)).status, 200);
});

test('вход требует код из Telegram, код нельзя перебрать', async t => {
  const sent = [];
  const fake = http.createServer((q, r) => { let raw = ''; q.on('data', c => raw += c); q.on('end', () => { sent.push(JSON.parse(raw).text); r.end('{"ok":true}'); }); });
  await new Promise(r => fake.listen(0, '127.0.0.1', r));
  t.after(() => fake.close());
  const s = await start(t, { token: 'тест', chatId: '-100500', telegramApi: `http://127.0.0.1:${fake.address().port}` });
  const ask = async () => (await s.req('POST', '/api/admin/login', { login: 'admin', password: s.password() }));
  const codeOf = () => sent.at(-1).match(/Код: (\d{6})/)[1];

  const first = await ask();
  assert.deepStrictEqual([Object.keys(first.data), first.headers.get('set-cookie')], [['ticket'], null]);
  const right = codeOf(), wrong = right === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i++) assert.strictEqual((await s.req('POST', '/api/admin/code', { ticket: first.data.ticket, code: wrong })).status, 422);
  assert.strictEqual((await s.req('POST', '/api/admin/code', { ticket: first.data.ticket, code: right })).status, 410);

  const second = await ask();
  const done = await s.req('POST', '/api/admin/code', { ticket: second.data.ticket, code: codeOf() });
  assert.strictEqual(done.status, 200);
  assert.ok(done.headers.get('set-cookie'));
  assert.strictEqual((await s.req('POST', '/api/admin/code', { ticket: second.data.ticket, code: codeOf() })).status, 410, 'код одноразовый');

  const third = await ask();
  s.clock.now = at('2026-12-07T17:06:00');
  assert.strictEqual((await s.req('POST', '/api/admin/code', { ticket: third.data.ticket, code: codeOf() })).status, 410, 'код устарел');
});

test('сотрудник: заказы и стоп можно, остальное нельзя; удалённый сразу теряет доступ', async t => {
  const s = await start(t);
  await s.login();
  const { data } = await s.req('POST', '/api/admin/users', { login: 'anna', name: 'Анна', role: 'staff' });
  const owner = { ...s.session };
  const enter = await s.req('POST', '/api/admin/login', { login: 'anna', password: data.password });
  s.session.cookie = enter.headers.get('set-cookie').split(';')[0];
  s.session.csrf = enter.data.csrf;
  assert.strictEqual(enter.data.role, 'staff');

  for (const [m, u, b] of [['GET', 'state'], ['GET', 'orders'], ['POST', 'items/honey/stop', { mode: 'tomorrow' }], ['POST', 'busy', { minutes: 30 }]]) {
    assert.strictEqual((await s.req(m, '/api/admin/' + u, b)).status, 200, u);
  }
  for (const [m, u, b] of [['GET', 'users'], ['GET', 'stats?period=day'], ['GET', 'blacklist'], ['GET', 'chats'], ['PUT', 'settings', {}], ['POST', 'users', { login: 'hack', name: 'x', role: 'owner' }],
    ['POST', 'users/admin/reset', {}], ['DELETE', 'users/admin', {}], ['DELETE', 'items/honey', {}], ['PUT', 'items/honey', {}], ['POST', 'items', {}], ['POST', 'items/honey/move', { dir: 1 }],
    ['POST', 'link', {}], ['POST', 'chat', { id: '-1005001' }], ['POST', 'upload', {}]]) {
    assert.strictEqual((await s.req(m, '/api/admin/' + u, b)).status, 403, m + ' ' + u);
  }
  const anna = { ...s.session };
  Object.assign(s.session, owner);
  assert.strictEqual((await s.req('DELETE', '/api/admin/users/admin', {})).status, 422);
  await s.req('DELETE', '/api/admin/users/anna', {});
  Object.assign(s.session, anna);
  assert.strictEqual((await s.req('GET', '/api/admin/state')).status, 401);
});

test('файлы сжимаются и не скачиваются повторно', async t => {
  const s = await start(t);
  const css = await s.req('GET', '/css/style.css');
  assert.strictEqual(css.headers.get('content-encoding'), 'gzip');
  assert.match(css.data, /--orange/);
  const etag = css.headers.get('etag');
  assert.strictEqual((await s.req('GET', '/css/style.css', undefined, { 'If-None-Match': 'W/' + etag })).status, 304);
  assert.strictEqual((await s.req('GET', '/css/style.css', undefined, { 'If-None-Match': '"старый"'.length + '' })).status, 200);
  const img = await s.req('GET', '/img/sliders.webp');
  assert.deepStrictEqual([img.headers.get('content-encoding'), img.headers.get('cache-control')], [null, 'public, max-age=86400']);
});
