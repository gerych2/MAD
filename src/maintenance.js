'use strict';
// Раз в час: копия базы за день, стирание старых персональных данных, уборка.
const fs = require('node:fs');
const path = require('node:path');
const { dayOf, toLocal } = require('./util.js');

const KEEP_BACKUPS = 14;

function backup(db, dataDir, now) {
  const dir = path.join(dataDir, 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `mad-${dayOf(toLocal(now))}.db`);
  if (fs.existsSync(file)) return;
  const tmp = file + '.tmp';
  fs.rmSync(tmp, { force: true });
  db.prepare('VACUUM INTO ?').run(tmp);      // целостная копия даже во время работы
  fs.renameSync(tmp, file);
  const old = fs.readdirSync(dir).filter(f => /^mad-.*\.db$/.test(f)).sort().slice(0, -KEEP_BACKUPS);
  for (const f of old) fs.rmSync(path.join(dir, f), { force: true });
}

function forget(db, now) {
  const limit = now.getTime() - db.settings().keepDays * 864e5;
  db.tx(() => {
    db.prepare("UPDATE orders SET name='—', phone='', comment='', idem=NULL WHERE created_at<? AND phone!=''").run(limit);
    db.prepare('DELETE FROM sessions WHERE expires<?').run(now.getTime());
  });
}

function sweepUploads(db, dataDir, now) {
  const dir = path.join(dataDir, 'uploads');
  if (!fs.existsSync(dir)) return;
  const used = new Set(db.prepare('SELECT photo FROM items').all().map(r => path.basename(r.photo)));
  for (const f of fs.readdirSync(dir)) {
    const full = path.join(dir, f);
    if (!used.has(f) && now.getTime() - fs.statSync(full).mtimeMs > 864e5) fs.rmSync(full, { force: true });
  }
}

function maintain(db, dataDir, now, log = console) {
  for (const job of [() => backup(db, dataDir, now), () => forget(db, now), () => sweepUploads(db, dataDir, now)]) {
    try { job(); } catch (e) { log.error('Обслуживание:', e.message); }
  }
}

module.exports = { maintain };
