// Собирает демо для GitHub Pages: node scripts/build-demo.js <папка>
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openDb } = require('../src/db.js');
const { readMenu } = require('../src/menu.js');

const root = path.join(__dirname, '..'), out = path.resolve(process.argv[2] || path.join(root, 'data', 'demo-site'));
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

// меню и настройки по умолчанию — из чистой базы, а не из рабочей
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mad-demo-'));
const db = openDb(path.join(tmp, 'seed.db'));
const { chatId, adminPath, noCodeUntil, ...settings } = db.settings();
const seed = { menu: readMenu(db, new Date(), { admin: true }), settings };
db.close();
fs.rmSync(tmp, { recursive: true, force: true });

// настоящий код расписания, проверок и текста заказа — внутрь браузера
const modules = ['util', 'schedule', 'orders', 'admin'].map(n => `'./${n}.js': (module, require) => {\n${read(`src/${n}.js`)}\n}`).join(',\n');
const bundle = `(() => {
const defs = { './menu.js': module => { module.exports = {}; },\n${modules} };
const cache = {};
const need = name => { if (!cache[name]) { const m = { exports: {} }; cache[name] = m; defs[name](m, need); } return cache[name].exports; };
const lib = { util: need('./util.js'), schedule: need('./schedule.js'), orders: need('./orders.js'), admin: need('./admin.js') };
const SEED = ${JSON.stringify(seed)};
${read('demo/runtime.js')}
})();
`;

fs.mkdirSync(out, { recursive: true });
// cpSync на Windows ломается на путях с кириллицей
function copy(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const a = path.join(from, e.name), b = path.join(to, e.name);
    if (e.isDirectory()) copy(a, b); else fs.writeFileSync(b, fs.readFileSync(a));
  }
}
copy(path.join(root, 'public'), out);
copy(path.join(root, 'admin'), path.join(out, 'admin'));
fs.rmSync(path.join(out, 'admin', 'manifest.json'));
fs.writeFileSync(path.join(out, 'demo.js'), bundle);
fs.copyFileSync(path.join(root, 'demo', 'demo.css'), path.join(out, 'demo.css'));
fs.writeFileSync(path.join(out, '.nojekyll'), '');

function patch(file, prefix, script) {
  const full = path.join(out, file);
  let html = fs.readFileSync(full, 'utf8').replace(/\n *<link rel="manifest"[^>]*>/, '').replaceAll('"/img/', `"${prefix}img/`);
  const tag = `<script src="${script}"></script>`;
  if (!html.includes(tag)) throw new Error('Не нашёл скрипт в ' + file);
  html = html.replace(tag, `<script src="${prefix}demo.js"${prefix ? ' data-admin="1"' : ''}></script>\n  ${tag}`)
    .replace('</head>', `  <link rel="stylesheet" href="${prefix}demo.css">\n</head>`);
  if (!html.includes('name="robots"')) html = html.replace('</head>', '  <meta name="robots" content="noindex">\n</head>');
  fs.writeFileSync(full, html);
}
patch('index.html', '', 'js/app.js');
patch('menu.html', '', 'js/app.js');
patch('privacy.html', '', 'js/privacy.js');
patch('admin/index.html', '../', 'admin.js');
console.log('Демо собрано: ' + out);
