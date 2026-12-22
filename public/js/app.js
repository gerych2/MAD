(function () {
  'use strict';
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const money = kop => (kop / 100).toLocaleString('ru-RU', { maximumFractionDigits: 2 });   // цены приходят в копейках
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const page = document.body.dataset.page;
  const store = {
    get() { try { return JSON.parse(localStorage.getItem('mad-cart')) || []; } catch { return []; } },
    set(v) { try { localStorage.setItem('mad-cart', JSON.stringify(v)); } catch { /* приватный режим */ } }
  };

  // ---------- чек (одна разметка на все страницы) ----------
  document.body.insertAdjacentHTML('beforeend', `
  <button class="dock" type="button" data-open-cart hidden><span>Мой чек · <span data-count>0</span></span><b><span data-total>0</span> BYN</b></button>
  <dialog class="cart" data-cart aria-labelledby="cart-title">
    <div class="cart__head">
      <div><h2 id="cart-title">Чек</h2><p>MAD · самовывоз</p></div>
      <button type="button" class="cart__close" data-close aria-label="Закрыть">×</button>
    </div>
    <div class="cart__scroll">
      <p class="cart__note" data-note role="status"></p>
      <ul class="cart__list" data-lines></ul>
      <div class="upsell" data-upsell hidden></div>
      <p class="cart__sum" data-sum><span>Итого</span><b><span data-total>0</span> BYN</b></p>
      <div class="cart__empty" data-empty>
        <p>Чек пока пустой</p>
        ${page === 'menu'
          ? '<button class="btn btn--orange" type="button" data-close>К меню</button>'
          : '<a class="btn btn--orange" href="menu">Открыть меню</a>'}
      </div>
      <form class="order" data-form novalidate hidden>
        <label>Имя<input name="name" autocomplete="given-name" enterkeyhint="next" maxlength="40" required></label>
        <label>Телефон<input name="phone" type="tel" inputmode="tel" enterkeyhint="next" autocomplete="tel" placeholder="+375 29 123-45-67" maxlength="24" required></label>
        <label>Когда заберёшь<select name="time" required></select></label>
        <label>Комментарий<textarea name="comment" rows="2" maxlength="300" placeholder="без лука, вкус сока, аллергии"></textarea></label>
        <input class="trap" name="website" tabindex="-1" autocomplete="off" aria-hidden="true">
        <label class="check"><input type="checkbox" name="consent" required><span>Согласен на <a href="privacy" target="_blank">обработку персональных данных</a></span></label>
        <p class="order__error" data-error role="alert"></p>
        <p class="order__closed" data-closed hidden></p>
        <button class="btn btn--orange order__send" type="submit"><span>Заказать · <span data-total>0</span> BYN</span></button>
        <p class="order__hint">Оплата на месте. Онлайн ничего не списываем</p>
      </form>
      <div class="success" data-success hidden></div>
    </div>
  </dialog>`);

  const items = new Map();
  let cart = store.get();
  let orderKey = null;
  let info = null, menuData = null, menuJson = '';
  let phoneText = '+375 29 818-12-00';
  const dialog = $('[data-cart]');
  const form = $('[data-form]');
  const success = $('[data-success]');
  const variantOf = (item, v) => item.variants.find(x => x.id === v);
  const priceOf = (item, v) => item.variants.length ? (variantOf(item, v) || item.variants[0]).price : item.price;
  const telHref = () => 'tel:+' + phoneText.replace(/\D/g, '');

  // ---------- меню ----------
  function dish(item) {
    const variants = item.variants.length ? `<div class="dish__variants" role="radiogroup" aria-label="Вариант">${item.variants.map((v, i) =>
      `<label><input type="radio" name="v-${item.id}" value="${v.id}"${i ? '' : ' checked'}><span>${esc(v.label)}</span></label>`).join('')}</div>` : '';
    return `<li class="dish${item.stopped ? ' dish--off' : ''}${item.photo ? ' dish--photo' : ''}" data-id="${item.id}">
      ${item.photo ? `<img class="dish__photo" src="${esc(item.photo)}" alt="" loading="lazy">` : ''}
      <h3>${esc(item.name)}${item.weight ? `<span>${esc(item.weight)}</span>` : ''}${item.hot ? '<i class="hot">острое</i>' : ''}</h3>
      ${item.desc ? `<p class="dish__desc">${esc(item.desc)}</p>` : ''}
      ${item.kbju ? `<p class="dish__kbju">${esc(item.kbju)}</p>` : ''}
      ${variants}
      <div class="dish__buy"><span class="dish__price">${money(priceOf(item))}</span>
      ${item.stopped ? '<span class="dish__off">закончилось</span>' : `<button class="add" type="button" aria-label="В чек: ${esc(item.name)}">+</button>`}</div>
    </li>`;
  }

  const HITS = [
    ['s-bbq', 'bbq'],
    ['sw-buffalo', 'sandwich'],
    ['t-smash', 'tacos']
  ];

  function render(menu) {
    menuData = menu;
    items.clear();
    menu.forEach(c => c.items.forEach(i => items.set(i.id, i)));
    const menuEl = $('[data-menu]');
    if (menuEl) {
      const picked = $$('.dish__variants input:checked').map(i => [i.name, i.value]);
      $('[data-tabs]').innerHTML = menu.map(c => `<a href="#${c.id}">${esc(c.title)}</a>`).join('');
      menuEl.innerHTML = menu.map(c => `<section class="cat${c.compact ? ' cat--compact' : ''}" id="${c.id}">
        <h2>${esc(c.title)}${c.note ? `<small>${esc(c.note)}</small>` : ''}</h2>
        <ul class="cat__list">${c.items.map(dish).join('')}</ul></section>`).join('');
      // меню обновляется на лету — выбранные гостем варианты не сбрасываем
      picked.forEach(([name, value]) => {
        const input = $$(`input[name="${name}"]`, menuEl).find(i => i.value === value);
        if (input) { input.checked = true; showPrice(input); }
      });
      spy();
    }
    const hitsEl = $('[data-hits]');
    if (hitsEl) {
      hitsEl.innerHTML = HITS.filter(([id]) => items.has(id) && !items.get(id).stopped).map(([id, img]) => {
        const it = items.get(id);
        return `<article class="tile" data-id="${id}">
          <img src="${esc(it.photo || `img/${img}.webp`)}" alt="" loading="lazy">
          <span class="tile__price">${money(priceOf(it))}<small>BYN</small></span>
          <div class="tile__body"><h3>${esc(it.name)}</h3><button class="add" type="button" aria-label="В чек: ${esc(it.name)}">+</button></div>
        </article>`;
      }).join('') + `<a class="tile tile--cta" href="menu"><span class="mono">${items.size} позиций · бургеры, тако, сэндвичи, кофе</span><b>Вся менюха →</b></a>`;
    }
    clean();
    renderCart();
  }

  // убираем из корзины то, что пропало из меню или закончилось
  function clean() {
    const before = cart.length;
    cart = cart.filter(r => {
      const it = items.get(r.id);
      return it && !it.stopped && r.qty > 0 && (it.variants.length ? variantOf(it, r.variant) : r.variant === null);
    });
    if (cart.length < before) {
      orderKey = null;
      $('[data-note]').textContent = 'Часть блюд закончилась или изменилась — убрали их из чека';
    }
  }

  function showPrice(input) {
    const li = input.closest('.dish');
    $('.dish__price', li).textContent = money(priceOf(items.get(li.dataset.id), input.value));
  }

  function spy() {
    const tabs = $('[data-tabs]');
    spy.io?.disconnect();
    const io = spy.io = new IntersectionObserver(entries => {
      entries.filter(e => e.isIntersecting).forEach(e => {
        $$('a', tabs).forEach(a => {
          const on = a.getAttribute('href') === '#' + e.target.id;
          a.classList.toggle('is-active', on);
          if (on) tabs.scrollTo({ left: a.offsetLeft - tabs.clientWidth / 2 + a.offsetWidth / 2, behavior: 'smooth' });
        });
      });
    }, { rootMargin: '-30% 0px -65% 0px' });
    $$('.cat').forEach(c => io.observe(c));
  }

  document.addEventListener('change', e => {
    if (e.target.name?.startsWith('v-')) showPrice(e.target);
  });

  // ---------- корзина ----------
  const total = () => cart.reduce((s, r) => s + priceOf(items.get(r.id), r.variant) * r.qty, 0);

  function change(id, variant, delta) {
    let row = cart.find(r => r.id === id && r.variant === variant);
    if (!row) { if (delta < 0) return; row = { id, variant, qty: 0 }; cart.push(row); }
    row.qty = Math.min(20, row.qty + delta);
    cart = cart.filter(r => r.qty > 0);
    orderKey = null;
    renderCart();
  }

  function renderCart() {
    if (!menuData) return;   // пока меню не пришло, сохранённую корзину не трогаем
    store.set(cart);
    const count = cart.reduce((s, r) => s + r.qty, 0);
    $$('[data-count]').forEach(e => e.textContent = count);
    $$('[data-total]').forEach(e => e.textContent = money(total()));
    $('.dock').hidden = !count;
    const done = !success.hidden;
    $('[data-empty]').hidden = !!count || done;
    $('[data-sum]').hidden = !count;
    form.hidden = !count;
    $('[data-lines]').innerHTML = cart.map((r, i) => {
      const it = items.get(r.id), v = variantOf(it, r.variant);
      return `<li class="row" data-i="${i}">
        <div><b>${esc(it.name)}</b>${v ? `<small>${esc(v.label)}</small>` : ''}</div>
        <div class="row__sum">${money(priceOf(it, r.variant) * r.qty)}</div>
        <div class="qty"><button type="button" data-d="-1" aria-label="Убрать одну">−</button><span>${r.qty}</span><button type="button" data-d="1" aria-label="Добавить ещё">+</button></div>
      </li>`;
    }).join('');

    // «добавить соус или фри?» — что предлагать, отмечают в админке
    const offer = [...items.values()].filter(i => i.suggest && !i.stopped && !cart.some(r => r.id === i.id)).slice(0, 4);
    const up = $('[data-upsell]');
    up.hidden = !count || !offer.length;
    up.innerHTML = '<p>Добавить соус или фри?</p>' + offer.map(i => `<button type="button" data-suggest="${i.id}">
      <span>+ ${esc(i.name)}${i.variants.length ? ` · ${esc(i.variants[0].label)}` : ''}</span><b>${money(priceOf(i))}</b></button>`).join('');
  }

  document.addEventListener('click', e => {
    const add = e.target.closest('.add');
    if (add) {
      const box = add.closest('[data-id]');
      const checked = $('input:checked', box);
      success.hidden = true;
      change(box.dataset.id, checked ? checked.value : items.get(box.dataset.id).variants[0]?.id ?? null, 1);
      add.classList.add('done');
      add.textContent = '✓';
      clearTimeout(add.timer);
      add.timer = setTimeout(() => { add.classList.remove('done'); add.textContent = '+'; }, 900);
      const btn = $('.cartbtn');
      btn.classList.remove('bump'); void btn.offsetWidth; btn.classList.add('bump');
      return;
    }
    const q = e.target.closest('[data-d]');
    if (q) {
      const r = cart[+q.closest('.row').dataset.i];
      change(r.id, r.variant, +q.dataset.d);
      return;
    }
    const extra = e.target.closest('[data-suggest]');
    if (extra) {
      const it = items.get(extra.dataset.suggest);
      change(it.id, it.variants[0]?.id ?? null, 1);
      return;
    }
    if (e.target.closest('[data-open-cart]')) {
      refresh();
      dialog.showModal();
      document.body.style.overflow = 'hidden';
    }
    if (e.target.closest('[data-close]') || e.target === dialog) dialog.close();
  });
  dialog.addEventListener('close', () => {
    document.body.style.overflow = '';
    $('[data-note]').textContent = '';
    if (!success.hidden) { success.hidden = true; renderCart(); }
  });

  // ---------- оформление ----------
  function fillSlots() {
    const sel = form.elements.time, prev = sel.value;
    const list = info.slots;
    sel.innerHTML = list.map(s => `<option value="${s.value}">${s.label}</option>`).join('') || '<option value="">свободного времени нет</option>';
    if (list.some(s => s.value === prev)) sel.value = prev;
  }

  // номер начинается с +375 сам: на телефоне остаётся набрать 9 цифр
  form.elements.phone.addEventListener('focus', e => { if (!e.target.value) e.target.value = '+375 '; });
  form.elements.phone.addEventListener('blur', e => { if (e.target.value.trim() === '+375') e.target.value = ''; });

  form.addEventListener('submit', async e => {
    e.preventDefault();
    const err = $('[data-error]'), btn = $('.order__send');
    const f = Object.fromEntries(new FormData(form));
    let digits = (f.phone || '').replace(/\D/g, '');
    if (digits.startsWith('80')) digits = '375' + digits.slice(2);
    err.textContent = '';
    if ((f.name || '').trim().length < 2) { err.textContent = 'Напиши, как тебя зовут'; return form.elements.name.focus(); }
    if (!/^375(25|29|33|44)\d{7}$/.test(digits)) { err.textContent = 'Проверь номер: +375 29 123-45-67'; return form.elements.phone.focus(); }
    if (!f.time) { err.textContent = 'Сейчас нет свободного времени для самовывоза'; return; }
    if (!f.consent) { err.textContent = 'Нужно согласие на обработку данных'; return form.elements.consent.focus(); }

    // тот же ключ при повторной отправке — чтобы при плохой связи не получилось два заказа
    orderKey = orderKey || (Date.now().toString(36) + Math.random().toString(36).slice(2, 10));
    btn.disabled = true;
    try {
      const res = await fetch('api/order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...f, consent: true, key: orderKey, items: cart, total: total() }),
        signal: AbortSignal.timeout(20000)
      });
      const data = await res.json();
      if (!res.ok) {
        if (data.code) await refresh();
        const fail = new Error(data.error || 'Не получилось отправить');
        fail.shown = true;
        throw fail;
      }
      showSuccess(data);
    } catch (ex) {
      err.textContent = ex.shown ? ex.message : 'Нет связи. Попробуй ещё раз или позвони: ' + phoneText;
    } finally { btn.disabled = false; }
  });

  function showSuccess(d) {
    const call = `<a href="${telHref()}">${esc(phoneText)}</a>`;
    const note = d.delivery === 'sent' ? '<p>Кухня уже знает. Плати на месте.</p>'
      : d.delivery === 'test' ? '<p class="warn">Тестовый режим: заказ сохранён, но в бар не отправлен.</p>'
      : `<p class="warn">Заказ принят, но уведомление на кухню задерживается. Лучше позвони: ${call}</p>`;
    success.innerHTML = `<span class="success__stamp">Принято</span><h3>Заказ ${esc(d.code)}</h3>
      ${d.time ? `<p>Забрать ${esc(d.time)} · ${money(d.total)} BYN</p>` : ''}${note}
      <button type="button" class="btn btn--orange" data-close>Окей</button>`;
    success.hidden = false;
    cart = [];
    orderKey = null;
    form.reset();
    $('[data-note]').textContent = '';
    renderCart();
    $('.cart__scroll').scrollTop = 0;
  }

  // ---------- что сейчас говорит админка ----------
  function applyInfo() {
    phoneText = info.phone || phoneText;
    $$('[data-status]').forEach(el => {
      el.classList.toggle('is-open', info.status.open && info.accepting);
      el.textContent = info.accepting ? info.status.text + (info.busy ? ` · кухня загружена, +${info.busy} мин` : '') : info.message;
    });
    $$('[data-phone]').forEach(el => { el.href = telHref(); el.textContent = phoneText; });
    $$('[data-address]').forEach(el => { el.textContent = info.address; });
    $$('[data-map]').forEach(el => { if (info.mapUrl) el.href = info.mapUrl; });

    const closed = $('[data-closed]');
    closed.hidden = info.accepting;
    closed.textContent = info.message;
    $('.order__send').hidden = !info.accepting;
    fillSlots();

    const body = $('[data-hours]');
    if (body) {
      const names = ['Воскресенье', 'Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота'];
      const local = Date.now();   // ночь после полуночи — ещё вчерашняя смена
      body.innerHTML = Array.from({ length: 7 }, (_, i) => {
        const d = new Date(local + i * 864e5);
        const off = info.closed.find(c => c.date === d.toISOString().slice(0, 10));
        const text = off ? esc(off.note || 'выходной') : info.week[d.getUTCDay()].map(s => `${s.from}–${s.to}`).join(', ') || 'выходной';
        return `<tr${i ? '' : ' class="today"'}><th scope="row">${i ? names[d.getUTCDay()] : 'Сегодня'}</th><td>${text}</td></tr>`;
      }).join('');
    }
  }

  const get = url => fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(10000) })
    .then(r => { if (!r.ok) throw new Error(r.status); return r.json(); });

  async function refresh() {
    try {
      const [menu, fresh] = await Promise.all([get('api/menu'), get('api/info')]);
      info = fresh;
      const json = JSON.stringify(menu);
      if (json !== menuJson) {
        const first = !menuJson;
        menuJson = json;
        render(menu);
        const anchor = first && location.hash && document.getElementById(location.hash.slice(1));
        if (anchor) anchor.scrollIntoView({ behavior: 'instant' });
      }
      applyInfo();
    } catch {
      const el = !menuData && ($('[data-menu]') || $('[data-hits]'));
      if (el) el.innerHTML = `<p class="mono">Меню не загрузилось. Обнови страницу или позвони: <a href="${telHref()}">${esc(phoneText)}</a></p>`;
    }
  }

  // ---------- движение ----------
  function reveal() {
    if (!('IntersectionObserver' in window) || reduce) return;
    document.documentElement.classList.add('js');
    const io = new IntersectionObserver(es => es.forEach(e => {
      if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); }
    }), { threshold: 0.15 });
    $$('.reveal').forEach(el => io.observe(el));
  }

  // фото на первом экране листаются как плёнка; под курсором — быстрее
  function flip() {
    const box = $('[data-flip]');
    if (!box) return;
    const imgs = $$('img', box), cap = $('[data-flip-cap]', box);
    let i = 0, fast = false, t;
    const pad = n => String(n).padStart(2, '0');
    const show = () => {
      imgs.forEach((im, k) => im.classList.toggle('is-on', k === i));
      cap.textContent = `${pad(i + 1)} / ${pad(imgs.length)}`;
    };
    const next = () => { i = (i + 1) % imgs.length; show(); };
    const loop = () => { clearTimeout(t); if (!reduce) t = setTimeout(() => { next(); loop(); }, fast ? 380 : 1800); };
    box.addEventListener('pointerenter', e => { if (e.pointerType === 'mouse') { fast = true; next(); loop(); } });
    box.addEventListener('pointerleave', () => { fast = false; loop(); });
    box.addEventListener('click', () => { next(); loop(); });
    loop();
  }

  // наклейки можно двигать
  function stickers() {
    $$('.drag').forEach(el => {
      let sx = 0, sy = 0, ox = 0, oy = 0, on = false;
      el.addEventListener('pointerdown', e => {
        on = true; sx = e.clientX - ox; sy = e.clientY - oy;
        el.setPointerCapture(e.pointerId); el.classList.add('held'); e.preventDefault();
      });
      el.addEventListener('pointermove', e => {
        if (!on) return;
        ox = e.clientX - sx; oy = e.clientY - sy;
        el.style.translate = `${ox}px ${oy}px`;
      });
      const up = () => { on = false; el.classList.remove('held'); };
      el.addEventListener('pointerup', up);
      el.addEventListener('pointercancel', up);
    });
  }

  // лента кренится от скорости прокрутки
  function tape() {
    const t = $('.tape');
    if (!t || reduce) return;
    let last = scrollY, v = 0, raf = 0;
    const step = () => {
      const d = scrollY - last; last = scrollY;
      v += (Math.max(-10, Math.min(10, d * 0.35)) - v) * 0.18;
      t.style.setProperty('--skew', v.toFixed(2) + 'deg');
      raf = Math.abs(v) > 0.05 || d ? requestAnimationFrame(step) : 0;
    };
    addEventListener('scroll', () => { if (!raf) raf = requestAnimationFrame(step); }, { passive: true });
  }

  // плёнку можно тянуть мышью
  function film() {
    const f = $('.film');
    if (!f) return;
    let x = null, left = 0;
    f.addEventListener('pointerdown', e => {
      if (e.pointerType !== 'mouse') return;
      x = e.clientX; left = f.scrollLeft; f.classList.add('dragging'); f.setPointerCapture(e.pointerId);
    });
    f.addEventListener('pointermove', e => { if (x !== null) f.scrollLeft = left - (e.clientX - x); });
    const stop = () => { x = null; f.classList.remove('dragging'); };
    f.addEventListener('pointerup', stop);
    f.addEventListener('pointercancel', stop);
  }

  reveal(); flip(); stickers(); tape(); film();
  refresh();
  setInterval(() => { if (!document.hidden) refresh(); }, 60e3);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
})();
