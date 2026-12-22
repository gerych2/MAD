// Сменить секретный адрес админки: npm run new-link (перезапуск сайта не нужен)
'use strict';
const path = require('node:path');
const { loadEnv } = require('../src/env.js');
const { openDb } = require('../src/db.js');
const { newLink, linkFile } = require('../src/auth.js');

const { dataDir } = loadEnv();
const db = openDb(path.join(dataDir, 'mad.db'));
newLink(db, dataDir);
db.close();
console.log('Новый адрес записан в ' + linkFile(dataDir));
