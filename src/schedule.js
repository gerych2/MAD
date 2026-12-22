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
