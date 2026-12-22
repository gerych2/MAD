'use strict';
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA = `
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE categories (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
  compact INTEGER NOT NULL DEFAULT 0, hidden INTEGER NOT NULL DEFAULT 0, sort INTEGER NOT NULL);
CREATE TABLE items (
  id TEXT PRIMARY KEY, category_id TEXT NOT NULL REFERENCES categories(id),
  name TEXT NOT NULL, weight TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '', kbju TEXT NOT NULL DEFAULT '',
  price INTEGER, variants TEXT NOT NULL DEFAULT '[]', photo TEXT NOT NULL DEFAULT '',
  hot INTEGER NOT NULL DEFAULT 0, suggest INTEGER NOT NULL DEFAULT 0, hidden INTEGER NOT NULL DEFAULT 0,
  stop_until INTEGER NOT NULL DEFAULT 0, sort INTEGER NOT NULL);
CREATE TABLE orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT, idem TEXT UNIQUE, created_at INTEGER NOT NULL,
  pickup TEXT NOT NULL, day TEXT NOT NULL, name TEXT NOT NULL, phone TEXT NOT NULL, comment TEXT NOT NULL DEFAULT '',
  total INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','done','cancelled','noshow')));
CREATE INDEX orders_day ON orders(day);
CREATE INDEX orders_pickup ON orders(pickup);
CREATE INDEX orders_phone ON orders(phone);
CREATE TABLE order_lines (
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL, title TEXT NOT NULL, qty INTEGER NOT NULL, price INTEGER NOT NULL);
CREATE INDEX lines_order ON order_lines(order_id);
CREATE TABLE outbox (
  order_id INTEGER PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
  attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, sent_at INTEGER, error TEXT NOT NULL DEFAULT '');
CREATE TABLE blacklist (phone TEXT PRIMARY KEY, note TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL);
CREATE TABLE admins (login TEXT PRIMARY KEY, hash TEXT NOT NULL);
CREATE TABLE sessions (token TEXT PRIMARY KEY, login TEXT NOT NULL, csrf TEXT NOT NULL, expires INTEGER NOT NULL);
`;

// С понедельника по пятницу самовывоз с 15:00 (до этого завтраки и сиеста).
const DEFAULT_SETTINGS = {
  accepting: true,
  stopMessage: '',
  busy: { minutes: 0, until: 0 },
  prepMin: 30,
  step: 15,
  slotLimit: 4,
  lastOrderMin: 30,
  week: [0, 1, 2, 3, 4, 5, 6].map(d => [{ from: d >= 1 && d <= 5 ? '15:00' : '13:00', to: d >= 5 ? '02:00' : '01:00' }]),
  closed: [],   // [{date:'2026-12-31', note:'санитарный день'}]
  blocks: [],   // [{days:[5], date:'', from:'20:00', to:'23:00'}]
  phone: '+375 29 818-12-00',
  address: 'Гродно, Замковая, 10 (бэк)',
  mapUrl: 'https://yandex.by/maps/org/mad/200144498665/',
  operator: '',       // реквизиты для страницы о персональных данных
  operatorEmail: '',
  keepDays: 90,       // через сколько дней стирать имя и телефон из заказов
  chatId: '',
  adminPath: '',      // секретный адрес админки
  noCodeUntil: 0      // вход без кода из Telegram после сброса пароля на сервере
};

// стартовые фото только там, где по снимку понятно, что за блюдо
const SEED_PHOTOS = { 's-bbq': 'bbq', 's-smash': 'sliders', 'sw-buffalo': 'sandwich', 't-smash': 'tacos', tartare: 'tartare' };
const SEED_SUGGEST = new Set(['fries', 'x-cheddar', 'x-burger']);

const newId = () => crypto.randomBytes(6).toString('hex');
const kop = price => Math.round(price * 100);

function seedMenu(db) {
  const menu = JSON.parse(fs.readFileSync(path.join(__dirname, 'seed-menu.json'), 'utf8'));
  const cat = db.prepare('INSERT INTO categories (id,title,note,compact,sort) VALUES (?,?,?,?,?)');
  const item = db.prepare(`INSERT INTO items (id,category_id,name,weight,description,kbju,price,variants,photo,hot,suggest,sort)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  menu.forEach((c, ci) => {
    cat.run(c.id, c.title, c.note || '', c.compact ? 1 : 0, ci);
    c.items.forEach((i, ii) => {
      const variants = (i.variants || []).map(v => ({ id: newId(), label: v.label, price: kop(v.price) }));
      item.run(i.id, c.id, i.name, i.weight || '', i.desc || '', i.kbju || '',
        variants.length ? null : kop(i.price), JSON.stringify(variants),
        SEED_PHOTOS[i.id] ? `/img/${SEED_PHOTOS[i.id]}.webp` : '',
        i.hot ? 1 : 0, SEED_SUGGEST.has(i.id) ? 1 : 0, ii);
    });
  });
}

function openDb(file) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');

  let depth = 0;
  db.tx = fn => {
    if (depth) return fn();
    db.exec('BEGIN IMMEDIATE');
    depth++;
    try { const out = fn(); db.exec('COMMIT'); return out; }
    catch (e) { db.exec('ROLLBACK'); throw e; }
    finally { depth--; }
  };

  if (db.prepare('PRAGMA user_version').get().user_version === 0) {
    db.tx(() => { db.exec(SCHEMA); seedMenu(db); db.exec('PRAGMA user_version=1'); });
  }

  if (db.prepare('PRAGMA user_version').get().user_version === 1) {
    db.tx(() => db.exec(`ALTER TABLE admins ADD COLUMN name TEXT NOT NULL DEFAULT '';
      ALTER TABLE admins ADD COLUMN role TEXT NOT NULL DEFAULT 'staff';
      UPDATE admins SET role='owner', name='Владелец';
      PRAGMA user_version=2;`));
  }

  db.settings = () => {
    const out = structuredClone(DEFAULT_SETTINGS);
    for (const row of db.prepare('SELECT key,value FROM settings').all()) out[row.key] = JSON.parse(row.value);
    return out;
  };
  db.saveSettings = patch => db.tx(() => {
    const q = db.prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
    for (const [k, v] of Object.entries(patch)) q.run(k, JSON.stringify(v));
  });
  return db;
}

module.exports = { openDb, newId, DEFAULT_SETTINGS };
