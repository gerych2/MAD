'use strict';
// Вход в админку: секретная ссылка → логин и пароль → код из рабочей группы Telegram.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { HttpError, clean } = require('./util.js');

const TTL = 30 * 864e5;
const CODE_TTL = 5 * 6e4;
const WINDOW = 15 * 6e4;
const sha = v => crypto.createHash('sha256').update(v).digest('hex');
const rand = () => crypto.randomBytes(32).toString('base64url');
const newPassword = () => crypto.randomBytes(9).toString('base64url');

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  return salt.toString('hex') + ':' + crypto.scryptSync(password, salt, 64).toString('hex');
}

function checkPassword(password, stored) {
  const [salt, hash] = stored.split(':');
  const got = crypto.scryptSync(password, Buffer.from(salt, 'hex'), 64);
  return crypto.timingSafeEqual(got, Buffer.from(hash, 'hex'));
}

const passwordFile = dataDir => path.join(dataDir, 'admin-password.txt');
const linkFile = dataDir => path.join(dataDir, 'admin-link.txt');

// Новый адрес админки. Старый сразу перестаёт работать.
function newLink(db, dataDir) {
  const secret = crypto.randomBytes(12).toString('hex');
  db.saveSettings({ adminPath: secret });
  writeLink(dataDir, secret);
  return secret;
}
const writeLink = (dataDir, secret) => fs.writeFileSync(linkFile(dataDir),
  `Секретный адрес админки (добавить к адресу сайта):\n/${secret}/\n\nНа этом компьютере:\nhttp://localhost:8642/${secret}/\n`, { mode: 0o600 });

// Создаёт (или сбрасывает) пароль главного входа и кладёт его в файл рядом с базой.
function createPassword(db, dataDir) {
  const password = newPassword();
  db.tx(() => {
    db.prepare(`INSERT INTO admins (login,hash,name,role) VALUES ('admin',?,'Владелец','owner')
      ON CONFLICT(login) DO UPDATE SET hash=excluded.hash, role='owner'`).run(hashPassword(password));
    db.prepare("DELETE FROM sessions WHERE login='admin'").run();
  });
  fs.writeFileSync(passwordFile(dataDir), `Логин: admin\nПароль: ${password}\n\nСмени пароль в админке — этот файл удалится.\n`, { mode: 0o600 });
}

function ensureAdmin(db, dataDir) {
  if (!db.prepare('SELECT 1 FROM admins').get()) createPassword(db, dataDir);
  const { adminPath } = db.settings();
  if (!adminPath) newLink(db, dataDir);
  else if (!fs.existsSync(linkFile(dataDir))) writeLink(dataDir, adminPath);
}

const DUMMY = hashPassword(rand());

function createAuth(db, { dataDir, secure, clock, notifier }) {
  const tries = new Map();     // неудачные входы и отправленные коды
  const pending = new Map();   // ждут кода из Telegram
  const cookie = (value, maxAge) => `mad_s=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
  const tokenOf = req => /(?:^|;\s*)mad_s=([\w-]+)/.exec(req.headers.cookie || '')?.[1];
  const user = login => db.prepare('SELECT login, name, role, hash FROM admins WHERE login=?').get(login);

  const recent = key => (tries.get(key) || []).filter(t => clock().getTime() - t < WINDOW);
  function guard(key, max) {
    if (recent(key).length >= max) throw new HttpError(429, 'Слишком много попыток. Подожди 15 минут');
  }
  function count(key) {
    for (const k of tries.keys()) if (!recent(k).length) tries.delete(k);
    tries.set(key, [...recent(key), clock().getTime()]);
  }

  function open(res, login) {
    const token = rand(), csrf = rand(), u = user(login);
    db.prepare('INSERT INTO sessions (token,login,csrf,expires) VALUES (?,?,?,?)').run(sha(token), login, csrf, clock().getTime() + TTL);
    res.setHeader('Set-Cookie', cookie(token, TTL / 1000));
    return { csrf, login, name: u.name, role: u.role };
  }

  return {
    async login(res, ip, body) {
      guard('ip:' + ip, 5);
      guard('all', 50);        // подбор с многих адресов сразу
      const login = String(body.login || '').trim().toLowerCase().slice(0, 40);
      const row = user(login);
      const ok = checkPassword(String(body.password || '').slice(0, 200), row ? row.hash : DUMMY) && !!row;
      if (!ok) {
        count('ip:' + ip);
        count('all');
        throw new HttpError(401, 'Неверный логин или пароль');
      }
      if (!notifier.ready() || db.settings().noCodeUntil > clock().getTime()) return open(res, login);

      guard('code:' + login, 5);
      count('code:' + login);
      const code = String(crypto.randomInt(1e6)).padStart(6, '0');
      await notifier.message(`🔐 Вход в админку: ${row.name || login}\nКод: ${code}\n\nДействует 5 минут. Если никто из своих сейчас не входит — смените пароль этого человека.`);
      const now = clock().getTime(), ticket = rand();
      for (const [k, p] of pending) if (p.expires < now || p.login === login) pending.delete(k);
      pending.set(ticket, { login, hash: row.hash, code: sha(ticket + code), expires: now + CODE_TTL, left: 5 });
      return { ticket };
    },
    confirm(res, body) {
      const ticket = String(body.ticket || ''), p = pending.get(ticket);
      const row = p && user(p.login);
      if (!p || p.expires < clock().getTime() || !row || row.hash !== p.hash) {
        pending.delete(ticket);
        throw new HttpError(410, 'Код устарел. Войди ещё раз');
      }
      if (sha(ticket + String(body.code || '').replace(/\D/g, '')) !== p.code) {
        if (--p.left <= 0) pending.delete(ticket);
        throw new HttpError(422, 'Неверный код');
      }
      pending.delete(ticket);
      return open(res, p.login);
    },
    // любое изменяющее действие требует ещё и CSRF-токен
    require(req) {
      const token = tokenOf(req);
      const s = token && db.prepare(`SELECT s.login, s.csrf, a.name, a.role FROM sessions s JOIN admins a ON a.login=s.login
        WHERE s.token=? AND s.expires>?`).get(sha(token), clock().getTime());
      if (!s) throw new HttpError(401, 'Войди в админку');
      if (req.method !== 'GET' && req.headers['x-csrf'] !== s.csrf) throw new HttpError(403, 'Обнови страницу');
      return s;
    },
    logout(req, res) {
      const token = tokenOf(req);
      if (token) db.prepare('DELETE FROM sessions WHERE token=?').run(sha(token));
      res.setHeader('Set-Cookie', cookie('', 0));
    },
    changePassword(res, session, body) {
      const key = 'pass:' + session.login, next = String(body.next || '');
      guard(key, 5);
      if (!checkPassword(String(body.current || '').slice(0, 200), user(session.login).hash)) {
        count(key);
        throw new HttpError(422, 'Текущий пароль неверный');
      }
      if (next.length < 10 || next.length > 200) throw new HttpError(422, 'Новый пароль — не короче 10 символов');
      db.tx(() => {
        db.prepare('UPDATE admins SET hash=? WHERE login=?').run(hashPassword(next), session.login);
        db.prepare('DELETE FROM sessions WHERE login=?').run(session.login);   // выкидываем все устройства
      });
      if (session.login === 'admin') fs.rmSync(passwordFile(dataDir), { force: true });
      return open(res, session.login);
    },

    // ---------- доступы для людей ----------
    users: () => db.prepare(`SELECT login, name, role, (SELECT COUNT(*) FROM sessions s WHERE s.login=a.login AND s.expires>?) devices
      FROM admins a ORDER BY role, login`).all(clock().getTime()),
    addUser(body) {
      const login = String(body.login || '').trim().toLowerCase(), name = clean(body.name, 40);
      if (!/^[a-z0-9._-]{3,30}$/.test(login)) throw new HttpError(422, 'Логин: от 3 латинских букв или цифр');
      if (!name) throw new HttpError(422, 'Напиши имя');
      if (user(login)) throw new HttpError(409, 'Такой логин уже есть');
      const password = newPassword();
      db.prepare('INSERT INTO admins (login,hash,name,role) VALUES (?,?,?,?)')
        .run(login, hashPassword(password), name, body.role === 'owner' ? 'owner' : 'staff');
      return { login, password };
    },
    resetUser(session, login) {
      if (login === session.login) throw new HttpError(422, 'Свой пароль меняй в разделе «Мой пароль»');
      if (!user(login)) throw new HttpError(404, 'Человек не найден');
      const password = newPassword();
      db.tx(() => {
        db.prepare('UPDATE admins SET hash=? WHERE login=?').run(hashPassword(password), login);
        db.prepare('DELETE FROM sessions WHERE login=?').run(login);
      });
      return { login, password };
    },
    deleteUser(session, login) {
      if (login === session.login) throw new HttpError(422, 'Себя удалить нельзя');
      db.tx(() => {
        db.prepare('DELETE FROM sessions WHERE login=?').run(login);
        db.prepare('DELETE FROM admins WHERE login=?').run(login);
      });
    },
    newLink: () => ({ path: newLink(db, dataDir) })
  };
}

module.exports = { createAuth, ensureAdmin, createPassword, newLink, passwordFile, linkFile };
