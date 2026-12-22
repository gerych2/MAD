'use strict';
const { newId } = require('./db.js');
const { HttpError, clean, int, toLocal, fromLocal } = require('./util.js');

const PHOTO = /^$|^\/(img|uploads)\/[a-z0-9-]{1,60}\.(webp|jpg|png)$/;

function item(row, now) {
  return {
    id: row.id, category: row.category_id, name: row.name, weight: row.weight, desc: row.description, kbju: row.kbju,
    price: row.price, variants: JSON.parse(row.variants), photo: row.photo,
    hot: !!row.hot, suggest: !!row.suggest, hidden: !!row.hidden,
    stopped: row.stop_until > now.getTime(), stopUntil: row.stop_until
  };
}

function readMenu(db, now, { admin = false } = {}) {
  const cats = db.prepare(`SELECT * FROM categories ${admin ? '' : 'WHERE hidden=0'} ORDER BY sort, rowid`).all();
  const rows = db.prepare(`SELECT * FROM items ${admin ? '' : 'WHERE hidden=0'} ORDER BY sort, rowid`).all();
  return cats.map(c => ({
    id: c.id, title: c.title, note: c.note, compact: !!c.compact, hidden: !!c.hidden,
    items: rows.filter(r => r.category_id === c.id).map(r => item(r, now))
  })).filter(c => admin || c.items.length);
}

// ---------- админка ----------
function categoryData(body) {
  const title = clean(body.title, 60);
  if (!title) throw new HttpError(422, 'Напиши название категории');
  return [title, clean(body.note, 80), body.compact ? 1 : 0, body.hidden ? 1 : 0];
}

function addCategory(db, body) {
  const id = 'c' + newId();
  const sort = db.prepare('SELECT COALESCE(MAX(sort),0)+1 n FROM categories').get().n;
  db.prepare('INSERT INTO categories (id,title,note,compact,hidden,sort) VALUES (?,?,?,?,?,?)').run(id, ...categoryData(body), sort);
  return { id };
}

function editCategory(db, id, body) {
  const r = db.prepare('UPDATE categories SET title=?,note=?,compact=?,hidden=? WHERE id=?').run(...categoryData(body), id);
  if (!r.changes) throw new HttpError(404, 'Категория не найдена');
}

function deleteCategory(db, id) {
  if (db.prepare('SELECT 1 FROM items WHERE category_id=?').get(id)) {
    throw new HttpError(409, 'Сначала удали или перенеси блюда из этой категории');
  }
  db.prepare('DELETE FROM categories WHERE id=?').run(id);
}

function price(value) {
  const n = Number(String(value ?? '').replace(',', '.'));
  if (!Number.isFinite(n) || n <= 0 || n > 10000) throw new HttpError(422, 'Цена должна быть больше нуля');
  return Math.round(n * 100);
}

// Цены из админки приходят в рублях, в базе — копейки. id вариантов сохраняются, чтобы корзины гостей не путались.
function itemData(db, body, oldVariants = []) {
  const name = clean(body.name, 80);
  if (!name) throw new HttpError(422, 'Напиши название блюда');
  const category = String(body.category ?? '');
  if (!db.prepare('SELECT 1 FROM categories WHERE id=?').get(category)) throw new HttpError(422, 'Выбери категорию');
  const list = Array.isArray(body.variants) ? body.variants : [];
  if (list.length > 8) throw new HttpError(422, 'Не больше 8 вариантов');
  const variants = list.map(v => {
    const label = clean(v && v.label, 60);
    if (!label) throw new HttpError(422, 'У каждого варианта должно быть название');
    const known = oldVariants.find(o => o.id === v.id);
    return { id: known ? known.id : newId(), label, price: price(v.price) };
  });
  const photo = String(body.photo ?? '');
  if (!PHOTO.test(photo)) throw new HttpError(422, 'Неверное фото');
  return [category, name, clean(body.weight, 30), clean(body.desc, 300), clean(body.kbju, 120),
    variants.length ? null : price(body.price), JSON.stringify(variants), photo,
    body.hot ? 1 : 0, body.suggest ? 1 : 0, body.hidden ? 1 : 0];
}

const nextSort = (db, category) => db.prepare('SELECT COALESCE(MAX(sort),0)+1 n FROM items WHERE category_id=?').get(category).n;

function addItem(db, body) {
  const id = 'i' + newId();
  const data = itemData(db, body);
  db.prepare(`INSERT INTO items (id,category_id,name,weight,description,kbju,price,variants,photo,hot,suggest,hidden,sort)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, ...data, nextSort(db, data[0]));
  return { id };
}

function editItem(db, id, body) {
  const old = db.prepare('SELECT * FROM items WHERE id=?').get(id);
  if (!old) throw new HttpError(404, 'Блюдо не найдено');
  const data = itemData(db, body, JSON.parse(old.variants));
  const sort = data[0] === old.category_id ? old.sort : nextSort(db, data[0]);
  db.prepare(`UPDATE items SET category_id=?,name=?,weight=?,description=?,kbju=?,price=?,variants=?,photo=?,hot=?,suggest=?,hidden=?,sort=?
    WHERE id=?`).run(...data, sort, id);
}

const deleteItem = (db, id) => { db.prepare('DELETE FROM items WHERE id=?').run(id); };

// «до завтра» = до ближайших 06:00 по Минску
function stopItem(db, id, mode, now) {
  let until = 0;
  if (mode === 'forever') until = 8.64e15;
  else if (mode === 'tomorrow') {
    const local = toLocal(now);
    let six = Math.floor(local / 864e5) * 864e5 + 6 * 3600e3;
    if (six <= local) six += 864e5;
    until = fromLocal(six).getTime();
  } else if (mode !== 'none') throw new HttpError(422, 'Неизвестное действие');
  const r = db.prepare('UPDATE items SET stop_until=? WHERE id=?').run(until, id);
  if (!r.changes) throw new HttpError(404, 'Блюдо не найдено');
}

function move(db, table, id, dir) {
  const d = int(dir, -1, 1, 'Направление');
  db.tx(() => {
    const row = db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id);
    if (!row) throw new HttpError(404, 'Не найдено');
    const list = table === 'items'
      ? db.prepare('SELECT id FROM items WHERE category_id=? ORDER BY sort, rowid').all(row.category_id)
      : db.prepare('SELECT id FROM categories ORDER BY sort, rowid').all();
    const ids = list.map(r => r.id);
    const i = ids.indexOf(id), j = i + d;
    if (j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    const q = db.prepare(`UPDATE ${table} SET sort=? WHERE id=?`);
    ids.forEach((x, n) => q.run(n, x));
  });
}

module.exports = { readMenu, addCategory, editCategory, deleteCategory, addItem, editItem, deleteItem, stopItem, move };
