// Показ заказчику: временная ссылка на сайт с этого компьютера. Запуск: demo.cmd или npm run demo
'use strict';
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { loadEnv } = require('../src/env.js');

// Cloudflare иногда включает новый адрес не сразу, а минут через 20 (cloudflared, issue #1835).
// Поэтому держим несколько адресов и берём первый, который заработал.
const TUNNELS = 3;
const WAIT = 40 * 6e4;
const logFile = path.join(os.tmpdir(), 'mad-demo.log');
const { port } = loadEnv();
const exe = path.join(os.homedir(), 'Tools', 'cloudflared', 'cloudflared.exe');
const extra = process.argv.slice(2);          // дополнительные настройки cloudflared
const sleep = ms => new Promise(r => setTimeout(r, ms));
const children = new Set();

function run(file, args, options) {
  const child = spawn(file, args, options);
  children.add(child);
  child.on('error', () => {});
  child.on('exit', () => children.delete(child));
  return child;
}
function stop(code) {
  for (const c of children) c.kill();
  process.exit(code);
}
process.on('SIGINT', () => stop(0));

// отвечает ли именно наш сайт
const healthy = (lib, options) => new Promise(resolve => {
  const req = lib.get({ path: '/healthz', timeout: 6000, ...options }, res => {
    let body = '';
    res.on('data', c => { body += c; });
    res.on('end', () => resolve(res.statusCode === 200 && body === '{"ok":true}'));
  });
  req.on('timeout', () => req.destroy());
  req.on('error', () => resolve(false));
});
const local = () => healthy(http, { host: '127.0.0.1', port });

async function startSite() {
  if (await local()) return console.log('Сайт уже запущен');
  console.log('Запускаю сайт…');
  run(process.execPath, ['--disable-warning=ExperimentalWarning', 'index.js'], {
    cwd: path.join(__dirname, '..'), stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...process.env, NODE_ENV: 'production', TRUST_PROXY: '1', HOST: '127.0.0.1' }
  });
  for (let i = 0; i < 20; i++) { await sleep(500); if (await local()) return; }
  throw new Error('Сайт не запустился. Проверь его отдельно: npm start');
}

// Адрес узнаём у публичных DNS, а не у компьютера: он запомнил бы «такого нет», а DNS у VPN ещё и медленный.
// Каждый раз спрашиваем другой: они тоже ненадолго запоминают отказ.
const RESOLVERS = [['8.8.8.8', '/resolve'], ['1.1.1.1', '/dns-query'], ['8.8.4.4', '/resolve'], ['1.0.0.1', '/dns-query']];
const resolve = (name, n) => new Promise(done => {
  const [host, url] = RESOLVERS[n % RESOLVERS.length];
  const req = https.get({ host, path: `${url}?name=${name}&type=A`, headers: { accept: 'application/dns-json' }, timeout: 5000 }, res => {
    let body = '';
    res.on('data', c => { body += c; });
    res.on('end', () => {
      try { done((JSON.parse(body).Answer || []).filter(a => a.type === 1).map(a => a.data)[0]); } catch { done(); }
    });
  });
  req.on('timeout', () => req.destroy());
  req.on('error', () => done());
});

function openTunnel() {
  const child = run(exe, ['tunnel', '--no-autoupdate', '--protocol', 'http2', '--edge-ip-version', '4', ...extra, '--url', `http://127.0.0.1:${port}`],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  const tunnel = { child, host: '', since: 0, asked: 0, log: '', closed: false };
  const read = d => {
    tunnel.log = (tunnel.log + d).slice(-50000);
    tunnel.host = tunnel.host || (tunnel.log.match(/https:\/\/(?!api\.)([a-z0-9.-]+\.trycloudflare\.com)/) || [])[1] || '';
    if (!tunnel.since && tunnel.log.includes('Registered tunnel connection')) tunnel.since = Date.now();
  };
  child.stdout.on('data', read);
  child.stderr.on('data', read);
  child.on('exit', () => { tunnel.closed = true; });
  child.on('error', () => { tunnel.closed = true; });
  return tunnel;
}

async function opens(tunnel) {
  if (tunnel.closed || !tunnel.host || !tunnel.since || Date.now() - tunnel.since < 8000) return false;
  const ip = await resolve(tunnel.host, tunnel.asked++);
  return !!ip && healthy(https, { host: ip, servername: tunnel.host, headers: { Host: tunnel.host }, agent: false });
}

async function openLink() {
  const tunnels = [];
  const began = Date.now();
  let minute = 0;
  while (Date.now() - began < WAIT) {
    if (tunnels.length < TUNNELS) tunnels.push(openTunnel());
    await sleep(5000);
    const results = await Promise.all(tunnels.map(opens));
    let ready = tunnels[results.indexOf(true)];
    // первое время адрес открывается через раз — убеждаемся, что он держится
    for (let i = 0; ready && i < 3; i++) { await sleep(2000); if (!await opens(ready)) ready = null; }
    if (ready) {
      for (const t of tunnels) if (t !== ready) t.child.kill();
      return ready;
    }
    fs.writeFileSync(logFile, tunnels.map(t => t.log).join('\n==========\n'));
    if (tunnels.length === TUNNELS && tunnels.every(t => t.closed)) return null;
    const passed = Math.floor((Date.now() - began) / 6e4);
    if (passed > minute) {
      minute = passed;
      console.log(`  жду ${minute} мин, адресов создано: ${tunnels.filter(t => t.host && !t.closed).length} из ${TUNNELS}`);
    }
  }
  return null;
}

(async () => {
  if (!fs.existsSync(exe)) throw new Error('Не найдена программа ' + exe);
  await startSite();
  console.log('Создаю ссылку. Обычно это минута, но при сбоях у Cloudflare бывает до получаса — просто подожди…');
  const link = await openLink();
  if (!link) throw new Error('Не получилось: Cloudflare не включил ни один адрес. Попробуй позже. Подробности: ' + logFile);
  const url = 'https://' + link.host;
  const copied = process.platform === 'win32' && spawnSync('clip', { input: url }).status === 0;
  console.log(`\n  ГОТОВО, ссылка открывается${copied ? ' (уже скопирована)' : ''}:\n\n  ${url}\n`);
  console.log('Не закрывай это окно и не давай компьютеру уснуть — ссылка живёт, пока оно открыто.');
  if (link.closed) stop(1);
  link.child.on('exit', () => { console.log('\nСсылка закрылась. Запусти ещё раз — адрес будет новый.'); stop(1); });
})().catch(e => { console.log('\n' + e.message); stop(1); });
