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
