(() => {
const defs = { './menu.js': module => { module.exports = {}; },
'./util.js': (module, require) => {
'use strict';
// Общие мелочи. Время всегда минское: UTC+3, без переходов на летнее.
const OFFSET = 3 * 3600e3;

class HttpError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
}

const toLocal = date => date.getTime() + OFFSET;                 // читать через toISOString()
const fromLocal = ms => new Date(ms - OFFSET);
const stamp = ms => new Date(ms).toISOString().slice(0, 16);     // 2026-12-22T18:30
const dayOf = ms => new Date(ms).toISOString().slice(0, 10);
// «рабочий день» кончается в 06:00 — ночные заказы относятся к вчерашней смене
const businessDay = localMs => dayOf(localMs - 6 * 3600e3);

const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim().slice(0, max);

function phoneNorm(value) {
  let d = String(value ?? '').replace(/\D/g, '');
  if (/^80(25|29|33|44)\d{7}$/.test(d)) d = '375' + d.slice(2);
  return /^375(25|29|33|44)\d{7}$/.test(d) ? d : null;
}
const phonePretty = d => `+${d.slice(0, 3)} ${d.slice(3, 5)} ${d.slice(5, 8)}-${d.slice(8, 10)}-${d.slice(10)}`;
const money = kop => (kop / 100).toFixed(2).replace('.', ',').replace(/,00$/, '');

function int(value, min, max, what) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(422, `${what}: число от ${min} до ${max}`);
  return n;
}

module.exports = { HttpError, OFFSET, toLocal, fromLocal, stamp, dayOf, businessDay, clean, phoneNorm, phonePretty, money, int };

},
'./schedule.js': (module, require) => {
'use strict';
// Когда можно забрать заказ. Всё берётся из настроек админки.
// Смена принадлежит дню, в который началась: пятница 13:00–02:00 захватывает ночь субботы.
const { toLocal, stamp, dayOf } = require('./util.js');

const MIN = 6e4, DAY = 864e5;
const HORIZON = 24 * 3600e3;   // заказать можно не дальше чем на сутки вперёд
const WEEKDAYS = ['в воскресенье', 'в понедельник', 'во вторник', 'в среду', 'в четверг', 'в пятницу', 'в субботу'];

const minutes = hm => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
const hhmm = ms => new Date(ms).toISOString().slice(11, 16);

function intervals(midnight, s) {
  const date = dayOf(midnight), dow = new Date(midnight).getUTCDay();
  if (s.closed.some(c => c.date === date)) return [];
  return (s.week[dow] || []).map(({ from, to }) => {
    const a = minutes(from);
    let b = minutes(to);
    if (b <= a) b += 1440;
    return { midnight, date, dow, from: a, start: midnight + a * MIN, end: midnight + b * MIN };
  });
}

function blocked(t, iv, blocks) {
  const rel = (t - iv.midnight) / MIN;
  return blocks.some(b => {
    if (b.date ? b.date !== iv.date : !b.days.includes(iv.dow)) return false;
    let a = minutes(b.from), z = minutes(b.to);
    if (z <= a) z += 1440;
    if (a < iv.from && z <= iv.from) { a += 1440; z += 1440; }   // часы после полуночи
    return rel >= a && rel < z;
  });
}

const busyMinutes = (now, s) => (s.busy.until > now.getTime() ? s.busy.minutes : 0);
const midnightOf = local => Math.floor(local / DAY) * DAY;

// counts: { '2026-12-22T18:00': 3 } — уже принятые заказы на это время
function slots(now, s, counts = {}) {
  if (!s.accepting) return [];
  const t = toLocal(now), lead = (s.prepMin + busyMinutes(now, s)) * MIN, step = s.step * MIN;
  const today = dayOf(t), out = new Map();
  for (let i = -1; i <= 1; i++) {
    for (const iv of intervals(midnightOf(t) + i * DAY, s)) {
      const first = Math.ceil(Math.max(iv.start + lead, t + lead) / step) * step;
      for (let x = first; x <= iv.end - s.lastOrderMin * MIN; x += step) {
        if (x - t > HORIZON || blocked(x, iv, s.blocks)) continue;
        const value = stamp(x);
        if (s.slotLimit && (counts[value] || 0) >= s.slotLimit) continue;
        out.set(value, { value, label: (dayOf(x) === today ? 'сегодня ' : 'завтра ') + hhmm(x) });
      }
    }
  }
  return [...out.values()].sort((a, b) => a.value.localeCompare(b.value));
}

function status(now, s) {
  const t = toLocal(now), base = midnightOf(t);
  for (let i = -1; i <= 7; i++) {
    for (const iv of intervals(base + i * DAY, s).sort((a, b) => a.start - b.start)) {
      if (t >= iv.start && t < iv.end) return { open: true, text: 'Самовывоз до ' + hhmm(iv.end) };
      if (t < iv.start) {
        const days = (midnightOf(iv.start) - base) / DAY;
        const when = days === 0 ? '' : days === 1 ? 'завтра ' : WEEKDAYS[new Date(iv.start).getUTCDay()] + ' ';
        return { open: false, text: `Закрыто · откроемся ${when}в ${hhmm(iv.start)}` };
      }
    }
  }
  return { open: false, text: 'Сейчас закрыто' };
}

module.exports = { slots, status, busyMinutes };

},
'./orders.js': (module, require) => {
'use strict';
const { slots } = require('./schedule.js');
const { HttpError, clean, phoneNorm, phonePretty, money, businessDay, toLocal, stamp } = require('./util.js');

const MAX_ACTIVE_PER_PHONE = 3;

function slotCounts(db, now) {
  const from = stamp(toLocal(now) - 864e5);
  const out = {};
  for (const r of db.prepare("SELECT pickup, COUNT(*) n FROM orders WHERE pickup>=? AND status!='cancelled' GROUP BY pickup").all(from)) {
    out[r.pickup] = r.n;
  }
  return out;
}

const view = (db, id) => {
  const o = db.prepare('SELECT * FROM orders WHERE id=?').get(id);
  o.lines = db.prepare('SELECT title, qty, price FROM order_lines WHERE order_id=?').all(id);
  return o;
};

// Заказ создаётся одной транзакцией. Всё, что прислал браузер, проверяется заново.
function createOrder(db, body, now) {
  return db.tx(() => {
    const idem = clean(body.key, 64) || null;
    const name = clean(body.name, 40);
    const phone = phoneNorm(body.phone);
    const comment = clean(body.comment, 300);
    if (name.length < 2) throw new HttpError(422, 'Напиши, как тебя зовут');
    if (!phone) throw new HttpError(422, 'Проверь номер: +375 29 123-45-67');

    // повторная отправка того же заказа (плохая связь) — отдаём уже принятый
    if (idem) {
      const same = db.prepare('SELECT id, phone FROM orders WHERE idem=?').get(idem);
      if (same) {
        if (same.phone !== phone) throw new HttpError(409, 'Обнови страницу и попробуй ещё раз');
        return { order: view(db, same.id), repeat: true };
      }
    }
    if (body.consent !== true) throw new HttpError(422, 'Нужно согласие на обработку данных');

    const s = db.settings();
    if (!s.accepting) throw new HttpError(422, s.stopMessage || 'Сейчас не принимаем заказы', 'closed');
    if (db.prepare('SELECT 1 FROM blacklist WHERE phone=?').get(phone)) {
      throw new HttpError(403, 'С этого номера заказ на сайте недоступен. Позвони нам');
    }
    const active = db.prepare("SELECT COUNT(*) n FROM orders WHERE phone=? AND status='new' AND pickup>=?")
      .get(phone, stamp(toLocal(now) - 3 * 3600e3)).n;
    if (active >= MAX_ACTIVE_PER_PHONE) throw new HttpError(429, 'У тебя уже есть несколько активных заказов. Позвони нам');

    const slot = slots(now, s, slotCounts(db, now)).find(x => x.value === body.time);
    if (!slot) throw new HttpError(422, 'Это время уже заняли, выбери другое', 'time');

    if (!Array.isArray(body.items) || !body.items.length) throw new HttpError(422, 'Корзина пустая');
    if (body.items.length > 40) throw new HttpError(422, 'Слишком большой заказ, позвони нам');

    const find = db.prepare(`SELECT i.* FROM items i JOIN categories c ON c.id=i.category_id
      WHERE i.id=? AND i.hidden=0 AND c.hidden=0`);
    const lines = [];
    let total = 0;
    for (const row of body.items) {
      const qty = Number(row && row.qty);
      const item = find.get(String(row && row.id));
      if (!item || !Number.isInteger(qty) || qty < 1 || qty > 20) throw new HttpError(422, 'Меню обновилось, проверь корзину', 'menu');
      if (item.stop_until > now.getTime()) throw new HttpError(422, `«${item.name}» закончилось`, 'menu');
      const variants = JSON.parse(item.variants);
      const variant = variants.length ? variants.find(v => v.id === row.variant) : null;
      if (variants.length && !variant) throw new HttpError(422, 'Меню обновилось, проверь корзину', 'menu');
      const price = variant ? variant.price : item.price;
      total += price * qty;
      lines.push({ id: item.id, title: item.name + (variant ? ` (${variant.label})` : ''), qty, price });
    }
    // гость должен платить ровно ту сумму, которую видел
    if (body.total !== total) throw new HttpError(422, 'Цены обновились, проверь сумму и отправь ещё раз', 'menu');

    const id = Number(db.prepare(`INSERT INTO orders (idem,created_at,pickup,day,name,phone,comment,total)
      VALUES (?,?,?,?,?,?,?,?)`).run(idem, now.getTime(), slot.value, businessDay(Date.parse(slot.value + 'Z')), name, phone, comment, total).lastInsertRowid);
    const add = db.prepare('INSERT INTO order_lines (order_id,item_id,title,qty,price) VALUES (?,?,?,?,?)');
    for (const l of lines) add.run(id, l.id, l.title, l.qty, l.price);
    db.prepare('INSERT INTO outbox (order_id,next_at) VALUES (?,?)').run(id, now.getTime());
    return { order: view(db, id), repeat: false };
  });
}

const code = id => 'M-' + String(id).padStart(3, '0');
const when = pickup => `${pickup.slice(11)} (${pickup.slice(8, 10)}.${pickup.slice(5, 7)})`;

function orderText(o) {
  return [
    `🔔 Самовывоз ${code(o.id)}`,
    `⏰ Забрать: ${when(o.pickup)}`,
    `👤 ${o.name}, ${phonePretty(o.phone)}`,
    '',
    ...o.lines.map(l => `${l.qty} × ${l.title} — ${money(l.qty * l.price)}`),
    '',
    `Итого: ${money(o.total)} BYN, оплата на месте`,
    o.comment ? `💬 ${o.comment}` : ''
  ].join('\n').trim();
}

module.exports = { createOrder, orderText, slotCounts, code, when };

},
'./admin.js': (module, require) => {
'use strict';
// Действия админки: заказы, стоп, расписание, настройки, чёрный список, аналитика.
const menu = require('./menu.js');
const { code } = require('./orders.js');
const { busyMinutes } = require('./schedule.js');
const { HttpError, clean, int, phoneNorm, businessDay, toLocal, dayOf } = require('./util.js');

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function time(v) { if (!TIME.test(v)) throw new HttpError(422, 'Время в формате ЧЧ:ММ'); return v; }
function date(v) {
  if (!DATE.test(v) || Number.isNaN(Date.parse(v)) || dayOf(Date.parse(v)) !== v) throw new HttpError(422, 'Неверная дата');
  return v;
}
function list(v, max, what) {
  if (!Array.isArray(v) || v.length > max) throw new HttpError(422, `${what}: не больше ${max}`);
  return v;
}

const FIELDS = {
  prepMin: v => int(v, 0, 240, 'Время на приготовление'),
  step: v => int(v, 5, 60, 'Шаг времени'),
  slotLimit: v => int(v, 0, 100, 'Лимит заказов'),
  lastOrderMin: v => int(v, 0, 180, 'Последний заказ до закрытия'),
  keepDays: v => int(v, 7, 1095, 'Срок хранения'),
  week: v => {
    if (!Array.isArray(v) || v.length !== 7) throw new HttpError(422, 'Нужны все 7 дней');
    return v.map(day => list(day, 4, 'Интервалы в день').map(i => ({ from: time(i.from), to: time(i.to) })));
  },
  closed: v => list(v, 200, 'Выходные').map(c => ({ date: date(c.date), note: clean(c.note, 80) })),
  blocks: v => list(v, 100, 'Запреты').map(b => {
    const day = b.date ? date(b.date) : '';
    const days = day ? [] : [...new Set(list(b.days, 7, 'Дни').map(d => int(d, 0, 6, 'День')))];
    if (!day && !days.length) throw new HttpError(422, 'В запрете выбери дни или дату');
    if (b.from === b.to) throw new HttpError(422, 'В запрете начало и конец совпадают');
    return { days, date: day, from: time(b.from), to: time(b.to) };
  }),
  phone: v => clean(v, 30),
  address: v => clean(v, 120),
  mapUrl: v => {
    const s = clean(v, 300);
    if (s && !/^https:\/\//.test(s)) throw new HttpError(422, 'Ссылка на карту должна начинаться с https://');
    return s;
  },
  operator: v => clean(v, 500),
  operatorEmail: v => clean(v, 100)
};

function saveSettings(db, body) {
  const patch = {};
  for (const [k, check] of Object.entries(FIELDS)) if (k in body) patch[k] = check(body[k]);
  db.saveSettings(patch);
}

function state(db, notifier, now) {
  const s = db.settings();
  const failed = db.prepare(`SELECT COUNT(*) n FROM outbox b JOIN orders o ON o.id=b.order_id
    WHERE b.sent_at IS NULL AND b.attempts>0 AND o.created_at>?`).get(now.getTime() - 864e5).n;
  const { chatId, adminPath, noCodeUntil, ...settings } = s;
  return {
    settings,
    busyNow: busyMinutes(now, s),
    today: businessDay(toLocal(now)),
    telegram: { token: notifier.hasToken(), chat: notifier.ready(), fixedChat: notifier.fixedChat(), chatId, failed }
  };
}

function setStop(db, body) {
  db.saveSettings({ accepting: body.accepting === true, stopMessage: clean(body.message, 120) });
}

// «Кухня загружена» сама выключается через 2 часа — чтобы не забыли
function setBusy(db, body, now) {
  const minutes = int(body.minutes, 0, 120, 'Минуты');
  db.saveSettings({ busy: { minutes, until: minutes ? now.getTime() + 2 * 3600e3 : 0 } });
}

function orders(db, day, now) {
  const today = businessDay(toLocal(now));
  const d = day ? date(day) : today;
  // на сегодняшней странице видны и заказы на следующие дни
  const rows = db.prepare(`SELECT o.*, b.sent_at, b.attempts, b.error FROM orders o LEFT JOIN outbox b ON b.order_id=o.id
    WHERE ${d === today ? 'o.day>=?' : 'o.day=?'} ORDER BY o.pickup, o.id LIMIT 500`).all(d);
  const lines = db.prepare('SELECT title, qty, price FROM order_lines WHERE order_id=?');
  const banned = new Set(db.prepare('SELECT phone FROM blacklist').all().map(r => r.phone));
  return rows.map(o => ({
    id: o.id, code: code(o.id), pickup: o.pickup, name: o.name, phone: o.phone, comment: o.comment,
    total: o.total, status: o.status, notified: !!o.sent_at, notifyError: o.sent_at ? '' : o.error,
    banned: banned.has(o.phone), lines: lines.all(o.id)
  }));
}

function ban(db, phone, note, now) {
  const p = phoneNorm(phone);
  if (!p) throw new HttpError(422, 'Номер в формате +375 29 123-45-67');
  db.prepare('INSERT INTO blacklist (phone,note,created_at) VALUES (?,?,?) ON CONFLICT(phone) DO UPDATE SET note=excluded.note')
    .run(p, clean(note, 120), now.getTime());
}

function setStatus(db, id, status, now) {
  if (!['new', 'done', 'cancelled', 'noshow'].includes(status)) throw new HttpError(422, 'Неизвестный статус');
  db.tx(() => {
    const o = db.prepare('SELECT phone, status FROM orders WHERE id=?').get(id);
    if (!o) throw new HttpError(404, 'Заказ не найден');
    db.prepare('UPDATE orders SET status=? WHERE id=?').run(status, id);
    if (status === 'noshow') ban(db, o.phone, 'не забрал заказ ' + code(id), now);
    // вернули отметку «не забрал» — значит ошиблись, номер разблокируем
    else if (o.status === 'noshow') db.prepare('DELETE FROM blacklist WHERE phone=? AND note=?').run(o.phone, 'не забрал заказ ' + code(id));
  });
}

const blacklist = db => db.prepare('SELECT phone, note FROM blacklist ORDER BY created_at DESC').all();
const unban = (db, phone) => { db.prepare('DELETE FROM blacklist WHERE phone=?').run(String(phone)); };

function stats(db, period, now) {
  const days = { day: 1, week: 7, month: 30 }[period];
  if (!days) throw new HttpError(422, 'Период: day, week или month');
  const to = businessDay(toLocal(now));
  const from = dayOf(Date.parse(to) - (days - 1) * 864e5);
  const where = "o.day BETWEEN ? AND ? AND o.status IN ('new','done')";
  const sum = db.prepare(`SELECT COUNT(*) orders, COALESCE(SUM(total),0) revenue FROM orders o WHERE ${where}`).get(from, to);
  const lost = db.prepare("SELECT COUNT(*) n FROM orders WHERE day BETWEEN ? AND ? AND status IN ('cancelled','noshow')").get(from, to).n;
  const top = db.prepare(`SELECT l.title, SUM(l.qty) qty, SUM(l.qty*l.price) revenue FROM order_lines l JOIN orders o ON o.id=l.order_id
    WHERE ${where} GROUP BY l.title ORDER BY qty DESC, revenue DESC LIMIT 7`).all(from, to);
  const hours = db.prepare(`SELECT substr(o.pickup,12,2) hour, COUNT(*) n FROM orders o WHERE ${where} GROUP BY hour ORDER BY hour`).all(from, to);
  // часы после полуночи — в конец дня
  hours.sort((a, b) => (Number(a.hour) + 18) % 24 - (Number(b.hour) + 18) % 24);
  return { ...sum, average: sum.orders ? Math.round(sum.revenue / sum.orders) : 0, lost, top, hours };
}

module.exports = { saveSettings, state, setStop, setBusy, orders, setStatus, ban, unban, blacklist, stats, menu };

} };
const cache = {};
const need = name => { if (!cache[name]) { const m = { exports: {} }; cache[name] = m; defs[name](m, need); } return cache[name].exports; };
const lib = { util: need('./util.js'), schedule: need('./schedule.js'), orders: need('./orders.js'), admin: need('./admin.js') };
const SEED = {"menu":[{"id":"burgers","title":"Бургеры","note":"на фирменной булке","compact":false,"hidden":false,"items":[{"id":"honey","category":"burgers","name":"My honey","weight":"320 г","desc":"Фирменная булка, смэш-бифштекс с луком и чеддером, салат, фирменный майонез, медовый соус барбекю","kbju":"285 ккал · Б 12,6 Ж 17 У 20,4","price":2900,"variants":[],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"tomyam","category":"burgers","name":"Бургер с креветками том ям","weight":"320 г","desc":"Фирменная булка, креветки в панко, салат, томат, чеддер, том ям майо, тобико красная","kbju":"218 ккал · Б 8,6 Ж 11,2 У 20,2","price":3000,"variants":[],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"cherry","category":"burgers","name":"Bourbon cherry","weight":"300/80 г","desc":"Фирменная булка, две смэш-котлеты с чеддером, фирменный майонез, салат, вишня конфи, сливочный соус на бурбоне, картофель пай","kbju":"211 ккал · Б 14,3 Ж 8,2 У 20,2","price":3500,"variants":[],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"south","category":"burgers","name":"Южный бургер с куриным бедром","weight":"380 г","desc":"Фирменная булка, бедро цыплёнка фри в йогуртовом маринаде, салат, маринованные огурцы, чеддер, фирменный бургер-соус","kbju":"246,7 ккал · Б 16 Ж 12,3 У 17,9","price":2800,"variants":[],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"double","category":"burgers","name":"Двойной смэшер с луковым мармеладом","weight":"300/80 г","desc":"Фирменная булка, две смэш-котлеты с чеддером, салат, томат, фирменный майонез, луковый мармелад и соус чеддер","kbju":"254,9 ккал · Б 15 Ж 13,3 У 17,9","price":3300,"variants":[],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0}]},{"id":"sliders","title":"3 слайдера","note":"три мини-бургера и соус на выбор","compact":false,"hidden":false,"items":[{"id":"s-bbq","category":"sliders","name":"Со щеками BBQ","weight":"300/80 г","desc":"Щёки, томлённые в BBQ, коул-слоу, маринованный огурец, красный лук, халапеньо","kbju":"246 ккал · Б 12,4 Ж 10,8 У 24,8","price":null,"variants":[{"id":"3e4229e59331","label":"с чеддер-соусом","price":2700},{"id":"228f29796637","label":"с пряным бургер-соусом","price":2700}],"photo":"/img/bbq.webp","hot":true,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"s-smash","category":"sliders","name":"Смэшеры","weight":"300/80 г","desc":"Смэш-котлеты из говядины, чеддер, маринованный огурец, салат, бургер-соус, томат, красный лук","kbju":"264 ккал · Б 13,8 Ж 14,6 У 19,3","price":null,"variants":[{"id":"afd3ac06a013","label":"с чеддер-соусом","price":2800},{"id":"999ba1cc9dee","label":"с пряным бургер-соусом","price":2800}],"photo":"/img/sliders.webp","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"s-okla","category":"sliders","name":"Oklahoma Onions","weight":"300/80 г","desc":"Лук, смэш-котлеты из говядины, чеддер, маринованный огурец","kbju":"252 ккал · Б 12,9 Ж 13,8 У 19,1","price":null,"variants":[{"id":"ba4d5c0b714e","label":"с чеддер-соусом","price":2800},{"id":"399bb289f0db","label":"с пряным бургер-соусом","price":2800}],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"s-teri","category":"sliders","name":"С курицей терияки","weight":"300/80 г","desc":"Филе цыплёнка в кляре, салат, маринованный огурец, домашний майонез, терияки, зелёный лук, кунжут","kbju":"237 ккал · Б 13,2 Ж 8,6 У 26,6","price":null,"variants":[{"id":"fd1ada4e1a45","label":"с чеддер-соусом","price":2600},{"id":"d1cd9990ea6a","label":"с пряным бургер-соусом","price":2600}],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"s-falafel","category":"sliders","name":"С фалафелем","weight":"300/80 г","desc":"Фалафель, огурец, листья салата, красный лук, авокадо-мэш, сальса","kbju":"288 ккал · Б 7,2 Ж 14,8 У 31,5","price":null,"variants":[{"id":"8cf6b0b12793","label":"с чеддер-соусом","price":2600},{"id":"5aef3e1d4e18","label":"с пряным бургер-соусом","price":2600}],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0}]},{"id":"tacos","title":"Тако и кесадильи","note":"","compact":false,"hidden":false,"items":[{"id":"t-smash","category":"tacos","name":"Смэш-тако с гуакамоле","weight":"260 г","desc":"Тортилья, смэш из говядины, чеддер, авокадо-мэш, красный лук, томат, чесночное масло, лайм, чили, зелень","kbju":"234 ккал · Б 16,5 Ж 12,1 У 14,8","price":2700,"variants":[],"photo":"/img/tacos.webp","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"t-shrimp","category":"tacos","name":"Тако с креветками","weight":"240 г","desc":"Тортилья, жареные креветки, свит-чили, авокадо, салат, кукуруза, свежий огурец, красный лук, лайм, чили, зелень","kbju":"178 ккал · Б 7,9 Ж 7,8 У 19,1","price":2700,"variants":[],"photo":"","hot":true,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"q-beef","category":"tacos","name":"Кесадилья с говядиной","weight":"260/40 г","desc":"Тортилья, томлённый с овощами говяжий фарш, чеддер, крем-чиз, чесночный йогурт","kbju":"230 ккал · Б 17,5 Ж 12,1 У 12,8","price":2400,"variants":[],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"q-chick","category":"tacos","name":"Кесадилья с курицей","weight":"280/40 г","desc":"Тортилья, цыплёнок, бекон-джем, моцарелла, маринованный огурец, кукуруза, томатный соус, чесночный йогурт","kbju":"254 ккал · Б 12,2 Ж 14,1 У 19,5","price":2400,"variants":[],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0}]},{"id":"sandwiches","title":"Сэндвичи","note":"на хлебе, который печём сами","compact":false,"hidden":false,"items":[{"id":"sw-kimchi","category":"sandwiches","name":"Сэндвич со щеками и кимчи","weight":"300 г","desc":"Хлеб, кимчи, говядина, красный лук, русский соус, мясной соус","kbju":"252 ккал · Б 11,4 Ж 12,6 У 22,8","price":2300,"variants":[],"photo":"","hot":true,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"sw-tuna","category":"sandwiches","name":"Сэндвич с тунцом","weight":"300 г","desc":"Хлеб хоккайдо, тунец, салат, огурец, майонез, зелёный лук, плавленый сыр","kbju":"221 ккал · Б 14,1 Ж 7,9 У 23,2","price":2100,"variants":[],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"sw-buffalo","category":"sandwiches","name":"Сэндвич с курицей буффало","weight":"260 г","desc":"Хлеб хоккайдо, курица в кляре, буффало-глазурь, коул-слоу, зелёный лук, домашний майонез, плавленый сыр","kbju":"250 ккал · Б 7,6 Ж 13,4 У 24,9","price":2100,"variants":[],"photo":"/img/sandwich.webp","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0}]},{"id":"starters","title":"Стартеры и салат","note":"","compact":false,"hidden":false,"items":[{"id":"salad","category":"starters","name":"Салат с креветками и авокадо","weight":"270 г","desc":"Креветки, авокадо-мэш, черри, салат, сливочный сыр, медово-горчичная заправка","kbju":"168 ккал · Б 6,4 Ж 13,5 У 5,2","price":2700,"variants":[],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"tartare","category":"starters","name":"Тартар из говядины с трюфельным майонезом","weight":"130/60/20 г","desc":"","kbju":"234 ккал · Б 12,8 Ж 14,9 У 12,1","price":2500,"variants":[],"photo":"/img/tartare.webp","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"shrimp","category":"starters","name":"Криспи-креветки со свит-чили","weight":"200/50/40 г","desc":"","kbju":"198 ккал · Б 16 Ж 8 У 14","price":3100,"variants":[],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"strips","category":"starters","name":"Стрипсы + соус","weight":"200/40 г","desc":"","kbju":"258 ккал · Б 16,2 Ж 13,1 У 18,8","price":1600,"variants":[],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"fries","category":"starters","name":"Фри с пармезаном + соус","weight":"150/40 г","desc":"","kbju":"286 / 272 ккал на картофель / батат","price":null,"variants":[{"id":"a42cc3d939b2","label":"картофель","price":1200},{"id":"826c8b7bcf05","label":"батат","price":1400}],"photo":"","hot":false,"suggest":true,"hidden":false,"stopped":false,"stopUntil":0}]},{"id":"sauces","title":"Соусы и допы","note":"по 50 г","compact":true,"hidden":false,"items":[{"id":"x-cheddar","category":"sauces","name":"Чеддер-соус","weight":"","desc":"","kbju":"","price":300,"variants":[],"photo":"","hot":false,"suggest":true,"hidden":false,"stopped":false,"stopUntil":0},{"id":"x-burger","category":"sauces","name":"Фирменный бургер-соус","weight":"","desc":"","kbju":"","price":300,"variants":[],"photo":"","hot":false,"suggest":true,"hidden":false,"stopped":false,"stopUntil":0},{"id":"x-salsa","category":"sauces","name":"Сальса","weight":"","desc":"","kbju":"","price":300,"variants":[],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"x-avo","category":"sauces","name":"Авокадо-мэш","weight":"","desc":"","kbju":"","price":400,"variants":[],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"x-yog","category":"sauces","name":"Чесночный йогурт","weight":"","desc":"","kbju":"","price":300,"variants":[],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"x-ketchup","category":"sauces","name":"Кетчуп","weight":"","desc":"","kbju":"","price":300,"variants":[],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"x-truffle","category":"sauces","name":"Трюфельный майонез","weight":"","desc":"","kbju":"","price":300,"variants":[],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"x-jal","category":"sauces","name":"Перец халапеньо","weight":"","desc":"","kbju":"","price":300,"variants":[],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0}]},{"id":"desserts","title":"Десерты","note":"","compact":false,"hidden":false,"items":[{"id":"churros","category":"desserts","name":"Чуррос с печёным кремом и морской солью","weight":"150/70 г","desc":"","kbju":"394 ккал · Б 4,2 Ж 21,6 У 45,7","price":1500,"variants":[],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0}]},{"id":"drinks","title":"Софты и моктейли","note":"без алкоголя","compact":true,"hidden":false,"items":[{"id":"m-mary","category":"drinks","name":"Virgin Mary","weight":"200 мл","desc":"","kbju":"","price":1500,"variants":[],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"m-jamaica","category":"drinks","name":"Агуа дэ Хамайка","weight":"250 мл","desc":"Кордиал гибискус, вишня, специи, тоник","kbju":"","price":1500,"variants":[],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"water","category":"drinks","name":"Aura","weight":"500 мл","desc":"","kbju":"","price":null,"variants":[{"id":"90175756e269","label":"газированная","price":400},{"id":"803ce15699b1","label":"негазированная","price":400}],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"pepsi","category":"drinks","name":"Pepsi","weight":"330 мл","desc":"","kbju":"","price":null,"variants":[{"id":"4f7bbb00de82","label":"обычная","price":500},{"id":"209d72201833","label":"Zero","price":500}],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"mirinda","category":"drinks","name":"Mirinda","weight":"330 мл","desc":"","kbju":"","price":500,"variants":[],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"7up","category":"drinks","name":"7UP","weight":"330 мл","desc":"","kbju":"","price":500,"variants":[],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"juice","category":"drinks","name":"Сок на выбор","weight":"250 мл","desc":"Вкус напишите в комментарии к заказу","kbju":"","price":500,"variants":[],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0}]},{"id":"coffee","title":"Кофе и чай","note":"","compact":true,"hidden":false,"items":[{"id":"espresso","category":"coffee","name":"Эспрессо","weight":"30 мл","desc":"","kbju":"","price":500,"variants":[],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"americano","category":"coffee","name":"Американо","weight":"160 мл","desc":"","kbju":"","price":500,"variants":[],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"cappuccino","category":"coffee","name":"Капучино","weight":"","desc":"","kbju":"","price":null,"variants":[{"id":"ecc83591bbfa","label":"200 мл","price":570},{"id":"c929b2595275","label":"300 мл","price":750}],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"latte","category":"coffee","name":"Латте","weight":"250 мл","desc":"","kbju":"","price":650,"variants":[],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"flat","category":"coffee","name":"Флэт уайт","weight":"200 мл","desc":"","kbju":"","price":700,"variants":[],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"altmilk","category":"coffee","name":"Альтернативное молоко к кофе","weight":"","desc":"","kbju":"","price":400,"variants":[],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"esp-tonic","category":"coffee","name":"Эспрессо-тоник","weight":"280 мл","desc":"","kbju":"","price":800,"variants":[],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"ice-latte","category":"coffee","name":"Айс латте","weight":"280 мл","desc":"","kbju":"","price":800,"variants":[],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"bumble","category":"coffee","name":"Бамбл","weight":"280 мл","desc":"","kbju":"","price":800,"variants":[],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"cherry-coffee","category":"coffee","name":"Вишнёвый кофе","weight":"280 мл","desc":"","kbju":"","price":800,"variants":[],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"tea-cherry","category":"coffee","name":"Чай пряный вишнёвый на гибискусе","weight":"300 мл","desc":"","kbju":"","price":800,"variants":[],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"tea-sea","category":"coffee","name":"Чай облепиха с имбирём и цитрусом","weight":"300 мл","desc":"","kbju":"","price":800,"variants":[],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"tea-assam","category":"coffee","name":"Чай ассам","weight":"300 мл","desc":"","kbju":"","price":500,"variants":[],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0},{"id":"tea-herb","category":"coffee","name":"Чай травяной","weight":"300 мл","desc":"","kbju":"","price":500,"variants":[],"photo":"","hot":false,"suggest":false,"hidden":false,"stopped":false,"stopUntil":0}]}],"settings":{"accepting":true,"stopMessage":"","busy":{"minutes":0,"until":0},"prepMin":30,"step":15,"slotLimit":4,"lastOrderMin":30,"week":[[{"from":"13:00","to":"01:00"}],[{"from":"15:00","to":"01:00"}],[{"from":"15:00","to":"01:00"}],[{"from":"15:00","to":"01:00"}],[{"from":"15:00","to":"01:00"}],[{"from":"15:00","to":"02:00"}],[{"from":"13:00","to":"02:00"}]],"closed":[],"blocks":[],"phone":"+375 29 818-12-00","address":"Гродно, Замковая, 10 (бэк)","mapUrl":"https://yandex.by/maps/org/mad/200144498665/","operator":"","operatorEmail":"","keepDays":90}};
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

})();
