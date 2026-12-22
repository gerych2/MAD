(function () {
  'use strict';
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const money = kop => (kop / 100).toLocaleString('ru-RU', { maximumFractionDigits: 2 });
  const phone = d => d ? `+${d.slice(0, 3)} ${d.slice(3, 5)} ${d.slice(5, 8)}-${d.slice(8, 10)}-${d.slice(10)}` : '—';
  const dayLabel = d => `${d.slice(8, 10)}.${d.slice(5, 7)}`;
  const DAYS = ['Воскресенье', 'Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота'];
  const SHORT = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
  const ORDER = [1, 2, 3, 4, 5, 6, 0];
  const STATUS = { new: 'новый', done: 'выдан', cancelled: 'отменён', noshow: 'не забрал' };

  const view = $('#view'), dialog = $('#dialog');
  let csrf = '', state = null, menuData = [], draft = null, day = '', period = 'day', seq = 0;
  let me = null, ticket = '', ordering = false;

  // ---------- связь ----------
  async function api(method, url, body, raw) {
    const headers = { 'X-CSRF': csrf };
    if (method !== 'GET' && !raw) headers['Content-Type'] = 'application/json';
    let res, data;
    try {
      res = await fetch('api/' + url, {
        method, headers, cache: 'no-store',
        body: raw ? body : method === 'GET' ? undefined : JSON.stringify(body || {}),
        signal: AbortSignal.timeout(20000)
      });
      data = await res.json();
    } catch { throw new Error('Нет связи с сайтом'); }
    if (res.status === 401 && url !== 'login' && csrf) showLogin();
    if (!res.ok) throw new Error(data.error || 'Не получилось');
    return data;
  }

  const toastEl = $('#toast');
  let toastTimer;
  function toast(text, bad) {
    const t = toastEl;
    // открытое окно перекрывает страницу, поэтому подсказка живёт внутри него
    (dialog.open ? dialog : document.body).append(t);
    t.textContent = text;
    t.classList.toggle('bad', !!bad);
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, bad ? 6000 : 2500);
  }

  // любое действие: выполнить, показать результат, перерисовать
  async function act(fn, done = 'Сохранено') {
    try { await fn(); if (done) toast(done); await show(); return true; }
    catch (e) { toast(e.message, true); return false; }
  }

  // ---------- вход ----------
  function showLogin() {
    csrf = '';
    $('#app').hidden = true;
    dialog.close();
    $('#codeForm').hidden = true;
    $('#login').hidden = false;
  }
  async function start(session) {
    csrf = session.csrf;
    me = session;
    $$('[data-owner]').forEach(el => { el.hidden = me.role !== 'owner'; });
    $('#login').hidden = true;
    $('#codeForm').hidden = true;
    $('#app').hidden = false;
    await show();
  }
  $('#login').addEventListener('submit', async e => {
    e.preventDefault();
    const f = e.target;
    $('#loginError').textContent = '';
    try {
      const session = await api('POST', 'login', Object.fromEntries(new FormData(f)));
      f.elements.password.value = '';
      if (!session.ticket) return await start(session);
      ticket = session.ticket;
      $('#login').hidden = true;
      $('#codeForm').hidden = false;
      $('#codeForm').reset();
      $('#codeError').textContent = '';
      $('#codeForm').elements.code.focus();
    } catch (ex) { $('#loginError').textContent = ex.message; }
  });

  $('#codeForm').addEventListener('submit', async e => {
    e.preventDefault();
    const button = $('.btn--main', e.target);
    if (button.disabled) return;
    button.disabled = true;
    $('#codeError').textContent = '';
    try { await start(await api('POST', 'code', { ticket, code: e.target.elements.code.value })); }
    catch (ex) { $('#codeError').textContent = ex.message; }
    finally { button.disabled = false; }
  });
  $('#codeForm').addEventListener('input', e => { if (/^\d{6}$/.test(e.target.value)) e.currentTarget.requestSubmit(); });
  $('#codeBack').addEventListener('click', showLogin);

  // ---------- каркас ----------
  const tab = () => {
    const name = location.hash.slice(1);
    return name in PAGES && (me.role === 'owner' || STAFF_PAGES.includes(name)) ? name : 'orders';
  };

  function header() {
    const s = state.settings, pill = $('#pill');
    pill.className = 'pill' + (!s.accepting ? ' off' : state.busyNow ? ' busy' : '');
    pill.textContent = !s.accepting ? 'приём остановлен' : state.busyNow ? `кухня загружена +${state.busyNow}` : 'заказы принимаются';
    const tg = state.telegram;
    const warn = !tg.token ? 'Telegram не подключён: впиши токен бота в файл .env на сервере и перезапусти сайт.'
      : !tg.chat ? 'Бот есть, но не выбрана группа: Настройки → Telegram.'
      : tg.failed ? `Не дошли уведомления: ${tg.failed}. Проверь список заказов и Настройки → Telegram.` : '';
    const box = $('#alert');
    box.hidden = !warn;
    box.textContent = warn;
    $$('#nav a').forEach(a => a.toggleAttribute('aria-current', a.hash === '#' + tab()));
  }

  // перерисовка не сбивает ни место на странице, ни поиск, ни раскрытые настройки
  let query = '', shown = '';
  const opened = new Set();
  function search() {
    const box = $('[data-search]');
    if (!box) return;
    box.value = query;
    const q = query.trim().toLowerCase();
    $$('[data-name]').forEach(el => { el.hidden = !el.dataset.name.includes(q); });
    $$('[data-group]').forEach(g => { g.hidden = !!q && !$$('[data-name]', g).some(el => !el.hidden); });
  }

  async function show() {
    const my = ++seq, name = tab();
    try {
      state = await api('GET', 'state');
      const html = await PAGES[name]();
      if (my !== seq) return;
      header();
      if (html === shown && name === 'orders') return;
      const y = scrollY;
      shown = html;
      view.innerHTML = html;
      search();
      scrollTo(0, y);
    } catch (e) { if (csrf) toast(e.message, true); }
  }
  addEventListener('hashchange', () => { if (!csrf) return; draft = null; query = ''; show().then(() => scrollTo(0, 0)); });

  // ---------- заказы ----------
  async function ordersPage() {
    const list = await api('GET', 'orders' + (day ? '?day=' + day : ''));
    const current = day || state.today;
    const card = o => `<article class="card order is-${o.status}">
      <div class="line">
        <span class="order__time">${esc(o.pickup.slice(11))}</span>
        <span class="muted grow">${o.pickup.slice(0, 10) === state.today ? '' : dayLabel(o.pickup) + ' · '}${o.code}</span>
        ${o.status === 'new' ? `<span class="order__sum">${money(o.total)} BYN</span>` : `<span class="tag ${o.status === 'done' ? 'green' : 'red'}">${STATUS[o.status]}</span>`}
      </div>
      <ul>${o.lines.map(l => `<li><b>${l.qty}×</b><span>${esc(l.title)}</span></li>`).join('')}</ul>
      ${o.comment ? `<p class="note">${esc(o.comment)}</p>` : ''}
      ${o.notified ? '' : `<p class="note">Уведомление в Telegram не отправлено${o.notifyError ? ': ' + esc(o.notifyError) : ''}</p>`}
      <div class="line"><div class="grow"><b>${esc(o.name)}</b>${o.banned ? ' <span class="tag red">в чёрном списке</span>' : ''}<br><span class="muted">${phone(o.phone)}</span></div>
        ${o.phone ? `<a class="btn btn--small" href="tel:+${esc(o.phone)}">Позвонить</a>` : ''}
        ${o.status === 'new' ? '' : `<button class="btn btn--small" data-act="status" data-id="${o.id}" data-to="new">Вернуть</button>`}</div>
      ${o.status === 'new' ? `<button class="btn btn--main btn--big" data-act="status" data-id="${o.id}" data-to="done">Выдан</button>
      <div class="seg"><button class="btn" data-act="status" data-id="${o.id}" data-to="cancelled">Отменить</button>
        <button class="btn btn--red" data-act="status" data-id="${o.id}" data-to="noshow">Не забрал</button></div>` : ''}
    </article>`;
    const active = list.filter(o => o.status === 'new'), past = list.filter(o => o.status !== 'new');
    return `<div class="line">
        <input class="grow" type="date" data-change="day" value="${current}" aria-label="День">
        ${day ? '<button class="btn" data-act="today">Сегодня</button>' : ''}
      </div>
      ${active.length ? active.map(card).join('') : '<p class="muted card">Новых заказов нет. Список обновляется сам.</p>'}
      ${past.length ? `<div class="head"><h2>Закрытые</h2><span class="muted">${past.length}</span></div>` + past.map(card).join('') : ''}`;
  }

  // ---------- стоп ----------
  const stopText = i => !i.stopped ? 'в продаже' : i.stopUntil > Date.now() + 2 * 864e5 ? 'на стопе' : 'на стопе до завтра';

  async function stopPage() {
    const s = state.settings;
    menuData = await api('GET', 'menu');
    return `<div class="card stack">
        ${s.accepting
          ? '<button class="btn btn--big btn--red" data-act="accepting" data-on="0">Остановить приём заказов</button>'
          : '<p><b>Приём заказов остановлен.</b> Гости не могут оформить заказ.</p><button class="btn btn--big btn--main" data-act="accepting" data-on="1">Включить приём заказов</button>'}
        <label>Что увидят гости при остановке<input id="stopMessage" maxlength="120" value="${esc(s.stopMessage)}" placeholder="Сейчас не принимаем заказы"></label>
      </div>
      <div class="card stack">
        <div><h3>Кухня загружена</h3><p class="muted">Гостям предложим время позже, в минутах. Через 2 часа выключится само.</p></div>
        <div class="seg">${[0, 15, 30, 45, 60].map(m => `<button class="btn" data-act="busy" data-min="${m}" aria-pressed="${state.busyNow === m}">${m ? '+' + m : 'Нет'}</button>`).join('')}</div>
      </div>
      <div class="head"><h2>Стоп на блюдо</h2></div>
      <input type="search" data-search class="search" placeholder="Найти блюдо" aria-label="Найти блюдо" enterkeyhint="search">
      ${menuData.map(c => `<div data-group><div class="head"><h3>${esc(c.title)}</h3></div>${c.items.map(i => `<div class="card item line${i.stopped ? ' is-off' : ''}" data-name="${esc(i.name.toLowerCase())}">
        <div class="grow"><b>${esc(i.name)}</b>${i.stopped ? `<span class="muted">${stopText(i)}</span>` : ''}</div>
        ${i.stopped
          ? `<button class="btn btn--small btn--main" data-act="stop" data-id="${i.id}" data-mode="none">Вернуть</button>`
          : `<button class="btn btn--small" data-act="stop" data-id="${i.id}" data-mode="tomorrow">До завтра</button>
             <button class="btn btn--small btn--red" data-act="stop" data-id="${i.id}" data-mode="forever">Стоп</button>`}
      </div>`).join('')}</div>`).join('')}`;
  }

  // ---------- меню ----------
  async function menuPage() {
    menuData = await api('GET', 'menu');
    const priceText = i => i.variants.length ? i.variants.map(v => `${esc(v.label)} — ${money(v.price)}`).join(' · ') : money(i.price) + ' BYN';
    return `<div class="seg">
        <button class="btn btn--main" data-act="item-new">+ Блюдо</button>
        <button class="btn" data-act="cat-new">+ Раздел</button>
        <button class="btn" data-act="ordering" aria-pressed="${ordering}">${ordering ? 'Готово' : 'Порядок'}</button>
      </div>
      <input type="search" data-search class="search" placeholder="Найти блюдо" aria-label="Найти блюдо" enterkeyhint="search">
      ${menuData.map(c => `<div data-group><div class="head"><h2 class="grow">${esc(c.title)}${c.hidden ? ' <span class="tag red">скрыт</span>' : ''}</h2>
          ${ordering ? arrows('categories', c.id) : `<button class="btn btn--small btn--flat" data-act="cat-edit" data-id="${c.id}">Изменить</button>`}
        </div>
        ${c.items.map(i => `<${ordering ? 'div' : `button type="button" data-act="item-edit" data-id="${i.id}"`} class="card item line${i.hidden ? ' is-off' : ''}" data-name="${esc(i.name.toLowerCase())}">
          <span class="grow"><b>${esc(i.name)}</b><span class="muted">${i.hidden ? 'скрыто · ' : ''}${priceText(i)}${i.suggest ? ' · в чеке' : ''}</span></span>
          ${i.photo && !ordering ? `<img class="thumb" src="${esc(i.photo)}" alt="">` : ''}
          ${ordering ? arrows('items', i.id) : '<span class="chev" aria-hidden="true">›</span>'}
        </${ordering ? 'div' : 'button'}>`).join('') || '<p class="muted card">Пока пусто</p>'}</div>`).join('')}`;
  }

  const arrows = (kind, id) => `<button class="btn btn--icon" data-act="move" data-kind="${kind}" data-id="${id}" data-dir="-1" aria-label="Выше">↑</button>
    <button class="btn btn--icon" data-act="move" data-kind="${kind}" data-id="${id}" data-dir="1" aria-label="Ниже">↓</button>`;

  const variantRow = (v = {}) => `<div data-variant data-id="${esc(v.id || '')}">
    <input data-f="label" placeholder="330 мл, соус…" aria-label="Название варианта" maxlength="60" value="${esc(v.label || '')}">
    <input data-f="price" inputmode="decimal" placeholder="Цена" aria-label="Цена варианта" value="${v.price ? v.price / 100 : ''}">
    <button type="button" class="btn btn--icon" data-act="variant-del" aria-label="Убрать вариант">×</button>
  </div>`;

  // окно на весь экран: заголовок и главная кнопка на месте, прокручивается только середина.
  // autofocus на заголовке — чтобы на телефоне сразу не выскакивала клавиатура
  const sheet = (title, body, foot) => `<div class="sheet__head"><h1 tabindex="-1" autofocus>${title}</h1>
      <button type="button" class="btn btn--icon btn--flat" data-act="close" aria-label="Закрыть">×</button></div>
    <div class="sheet__body">${body}</div>
    <div class="sheet__foot">${foot}</div>`;

  function itemForm(item) {
    const i = item || { variants: [], photo: '', category: menuData[0]?.id };
    dialog.innerHTML = `<form class="sheet" data-form="item" data-id="${esc(i.id || '')}" novalidate>${sheet(item ? 'Блюдо' : 'Новое блюдо', `
      <label>Название<input name="name" maxlength="80" value="${esc(i.name)}" required></label>
      <label>Раздел<select name="category">${menuData.map(c => `<option value="${c.id}"${c.id === i.category ? ' selected' : ''}>${esc(c.title)}</option>`).join('')}</select></label>
      <label>Описание<textarea name="desc" rows="3" maxlength="300">${esc(i.desc)}</textarea></label>
      <div class="two">
        <label>Цена, BYN<input name="price" inputmode="decimal" value="${i.price ? i.price / 100 : ''}"></label>
        <label>Вес или объём<input name="weight" maxlength="30" value="${esc(i.weight)}" placeholder="250 г"></label>
      </div>
      <div class="variants"><div><h3>Варианты</h3><p class="muted">Например, соус или объём. Тогда цена берётся у варианта, а общая не нужна.</p></div>
        <div data-variants>${i.variants.map(variantRow).join('')}</div>
        <button type="button" class="btn" data-act="variant-add">+ Вариант</button></div>
      <div class="variants"><h3>Фото</h3>
        <div class="photo"><img class="thumb" data-preview src="${esc(i.photo)}" alt="" ${i.photo ? '' : 'hidden'}>
          <span class="btn grow">Выбрать фото<input type="file" accept="image/*" data-change="photo" aria-label="Выбрать фото"></span>
          <button type="button" class="btn" data-act="photo-del" ${i.photo ? '' : 'hidden'}>Убрать</button></div>
        <input type="hidden" name="photo" value="${esc(i.photo)}"></div>
      <label>КБЖУ (необязательно)<input name="kbju" maxlength="120" value="${esc(i.kbju)}"></label>
      <div><label class="check"><input type="checkbox" name="hot"${i.hot ? ' checked' : ''}>Острое</label>
      <label class="check"><input type="checkbox" name="suggest"${i.suggest ? ' checked' : ''}>Предлагать в чеке к заказу</label>
      <label class="check"><input type="checkbox" name="hidden"${i.hidden ? ' checked' : ''}>Скрыть с сайта</label></div>
      ${item ? `<button type="button" class="btn btn--red" data-act="item-del" data-id="${i.id}">Удалить блюдо</button>` : ''}`,
      '<button class="btn btn--main btn--big">Сохранить</button>')}</form>`;
    dialog.showModal();
  }

  function catForm(cat) {
    const c = cat || {};
    dialog.innerHTML = `<form class="sheet" data-form="cat" data-id="${esc(c.id || '')}" novalidate>${sheet(cat ? 'Раздел меню' : 'Новый раздел', `
      <label>Название<input name="title" maxlength="60" value="${esc(c.title)}" required></label>
      <label>Подпись (необязательно)<input name="note" maxlength="80" value="${esc(c.note)}" placeholder="3 шт."></label>
      <div><label class="check"><input type="checkbox" name="compact"${c.compact ? ' checked' : ''}>Короткий список (напитки, соусы)</label>
      <label class="check"><input type="checkbox" name="hidden"${c.hidden ? ' checked' : ''}>Скрыть с сайта</label></div>
      ${cat ? `<button type="button" class="btn btn--red" data-act="cat-del" data-id="${c.id}">Удалить раздел</button>` : ''}`,
      '<button class="btn btn--main btn--big">Сохранить</button>')}</form>`;
    dialog.showModal();
  }

  // фото с телефона уменьшаем в браузере до загрузки
  async function uploadPhoto(input) {
    const file = input.files[0];
    if (!file) return;
    const form = input.closest('form');
    const save = $('.btn--main', form);
    save.disabled = true;
    try {
      const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
      const k = Math.min(1, 1200 / Math.max(bmp.width, bmp.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(bmp.width * k);
      canvas.height = Math.round(bmp.height * k);
      canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise(r => canvas.toBlob(r, 'image/webp', 0.82));
      const { photo } = await api('POST', 'upload', blob, true);
      form.elements.photo.value = photo;
      const img = $('[data-preview]', form);
      img.src = photo;
      img.hidden = false;
      $('[data-act=photo-del]', form).hidden = false;
      toast('Фото загружено — не забудь «Сохранить»');
    } catch (e) {
      toast(e.name === 'InvalidStateError' || e.name === 'EncodingError' ? 'Этот формат фото не открывается, нужен JPG или PNG' : e.message, true);
    } finally { save.disabled = false; input.value = ''; }
  }

  // ---------- расписание ----------
  async function schedulePage() {
    draft = draft || structuredClone({ week: state.settings.week, closed: state.settings.closed, blocks: state.settings.blocks });
    const s = state.settings;
    return scheduleHtml(s);
  }

  function scheduleHtml(s) {
    const num = (name, label, min, max) => `<label class="rule"><span>${label}</span><input type="number" inputmode="numeric" name="${name}" min="${min}" max="${max}" value="${s[name]}"></label>`;
    const add = d => `<button class="btn btn--icon" data-act="iv-add" data-d="${d}" aria-label="${DAYS[d]}: добавить часы">+</button>`;
    const weekDay = d => draft.week[d].map((iv, n, all) => `<b>${n ? '' : SHORT[d]}</b>
        <input type="time" data-week="${d}" data-n="${n}" data-f="from" value="${iv.from}" aria-label="${DAYS[d]}, с">
        <span>–</span>
        <input type="time" data-week="${d}" data-n="${n}" data-f="to" value="${iv.to}" aria-label="${DAYS[d]}, до">
        <button class="btn btn--icon btn--flat" data-act="iv-del" data-d="${d}" data-n="${n}" aria-label="${DAYS[d]}: убрать">×</button>
        ${n === all.length - 1 ? add(d) : '<span></span>'}`).join('') || `<b>${SHORT[d]}</b><span class="off">самовывоза нет</span>${add(d)}`;
    return `<div class="head"><h2>Часы самовывоза</h2></div>
      <div class="card stack"><p class="muted">Закрытие после полуночи пиши как есть: 13:00 – 02:00. «+» — второй промежуток в тот же день.</p>
        <div class="week">${ORDER.map(weekDay).join('')}</div></div>
      <div class="savebar" id="weekSave" ${weekChanged() ? '' : 'hidden'}><button class="btn btn--main btn--big" data-act="week-save">Сохранить часы</button></div>

      <div class="head"><h2>Санитарные дни и выходные</h2></div>
      <div class="card stack">
        ${draft.closed.map((c, n) => `<div class="line"><div class="grow"><b>${dayLabel(c.date)}.${c.date.slice(0, 4)}</b><br><span class="muted">${esc(c.note || 'выходной')}</span></div>
          <button class="btn btn--small" data-act="closed-del" data-n="${n}">Убрать</button></div>`).join('')}
        <div class="two">
          <label>Дата<input type="date" id="closedDate"></label>
          <label>Причина<input id="closedNote" maxlength="80" placeholder="санитарный день"></label>
        </div>
        <button class="btn" data-act="closed-add">Закрыть этот день</button>
      </div>

      <div class="head"><h2>Запрет по часам</h2></div>
      <div class="card stack">
        ${draft.blocks.map((b, n) => `<div class="line"><div class="grow"><b>${b.date ? dayLabel(b.date) : ORDER.filter(d => b.days.includes(d)).map(d => SHORT[d]).join(', ')}</b><br><span class="muted">${b.from} – ${b.to}</span></div>
          <button class="btn btn--small" data-act="block-del" data-n="${n}">Убрать</button></div>`).join('') || '<p class="muted">Например, пятница 20:00 – 23:00, когда полный зал.</p>'}
        <div class="days">${ORDER.map(d => `<label><input type="checkbox" data-blockday="${d}" aria-label="${DAYS[d]}"><span>${SHORT[d]}</span></label>`).join('')}</div>
        <div class="two">
          <label>С<input type="time" id="blockFrom" value="20:00"></label>
          <label>До<input type="time" id="blockTo" value="23:00"></label>
        </div>
        <label>Или только на одну дату<input type="date" id="blockDate"></label>
        <button class="btn" data-act="block-add">Добавить запрет</button>
      </div>

      <div class="head"><h2>Правила</h2></div>
      <form data-form="rules" class="card stack" novalidate>
        ${num('prepMin', 'Готовим не меньше, мин', 0, 240)}
        ${num('slotLimit', 'Заказов на одно время (0 — без лимита)', 0, 100)}
        ${num('step', 'Шаг времени, мин', 5, 60)}
        ${num('lastOrderMin', 'Последний заказ до закрытия, мин', 0, 180)}
        <button class="btn">Сохранить правила</button>
      </form>`;
  }

  const weekChanged = () => JSON.stringify(draft.week) !== JSON.stringify(state.settings.week);

  function editWeek(change) {
    change(draft);
    const y = scrollY;
    view.innerHTML = scheduleHtml(state.settings);
    scrollTo(0, y);
  }

  // даты и запреты сохраняются сразу
  async function saveDraft(change) {
    const next = structuredClone(draft);
    change(next);
    try {
      await api('PUT', 'settings', next);
      draft = next;
      toast('Сохранено');
    } catch (e) { toast(e.message, true); }
    const y = scrollY;
    await show();
    scrollTo(0, y);
  }

  // ---------- цифры ----------
  async function statsPage() {
    const s = await api('GET', 'stats?period=' + period);
    const bars = (rows, label, value) => {
      const max = Math.max(1, ...rows.map(value));
      return rows.length ? `<ul class="bars">${rows.map(r => `<li><span>${label(r)}</span><b>${value(r)}</b><progress max="${max}" value="${value(r)}"></progress></li>`).join('')}</ul>` : '<p class="muted">Пока нет заказов</p>';
    };
    return `<div class="seg">${[['day', 'Сегодня'], ['week', '7 дней'], ['month', '30 дней']].map(([v, t]) =>
        `<button class="btn" data-act="period" data-v="${v}" aria-pressed="${period === v}">${t}</button>`).join('')}</div>
      <div class="two stats">
        <div class="card stat"><span class="muted">Заказов</span><b>${s.orders}</b></div>
        <div class="card stat"><span class="muted">Выручка, BYN</span><b>${money(s.revenue)}</b></div>
        <div class="card stat"><span class="muted">Средний чек, BYN</span><b>${money(s.average)}</b></div>
        <div class="card stat"><span class="muted">Не состоялось</span><b>${s.lost}</b></div>
      </div>
      <div class="head"><h2>Что берут чаще</h2></div><div class="card">${bars(s.top, r => esc(r.title), r => r.qty)}</div>
      <div class="head"><h2>В какие часы забирают</h2></div><div class="card">${bars(s.hours, r => esc(r.hour) + ':00', r => r.n)}</div>`;
  }

  // ---------- настройки ----------
  async function settingsPage() {
    const part = (id, title, hint, body) => `<details class="card" data-part="${id}"${opened.has(id) ? ' open' : ''}><summary>${title}${hint ? ` <span class="muted">${hint}</span>` : ''}</summary><div class="stack in">${body}</div></details>`;
    const mine = part('password', 'Мой пароль', '', `<form data-form="password" class="stack" novalidate>
        <label>Текущий пароль<input name="current" type="password" autocomplete="current-password"></label>
        <label>Новый пароль, от 10 символов<input name="next" type="password" autocomplete="new-password"></label>
        <button class="btn btn--main">Сменить пароль</button>
      </form>`) + `<div class="line"><p class="muted grow">Ты вошёл как ${esc(me.name)}</p><button class="btn" data-act="logout">Выйти</button></div>`;
    if (me.role !== 'owner') return mine;
    const s = state.settings, tg = state.telegram;
    const [users, banned] = await Promise.all([api('GET', 'users'), api('GET', 'blacklist')]);
    const field = (name, label, extra = '') => `<label>${label}<input name="${name}" value="${esc(s[name])}" ${extra}></label>`;
    if (!tg.chat) opened.add('telegram');
    return part('telegram', 'Telegram', tg.chat ? 'подключён' : 'не настроен', `
        ${tg.token ? '' : '<p class="note">Токен бота не вписан в файл .env на сервере.</p>'}
        ${tg.fixedChat ? '<p class="muted">Группа задана в файле .env на сервере.</p>' : `
        ${tg.chat ? '' : '<p class="muted">Добавь бота в рабочую группу, напиши в ней /start@имя_бота и нажми «Найти группу».</p>'}
        <button class="btn${tg.chat ? '' : ' btn--main'}" data-act="chats">${tg.chat ? 'Сменить группу' : 'Найти группу'}</button><div id="chats" class="stack"></div>`}
        ${tg.chat ? '<button class="btn" data-act="test">Отправить проверку в группу</button>' : ''}`)
      + part('site', 'Телефон, адрес, реквизиты', '', `<form data-form="site" class="stack" novalidate>
        ${field('phone', 'Телефон на сайте', 'type="tel" maxlength="30"')}
        ${field('address', 'Адрес', 'maxlength="120"')}
        ${field('mapUrl', 'Ссылка на карту', 'type="url" maxlength="300"')}
        <label>Реквизиты для страницы о персональных данных<textarea name="operator" rows="3" maxlength="500" placeholder="ИП …, УНП …, адрес">${esc(s.operator)}</textarea></label>
        ${field('operatorEmail', 'Почта для обращений', 'maxlength="100" type="email"')}
        ${field('keepDays', 'Стирать имя и телефон из заказов через, дней', 'type="number" inputmode="numeric" min="7" max="1095"')}
        <button class="btn btn--main">Сохранить</button>
      </form>`)
      + part('users', 'Доступы', String(users.length), `<p class="muted">Сотрудник видит только «Заказы» и «Стоп».</p>
        ${users.map(u => `<div class="person"><div><b>${esc(u.name)}</b> <span class="tag">${u.role === 'owner' ? 'владелец' : 'сотрудник'}</span><br>
            <span class="muted">${esc(u.login)} · устройств: ${u.devices}${u.login === me.login ? ' · это ты' : ''}</span></div>
          ${u.login === me.login ? '' : `<div class="seg"><button class="btn btn--small" data-act="user-reset" data-id="${esc(u.login)}">Новый пароль</button>
          <button class="btn btn--small btn--red" data-act="user-del" data-id="${esc(u.login)}">Закрыть доступ</button></div>`}</div>`).join('')}
        <form data-form="user" class="stack" novalidate>
          <h3>Новый человек</h3>
          <div class="two"><label>Имя<input name="name" maxlength="40" placeholder="Анна, бар"></label>
          <label>Логин латиницей<input name="login" maxlength="30" autocapitalize="none" autocorrect="off" autocomplete="off" placeholder="anna"></label></div>
          <label>Права<select name="role"><option value="staff">Сотрудник</option><option value="owner">Владелец</option></select></label>
          <button class="btn btn--main">Дать доступ</button>
        </form>`)
      + part('ban', 'Чёрный список', banned.length ? String(banned.length) : 'пусто', `<p class="muted">С этих номеров заказать на сайте нельзя.</p>
        ${banned.map(b => `<div class="line"><div class="grow"><b>${phone(b.phone)}</b><br><span class="muted">${esc(b.note)}</span></div>
          <button class="btn btn--small" data-act="unban" data-phone="${esc(b.phone)}">Убрать</button></div>`).join('')}
        <form data-form="ban" class="stack" novalidate>
          <label>Телефон<input name="phone" type="tel" placeholder="+375 29 123-45-67"></label>
          <label>Причина<input name="note" maxlength="120"></label>
          <button class="btn">Добавить номер</button>
        </form>`)
      + part('link', 'Секретный адрес', '', `<p class="muted">Админка открывается только по своей ссылке. Если кто-то уволился или ссылка попала к чужим — смени её.</p>
        <button class="btn" data-act="link">Сменить адрес админки</button>`)
      + mine;
  }

  const STAFF_PAGES = ['orders', 'stop', 'settings'];
  const PAGES = { orders: ordersPage, stop: stopPage, menu: menuPage, schedule: schedulePage, stats: statsPage, settings: settingsPage };

  // ---------- нажатия ----------
  const findItem = id => menuData.flatMap(c => c.items).find(i => i.id === id);

  function showAccess(u) {
    const text = `Вход: ${location.href.split('#')[0]}\nЛогин: ${u.login}\nПароль: ${u.password}`;
    dialog.innerHTML = `<div class="sheet">${sheet('Доступ готов', `
      <p>Пароль показан один раз. Передай лично этому человеку, не в общую группу.</p>
      <textarea rows="6" readonly id="access" aria-label="Данные для входа">${esc(text)}</textarea>`,
      '<button class="btn btn--main btn--big" data-act="copy">Скопировать</button>')}</div>`;
    dialog.showModal();
  }

  const ACTIONS = {
    ordering: () => { ordering = !ordering; return show(); },
    copy: async () => {
      const t = $('#access');
      try { await navigator.clipboard.writeText(t.value); toast('Скопировано'); } catch { t.select(); toast('Выдели и скопируй вручную', true); }
    },
    'user-reset': async b => {
      if (!confirm('Выдать новый пароль? На всех устройствах этого человека вход слетит.')) return;
      let u;
      if (await act(async () => { u = await api('POST', `users/${b.dataset.id}/reset`); }, '')) showAccess(u);
    },
    'user-del': b => { if (confirm('Забрать доступ? Человека сразу выкинет из админки.')) return act(() => api('DELETE', 'users/' + b.dataset.id), 'Доступ закрыт'); },
    link: async () => {
      if (!confirm('Сменить секретный адрес? Старый перестанет работать у всех, новый нужно будет разослать своим.')) return;
      try { const { path } = await api('POST', 'link'); location.replace(`/${path}/#settings`); } catch (e) { toast(e.message, true); }
    },
    logout: async () => { try { await api('POST', 'logout'); } finally { showLogin(); } },
    close: () => dialog.close(),
    today: () => { day = ''; show(); },
    status: b => {
      if (b.dataset.to === 'noshow' && !confirm('Отметить «не забрал»? Номер попадёт в чёрный список.')) return;
      if (b.dataset.to === 'cancelled' && !confirm('Отменить заказ?')) return;
      return act(() => api('POST', `orders/${b.dataset.id}/status`, { status: b.dataset.to }));
    },
    accepting: b => act(() => api('POST', 'stop', { accepting: b.dataset.on === '1', message: $('#stopMessage').value })),
    busy: b => act(() => api('POST', 'busy', { minutes: +b.dataset.min })),
    stop: async b => {
      const y = scrollY;
      await act(() => api('POST', `items/${b.dataset.id}/stop`, { mode: b.dataset.mode }));
      scrollTo(0, y);
    },
    move: async b => {
      const y = scrollY;
      await act(() => api('POST', `${b.dataset.kind}/${b.dataset.id}/move`, { dir: +b.dataset.dir }), '');
      scrollTo(0, y);
    },
    'item-new': () => menuData.length ? itemForm() : toast('Сначала добавь категорию', true),
    'item-edit': b => itemForm(findItem(b.dataset.id)),
    'cat-new': () => catForm(),
    'cat-edit': b => catForm(menuData.find(c => c.id === b.dataset.id)),
    'item-del': async b => {
      if (confirm('Удалить блюдо насовсем? Если оно вернётся позже — лучше скрыть.') &&
        await act(() => api('DELETE', 'items/' + b.dataset.id), 'Удалено')) dialog.close();
    },
    'cat-del': async b => {
      if (confirm('Удалить категорию?') && await act(() => api('DELETE', 'categories/' + b.dataset.id), 'Удалено')) dialog.close();
    },
    'variant-add': () => $('[data-variants]', dialog).insertAdjacentHTML('beforeend', variantRow()),
    'variant-del': b => b.closest('[data-variant]').remove(),
    'photo-del': () => { $('[name=photo]', dialog).value = ''; $('[data-preview]', dialog).hidden = true; $('[data-act=photo-del]', dialog).hidden = true; },
    'iv-add': b => editWeek(d => d.week[+b.dataset.d].push({ from: '13:00', to: '23:00' })),
    'iv-del': b => editWeek(d => d.week[+b.dataset.d].splice(+b.dataset.n, 1)),
    'week-save': () => saveDraft(() => {}),
    'closed-add': () => {
      const date = $('#closedDate').value;
      if (!date) return toast('Выбери дату', true);
      const note = $('#closedNote').value;
      return saveDraft(d => { d.closed = [...d.closed.filter(c => c.date !== date), { date, note }].sort((a, b) => a.date.localeCompare(b.date)); });
    },
    'closed-del': b => saveDraft(d => d.closed.splice(+b.dataset.n, 1)),
    'block-add': () => {
      const date = $('#blockDate').value;
      const days = $$('[data-blockday]:checked').map(c => +c.dataset.blockday);
      if (!date && !days.length) return toast('Выбери дни недели или дату', true);
      const from = $('#blockFrom').value, to = $('#blockTo').value;
      return saveDraft(d => d.blocks.push({ days: date ? [] : days, date, from, to }));
    },
    'block-del': b => saveDraft(d => d.blocks.splice(+b.dataset.n, 1)),
    period: b => { period = b.dataset.v; show(); },
    unban: b => act(() => api('DELETE', 'blacklist/' + b.dataset.phone), 'Номер убран'),
    chats: async () => {
      try {
        const list = await api('GET', 'chats');
        $('#chats').innerHTML = (list.length ? '<p><b>Нашёл. Нажми на свою группу — туда пойдут заказы и коды входа:</b></p>' : '') + list.map(c => `<button class="btn btn--main" data-act="chat" data-id="${esc(c.id)}">✓ Подключить «${esc(c.title)}»</button>`).join('')
          + (list.length ? '' : '<p class="muted">Группа не найдена. Напиши в группе /start@имя_бота и нажми ещё раз.</p>');
      } catch (e) { toast(e.message, true); }
    },
    chat: b => act(async () => { await api('POST', 'chat', { id: b.dataset.id }); await api('POST', 'test'); }, 'Группа подключена, проверь сообщение в Telegram'),
    test: () => act(() => api('POST', 'test'), 'Сообщение отправлено')
  };

  document.addEventListener('click', async e => {
    const b = e.target.closest('[data-act]');
    if (!b || !ACTIONS[b.dataset.act] || b.disabled) return;
    b.disabled = true;   // двойное нажатие не должно выполнить действие дважды
    try { await ACTIONS[b.dataset.act](b); } finally { b.disabled = false; }
  });

  document.addEventListener('submit', async e => {
    const form = e.target.closest('[data-form]');
    if (!form) return;
    e.preventDefault();
    const kind = form.dataset.form, id = form.dataset.id;
    const data = Object.fromEntries(new FormData(form));
    const button = e.submitter;
    if (button) button.disabled = true;
    if (kind === 'item') {
      data.variants = $$('[data-variant]', form).map(r => ({ id: r.dataset.id, label: $('[data-f=label]', r).value, price: $('[data-f=price]', r).value }));
      ['hot', 'suggest', 'hidden'].forEach(k => { data[k] = k in data; });
      if (await act(() => api(id ? 'PUT' : 'POST', id ? 'items/' + id : 'items', data))) dialog.close();
    } else if (kind === 'cat') {
      ['compact', 'hidden'].forEach(k => { data[k] = k in data; });
      if (await act(() => api(id ? 'PUT' : 'POST', id ? 'categories/' + id : 'categories', data))) dialog.close();
    } else if (kind === 'rules' || kind === 'site') {
      await act(() => api('PUT', 'settings', data));
    } else if (kind === 'ban') {
      await act(() => api('POST', 'blacklist', data), 'Номер добавлен');
    } else if (kind === 'user') {
      let u;
      if (await act(async () => { u = await api('POST', 'users', data); }, '')) showAccess(u);
    } else if (kind === 'password') {
      try {
        const session = await api('POST', 'password', data);
        csrf = session.csrf;
        form.reset();
        toast('Пароль изменён. На других устройствах нужно войти заново');
      } catch (ex) { toast(ex.message, true); }
    }
    if (button) button.disabled = false;
  });

  document.addEventListener('change', e => {
    const t = e.target;
    if (t.dataset.change === 'day') { day = t.value === state.today ? '' : t.value; show(); }
    if (t.dataset.change === 'photo') uploadPhoto(t);
    if (t.dataset.week !== undefined && t.value) draft.week[+t.dataset.week][+t.dataset.n][t.dataset.f] = t.value;
    if (t.dataset.week !== undefined) $('#weekSave').hidden = !weekChanged();
  });

  document.addEventListener('input', e => {
    if (!e.target.matches('[data-search]')) return;
    query = e.target.value;
    search();
  });

  document.addEventListener('toggle', e => {
    const id = e.target.dataset?.part;
    if (id) opened[e.target.open ? 'add' : 'delete'](id);
  }, true);

  // новые заказы появляются сами
  setInterval(() => {
    if (csrf && !document.hidden && tab() === 'orders' && !dialog.open && document.activeElement?.tagName !== 'INPUT') show();
  }, 15000);

  me = { role: 'staff' };
  api('GET', 'me').then(start).catch(showLogin);
})();
