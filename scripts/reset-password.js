// Забыли пароль админки: npm run reset-password
'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { loadEnv } = require('../src/env.js');
const { openDb } = require('../src/db.js');
const { createPassword, passwordFile } = require('../src/auth.js');

const { dataDir } = loadEnv();
fs.mkdirSync(dataDir, { recursive: true });
const db = openDb(path.join(dataDir, 'mad.db'));
createPassword(db, dataDir);
db.saveSettings({ noCodeUntil: Date.now() + 15 * 6e4 });   // на случай, если Telegram сломан
db.close();
console.log('Новый пароль записан в ' + passwordFile(dataDir) + '. Ближайшие 15 минут код из Telegram не нужен');
