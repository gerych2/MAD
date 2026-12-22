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
