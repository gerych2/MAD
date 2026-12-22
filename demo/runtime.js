// Демо без сервера: подменяет запросы сайта и админки, всё хранит в этом браузере.
// SEED и lib (расписание, проверки, текст заказа из настоящего кода) подставляет scripts/build-demo.js.
const { schedule, orders: ordersLib, admin: adminLib, util } = lib;
const { HttpError, clean, phoneNorm, businessDay, toLocal, dayOf, stamp } = util;
const BASE = document.currentScript.src.replace(/demo\.js.*$/, '');
const KEY = 'mad-demo-1';
const IS_ADMIN = document.currentScript.dataset.admin === '1';
const id = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), b => b.toString(16).padStart(2, '0')).join('');
const flat = s => s.menu.flatMap(c => c.items);

// ---------- состояние ----------
function sampleOrders(menu) {
  const all = menu.flatMap(c => c.items.map(i => ({ ...i, cat: c.id })));
  const food = all.filter(i => ['burgers', 'sliders', 'tacos', 'sandwiches'].includes(i.cat)), extra = all.filter(i => i.suggest);
  const today = Math.floor(toLocal(new Date()) / 864e5) * 864e5;
  const names = ['Аня', 'Максим', 'Катя', 'Дима', 'Оля', 'Паша'];
  const list = [];
  for (let n = 0; n < 26; n++) {
    const pick = [food[(n * n) % 7 % food.length], extra[n % extra.length]];
    const lines = pick.map((i, k) => {
      const v = i.variants[0];
      return { title: i.name + (v ? ` (${v.label})` : ''), qty: k ? 1 : 1 + n % 2, price: v ? v.price : i.price };
    });
    const pickup = stamp(today - (1 + n % 9) * 864e5 + (17 * 60 + (n * 45) % 330) * 6e4);
    list.push({ pickup, day: pickup.slice(0, 10), name: names[n % 6], phone: '37529' + String(1000000 + n), comment: '', lines, status: n % 9 === 8 ? 'cancelled' : 'done' });
  }
  return list.sort((a, b) => a.pickup.localeCompare(b.pickup))
    .map((o, n) => ({ ...o, id: n + 1, total: o.lines.reduce((s, l) => s + l.qty * l.price, 0) }));
}
function fresh() {
  const menu = structuredClone(SEED.menu);
  const photo = p => (p ? BASE + p.replace(/^\//, '') : '');
  menu.forEach(c => c.items.forEach(i => { i.photo = photo(i.photo); i.stopUntil = 0; }));
  return { menu, settings: structuredClone(SEED.settings), orders: sampleOrders(menu), blacklist: [],
    users: [{ login: 'admin', name: 'Владелец', role: 'owner', devices: 1 }, { login: 'anna', name: 'Анна, бар', role: 'staff', devices: 1 }] };
}
let memory = null;
function load() {
  try { return JSON.parse(localStorage.getItem(KEY)) || memory || fresh(); } catch { return memory || fresh(); }
}
function save(s) {
  memory = s;
  try { localStorage.setItem(KEY, JSON.stringify(s)); }
  catch (e) { if (e.name === 'QuotaExceededError') throw new HttpError(413, 'В демо больше не помещается фото. Нажми «Сбросить» вверху'); }
}

const counts = s => s.orders.reduce((o, x) => { if (x.status !== 'cancelled') o[x.pickup] = (o[x.pickup] || 0) + 1; return o; }, {});
const withStop = (i, now) => ({ ...i, stopped: i.stopUntil > now });
const settingsDb = s => ({ saveSettings: patch => Object.assign(s.settings, patch) });
const fail = (status, text, code) => { throw new HttpError(status, text, code); };

// ---------- гость ----------
function info(s, now) {
  const st = s.settings;
  return { ...st, message: st.accepting ? '' : st.stopMessage || 'Сейчас не принимаем заказы', status: schedule.status(now, st),
    busy: schedule.busyMinutes(now, st), slots: schedule.slots(now, st, counts(s)) };
}
function order(s, b, now) {
  const st = s.settings, name = clean(b.name, 40), phone = phoneNorm(b.phone);
  if (name.length < 2) fail(422, 'Напиши, как тебя зовут');
  if (!phone) fail(422, 'Проверь номер: +375 29 123-45-67');
  if (!st.accepting) fail(422, st.stopMessage || 'Сейчас не принимаем заказы', 'closed');
  if (s.blacklist.some(x => x.phone === phone)) fail(403, 'С этого номера заказ на сайте недоступен. Позвони нам');
  if (!schedule.slots(now, st, counts(s)).some(x => x.value === b.time)) fail(422, 'Это время уже заняли, выбери другое', 'time');
  const visible = s.menu.filter(c => !c.hidden).flatMap(c => c.items).filter(i => !i.hidden);
  const lines = b.items.map(r => {
    const i = visible.find(x => x.id === r.id);
    const v = i && i.variants.find(x => x.id === r.variant);
    if (!i || (i.variants.length && !v)) fail(422, 'Меню обновилось, проверь корзину', 'menu');
    if (i.stopUntil > now) fail(422, `«${i.name}» закончилось`, 'menu');
    return { title: i.name + (v ? ` (${v.label})` : ''), qty: r.qty, price: v ? v.price : i.price };
  });
  const total = lines.reduce((n, l) => n + l.qty * l.price, 0);
  if (total !== b.total) fail(422, 'Цены обновились, проверь сумму и отправь ещё раз', 'menu');
  const o = { id: Math.max(0, ...s.orders.map(x => x.id)) + 1, pickup: b.time, day: businessDay(Date.parse(b.time + 'Z')),
    name, phone, comment: clean(b.comment, 300), lines, total, status: 'new' };
  s.orders.push(o);
  setTimeout(() => preview(ordersLib.orderText(o)), 80);
  return { code: ordersLib.code(o.id), time: ordersLib.when(o.pickup), total, delivery: 'sent' };
}
function preview(text) {
  const box = document.querySelector('[data-success]');
  if (!box) return;
  const card = document.createElement('div');
  card.className = 'demo-tg';
  card.innerHTML = '<b>Такое сообщение бот присылает в группу бара:</b><pre></pre><a href="admin/#orders">Посмотреть заказ в админке →</a>';
  card.querySelector('pre').textContent = text;
  box.append(card);
}

// ---------- админка ----------
const price = v => {
  const n = Number(String(v ?? '').replace(',', '.'));
  if (!Number.isFinite(n) || n <= 0 || n > 10000) fail(422, 'Цена должна быть больше нуля');
  return Math.round(n * 100);
};
function itemData(s, b, old) {
  const name = clean(b.name, 80);
  if (!name) fail(422, 'Напиши название блюда');
  const variants = (b.variants || []).map(v => {
    if (!clean(v.label, 60)) fail(422, 'У каждого варианта должно быть название');
    return { id: v.id || id(), label: clean(v.label, 60), price: price(v.price) };
  });
  return { ...old, category: b.category, name, weight: clean(b.weight, 30), desc: clean(b.desc, 300), kbju: clean(b.kbju, 120), photo: b.photo || '',
    variants, price: variants.length ? null : price(b.price), hot: !!b.hot, suggest: !!b.suggest, hidden: !!b.hidden };
}
function catData(b) {
  const title = clean(b.title, 60);
  if (!title) fail(422, 'Напиши название категории');
  return { title, note: clean(b.note, 80), compact: !!b.compact, hidden: !!b.hidden };
}
function shift(list, key, dir) {
  const i = list.findIndex(x => x.id === key), j = i + dir;
  if (i >= 0 && j >= 0 && j < list.length) [list[i], list[j]] = [list[j], list[i]];
}
function stats(s, period, now) {
  const to = businessDay(toLocal(now)), from = dayOf(Date.parse(to) - ({ day: 1, week: 7, month: 30 }[period] - 1) * 864e5);
  const range = s.orders.filter(o => o.day >= from && o.day <= to), good = range.filter(o => ['new', 'done'].includes(o.status));
  const revenue = good.reduce((n, o) => n + o.total, 0), top = {}, hours = {};
  good.forEach(o => {
    hours[o.pickup.slice(11, 13)] = (hours[o.pickup.slice(11, 13)] || 0) + 1;
    o.lines.forEach(l => { top[l.title] = (top[l.title] || 0) + l.qty; });
  });
  return { orders: good.length, revenue, average: good.length ? Math.round(revenue / good.length) : 0, lost: range.length - good.length,
    top: Object.entries(top).map(([title, qty]) => ({ title, qty })).sort((a, b) => b.qty - a.qty).slice(0, 7),
    hours: Object.entries(hours).map(([hour, n]) => ({ hour, n })).sort((a, b) => (+a.hour + 18) % 24 - (+b.hour + 18) % 24) };
}
function ban(s, value, note) {
  const phone = phoneNorm(value);
  if (!phone) fail(422, 'Номер в формате +375 29 123-45-67');
  s.blacklist = [{ phone, note: clean(note, 120) }, ...s.blacklist.filter(x => x.phone !== phone)];
}
const password = () => 'demo-' + id();

function adminApi(s, method, path, query, b, now) {
  const [what, key, action] = path.split('/'), route = `${method} ${what}`, today = businessDay(toLocal(now));
  const item = flat(s).find(i => i.id === key), cat = s.menu.find(c => c.id === key);
  switch (route) {
    case 'GET me': case 'POST login': return { csrf: 'demo', login: 'admin', name: 'Владелец', role: 'owner' };
    case 'GET state': return { settings: s.settings, busyNow: schedule.busyMinutes(now, s.settings), today, telegram: { token: true, chat: true, fixedChat: false, failed: 0 } };
    case 'GET menu': return s.menu.map(c => ({ ...c, items: c.items.map(i => withStop(i, now)) }));
    case 'GET orders': {
      const d = query.get('day') || today;
      return s.orders.filter(o => (d === today ? o.day >= d : o.day === d)).sort((a, x) => a.pickup.localeCompare(x.pickup))
        .map(o => ({ ...o, code: ordersLib.code(o.id), notified: true, banned: s.blacklist.some(x => x.phone === o.phone) }));
    }
    case 'GET stats': return stats(s, query.get('period'), now);
    case 'GET blacklist': return s.blacklist;
    case 'GET users': return s.users;
    case 'GET chats': return [{ id: '-100500', title: 'MAD заказы (пример)' }];
    case 'POST chat': case 'POST test': case 'POST logout': return {};
    case 'PUT settings': adminLib.saveSettings(settingsDb(s), b); return {};
    case 'POST stop': adminLib.setStop(settingsDb(s), b); return {};
    case 'POST busy': adminLib.setBusy(settingsDb(s), b, now); return {};
    case 'POST orders': {
      const o = s.orders.find(x => x.id === +key), note = 'не забрал заказ ' + ordersLib.code(o.id);
      if (b.status === 'noshow') ban(s, o.phone, note);
      else if (o.status === 'noshow') s.blacklist = s.blacklist.filter(x => x.phone !== o.phone || x.note !== note);
      o.status = b.status;
      return {};
    }
    case 'POST blacklist': ban(s, b.phone, b.note); return {};
    case 'DELETE blacklist': s.blacklist = s.blacklist.filter(x => x.phone !== key); return {};
    case 'POST categories':
      if (action === 'move') shift(s.menu, key, b.dir); else s.menu.push({ id: 'c' + id(), ...catData(b), items: [] });
      return {};
    case 'PUT categories': Object.assign(cat, catData(b)); return {};
    case 'DELETE categories':
      if (cat.items.length) fail(409, 'Сначала удали или перенеси блюда из этой категории');
      s.menu = s.menu.filter(c => c !== cat);
      return {};
    case 'POST items':
      if (action === 'move') shift(s.menu.find(c => c.items.includes(item)).items, key, b.dir);
      else if (action === 'stop') {
        const local = toLocal(now), six = Math.floor(local / 864e5) * 864e5 + 6 * 3600e3;
        item.stopUntil = { none: 0, forever: 8.64e15, tomorrow: util.fromLocal(six <= local ? six + 864e5 : six).getTime() }[b.mode];
      } else s.menu.find(c => c.id === b.category).items.push(itemData(s, b, { id: 'i' + id(), stopUntil: 0 }));
      return {};
    case 'PUT items': {
      const next = itemData(s, b, item), from = s.menu.find(c => c.items.includes(item));
      if (from.id === next.category) from.items[from.items.indexOf(item)] = next;
      else { from.items = from.items.filter(i => i !== item); s.menu.find(c => c.id === next.category).items.push(next); }
      return {};
    }
    case 'DELETE items': s.menu.forEach(c => { c.items = c.items.filter(i => i !== item); }); return {};
    case 'POST users': {
      if (action === 'reset') return { login: key, password: password() };
      const login = String(b.login || '').trim().toLowerCase(), name = clean(b.name, 40);
      if (!/^[a-z0-9._-]{3,30}$/.test(login)) fail(422, 'Логин: от 3 латинских букв или цифр');
      if (!name) fail(422, 'Напиши имя');
      if (s.users.some(u => u.login === login)) fail(409, 'Такой логин уже есть');
      s.users.push({ login, name, role: b.role === 'owner' ? 'owner' : 'staff', devices: 0 });
      return { login, password: password() };
    }
    case 'DELETE users': s.users = s.users.filter(u => u.login !== key); return {};
    default: return fail(409, 'В демо это отключено');
  }
}

// ---------- подмена запросов ----------
const realFetch = window.fetch.bind(window);
const asDataUrl = blob => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = no; r.readAsDataURL(blob); });
window.fetch = async (url, options = {}) => {
  const m = /(?:^|\/)api\/([^?]*)\??(.*)$/.exec(String(url));
  if (!m) return realFetch(url, options);
  const method = options.method || 'GET', now = new Date();
  let status = 200, data;
  try {
    const s = load();
    if (method === 'POST' && m[1] === 'upload') data = { photo: await asDataUrl(options.body) };
    else {
      const body = options.body ? JSON.parse(options.body) : {};
      if (IS_ADMIN) data = adminApi(s, method, m[1], new URLSearchParams(m[2]), body, now);
      else if (m[1] === 'menu') data = s.menu.filter(c => !c.hidden).map(c => ({ ...c, items: c.items.filter(i => !i.hidden).map(i => withStop(i, now)) })).filter(c => c.items.length);
      else if (m[1] === 'info') data = info(s, now);
      else if (m[1] === 'order') data = order(s, body, now);
      else fail(404, 'Не найдено');
      save(s);
    }
  } catch (e) {
    if (!(e instanceof HttpError)) console.error(e);
    status = e.status || 500;
    data = { error: e instanceof HttpError ? e.message : 'В демо что-то сломалось. Нажми «Сбросить» вверху', code: e.code };
  }
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
};

// ---------- полоска сверху ----------
document.addEventListener('DOMContentLoaded', () => {
  const bar = document.createElement('div');
  bar.className = 'demo-bar';
  bar.innerHTML = IS_ADMIN
    ? '<span><b>Демо админки.</b> Данные вымышлены, в рабочей вход по паролю и коду.</span><a href="../">← Сайт</a><button type="button">Сбросить</button>'
    : '<span><b>Демо.</b> Заказы никуда не уходят и остаются в этом браузере.</span><a href="admin/">Админка →</a>';
  document.body.prepend(bar);
  bar.querySelector('button')?.addEventListener('click', () => { try { localStorage.removeItem(KEY); } catch { /* приватный режим */ } location.reload(); });
});
