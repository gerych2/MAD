'use strict';
// Уведомления в группу. Заказ сначала лежит в базе (outbox) и отправляется, пока не дойдёт.
const { orderText } = require('./orders.js');
const { HttpError } = require('./util.js');

const DELAYS = [10, 20, 40, 60, 120, 300, 600];   // секунды между попытками, дальше каждые 10 минут
const GIVE_UP = 24 * 3600e3;                      // старше суток уже не нужно

function createNotifier(db, { token, chatId, api = 'https://api.telegram.org', clock = () => new Date(), log = console }) {
  const chat = () => chatId || db.settings().chatId;
  const ready = () => !!(token && chat());
  let running = null, again = false;

  // токен никогда не попадает в тексты ошибок и логи
  async function call(method, payload) {
    let res, data;
    try {
      res = await fetch(`${api}/bot${token}/${method}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload), signal: AbortSignal.timeout(8000)
      });
      data = await res.json();
    } catch { return { ok: false, description: 'нет связи с Telegram' }; }
    return data;
  }

  async function send(text) {
    let r = await call('sendMessage', { chat_id: chat(), text: text.slice(0, 4000) });
    const moved = r.parameters && r.parameters.migrate_to_chat_id;   // группу сделали супергруппой
    if (!r.ok && moved && !chatId) {
      db.saveSettings({ chatId: String(moved) });
      r = await call('sendMessage', { chat_id: chat(), text: text.slice(0, 4000) });
    }
    return r;
  }

  async function drain() {
    if (!ready()) return;
    const rows = db.prepare(`SELECT b.order_id id, b.attempts, o.created_at FROM outbox b JOIN orders o ON o.id=b.order_id
      WHERE b.sent_at IS NULL AND b.next_at<=? AND o.created_at>? ORDER BY b.order_id LIMIT 20`)
      .all(clock().getTime(), clock().getTime() - GIVE_UP);
    for (const row of rows) {
      const o = db.prepare('SELECT * FROM orders WHERE id=?').get(row.id);
      o.lines = db.prepare('SELECT title, qty, price FROM order_lines WHERE order_id=?').all(row.id);
      const r = await send(orderText(o));
      if (r.ok) {
        db.prepare('UPDATE outbox SET sent_at=?, error=? WHERE order_id=?').run(clock().getTime(), '', row.id);
      } else {
        const wait = (r.parameters && r.parameters.retry_after) || DELAYS[Math.min(row.attempts, DELAYS.length - 1)];
        const error = String(r.description || 'ошибка').slice(0, 200);
        db.prepare('UPDATE outbox SET attempts=attempts+1, next_at=?, error=? WHERE order_id=?')
          .run(clock().getTime() + wait * 1000, error, row.id);
        log.error(`Telegram: заказ ${row.id} не отправлен (${error}), повторю`);
        break;   // связь или настройки сломаны — остальные не дёргаем
      }
    }
  }

  // одна отправка за раз, чтобы не было дублей
  function pump() {
    if (running) { again = true; return running; }
    running = (async () => {
      do { again = false; await drain(); } while (again);
    })().catch(e => log.error('Telegram:', e.message)).finally(() => { running = null; });
    return running;
  }

  return {
    pump,
    ready,
    hasToken: () => !!token,
    fixedChat: () => !!chatId,
    async chats() {
      if (!token) throw new HttpError(409, 'Сначала впиши токен бота в файл .env и перезапусти сайт');
      const r = await call('getUpdates', { timeout: 0, allowed_updates: ['message', 'my_chat_member'] });
      if (!r.ok) throw new HttpError(502, 'Telegram ответил: ' + (r.description || 'ошибка'));
      const found = new Map();
      for (const u of r.result) {
        const c = (u.message || u.my_chat_member || {}).chat;
        if (c && (c.type === 'group' || c.type === 'supergroup')) found.set(String(c.id), { id: String(c.id), title: c.title });
      }
      return [...found.values()];
    },
    async message(text) {
      const r = await send(text);
      if (!r.ok) throw new HttpError(502, 'Код не отправился в Telegram: ' + (r.description || 'ошибка'));
    },
    async test() {
      if (!ready()) throw new HttpError(409, 'Бот или группа ещё не настроены');
      const r = await send('✅ Проверка: сюда будут приходить заказы с сайта MAD');
      if (!r.ok) throw new HttpError(502, 'Не отправилось: ' + (r.description || 'ошибка'));
    }
  };
}

module.exports = { createNotifier };
