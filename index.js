// Запуск сайта MAD: npm start
'use strict';
const { loadEnv } = require('./src/env.js');
const { createApp } = require('./src/server.js');
const { passwordFile, linkFile } = require('./src/auth.js');
const fs = require('node:fs');

const config = loadEnv();
const app = createApp(config);

app.server.on('error', e => {
  console.error(e.code === 'EADDRINUSE' || e.code === 'EACCES' ? `Порт ${config.port} занят — поменяй PORT в .env` : e.message);
  process.exit(1);
});
app.server.listen(config.port, config.host, () => {
  console.log(`Сайт:    http://localhost:${config.port}`);
  console.log('Адрес админки: ' + linkFile(config.dataDir));
  if (fs.existsSync(passwordFile(config.dataDir))) console.log('Пароль админки: ' + passwordFile(config.dataDir));
  console.log(app.notifier.ready() ? 'Заказы уходят в Telegram'
    : app.notifier.hasToken() ? 'Бот подключён — выбери группу в админке: Настройки → Telegram'
    : 'Тестовый режим: впиши TELEGRAM_BOT_TOKEN в .env');
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => app.close().finally(() => process.exit(0)));
}
// при неизвестной ошибке лучше перезапуститься (это делает systemd), чем работать в странном состоянии
process.on('uncaughtException', e => { console.error('Критическая ошибка:', e.stack || e.message); process.exit(1); });
