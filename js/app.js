(function () {
  'use strict';
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const money = n => (Math.round(n * 100) / 100).toLocaleString('ru-RU', { maximumFractionDigits: 2 });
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
      <div><h2 id="cart-title">Чек</h2><p>MAD · самовывоз · Замковая, 10</p></div>
      <button type="button" class="cart__close" data-close aria-label="Закрыть">×</button>
    </div>
    <div class="cart__scroll">
      <ul class="cart__list" data-lines></ul>
      <p class="cart__sum" data-sum><span>Итого</span><b><span data-total>0</span> BYN</b></p>
      <div class="cart__empty" data-empty>
        <p>Чек пока пустой</p>
        ${page === 'menu'
          ? '<button class="btn btn--orange" type="button" data-close>К меню</button>'
          : '<a class="btn btn--orange" href="menu">Открыть меню</a>'}
      </div>
      <form class="order" data-form novalidate hidden>
        <label>Имя<input name="name" autocomplete="given-name" maxlength="40" required></label>
        <label>Телефон<input name="phone" type="tel" autocomplete="tel" placeholder="+375 29 123-45-67" maxlength="24" required></label>
        <label>Когда заберёшь<select name="time" required></select></label>
        <label>Комментарий<textarea name="comment" rows="2" maxlength="300" placeholder="без лука, вкус сока, аллергии"></textarea></label>
        <input class="trap" name="website" tabindex="-1" autocomplete="off" aria-hidden="true">
        <label class="check"><input type="checkbox" name="consent" required><span>Согласен на <a href="privacy" target="_blank">обработку персональных данных</a></span></label>
        <p class="order__error" data-error role="alert"></p>
        <button class="btn btn--orange order__send" type="submit">Отправить на кухню</button>
        <p class="order__hint">Оплата на месте. Онлайн ничего не списываем</p>
      </form>
      <div class="success" data-success hidden></div>
    </div>
  </dialog>`);

  const items = new Map();
  let cart = store.get();
  let orderKey = null;
  const dialog = $('[data-cart]');
  const form = $('[data-form]');
  const success = $('[data-success]');
  const priceOf = (item, v) => item.variants ? item.variants[v].price : item.price;

  // ---------- меню ----------
  function dish(item) {
    const variants = item.variants ? `<div class="dish__variants" role="radiogroup" aria-label="Вариант">${item.variants.map((v, i) =>
      `<label><input type="radio" name="v-${item.id}" value="${i}"${i ? '' : ' checked'}><span>${esc(v.label)}</span></label>`).join('')}</div>` : '';
    return `<li class="dish" data-id="${item.id}">
      <h3>${esc(item.name)}${item.weight ? `<span>${esc(item.weight)}</span>` : ''}${item.hot ? '<i class="hot">острое</i>' : ''}</h3>
      ${item.desc ? `<p class="dish__desc">${esc(item.desc)}</p>` : ''}
      ${item.kbju ? `<p class="dish__kbju">${esc(item.kbju)}</p>` : ''}
      ${variants}
      <div class="dish__buy"><span class="dish__price">${money(priceOf(item, 0))}</span>
      <button class="add" type="button" aria-label="В чек: ${esc(item.name)}">+</button></div>
    </li>`;
  }

  const HITS = [
    ['s-bbq', 'bbq', 'Слайдеры со щеками BBQ'],
    ['sw-buffalo', 'sandwich', 'Сэндвич с курицей буффало'],
    ['t-smash', 'tacos', 'Смэш-тако с гуакамоле']
  ];

  function render(menu) {
    menu.forEach(c => c.items.forEach(i => items.set(i.id, i)));
    const menuEl = $('[data-menu]');
    if (menuEl) {
      $('[data-tabs]').innerHTML = menu.map(c => `<a href="#${c.id}">${esc(c.title)}</a>`).join('');
      menuEl.innerHTML = menu.map(c => `<section class="cat${c.compact ? ' cat--compact' : ''}" id="${c.id}">
        <h2>${esc(c.title)}${c.note ? `<small>${esc(c.note)}</small>` : ''}</h2>
        <ul class="cat__list">${c.items.map(dish).join('')}</ul></section>`).join('');
      spy();
    }
    const hitsEl = $('[data-hits]');
    if (hitsEl) {
      hitsEl.innerHTML = HITS.map(([id, img, title]) => {
        const it = items.get(id);
        return `<article class="tile" data-id="${id}">
          <img src="img/${img}.webp" alt="" loading="lazy">
          <span class="tile__price">${money(priceOf(it, 0))}<small>BYN</small></span>
          <div class="tile__body"><h3>${esc(title)}</h3><button class="add" type="button" aria-label="В чек: ${esc(title)}">+</button></div>
        </article>`;
      }).join('') + `<a class="tile tile--cta" href="menu"><span class="mono">${items.size} позиций · бургеры, тако, сэндвичи, кофе</span><b>Вся менюха →</b></a>`;
    }

    cart = cart.filter(r => {
      const it = items.get(r.id);
      return it && (!it.variants || it.variants[r.variant]) && r.qty > 0;
    });
    renderCart();
    const anchor = location.hash && document.getElementById(location.hash.slice(1));
    if (anchor) anchor.scrollIntoView({ behavior: 'instant' });
  }

  function spy() {
    const tabs = $('[data-tabs]');
    const io = new IntersectionObserver(entries => {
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
    if (!e.target.name?.startsWith('v-')) return;
    const li = e.target.closest('.dish');
    $('.dish__price', li).textContent = money(priceOf(items.get(li.dataset.id), +e.target.value));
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
      const it = items.get(r.id), v = it.variants?.[r.variant];
      return `<li class="row" data-i="${i}">
        <div><b>${esc(it.name)}</b>${v ? `<small>${esc(v.label)}</small>` : ''}</div>
        <div class="row__sum">${money(priceOf(it, r.variant) * r.qty)}</div>
        <div class="qty"><button type="button" data-d="-1" aria-label="Убрать одну">−</button><span>${r.qty}</span><button type="button" data-d="1" aria-label="Добавить ещё">+</button></div>
      </li>`;
    }).join('');
  }

  document.addEventListener('click', e => {
    const add = e.target.closest('.add');
    if (add) {
      const box = add.closest('[data-id]');
      const checked = $('input:checked', box);
      success.hidden = true;
      change(box.dataset.id, checked ? +checked.value : 0, 1);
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
    if (e.target.closest('[data-open-cart]')) {
      fillSlots();
      dialog.showModal();
      document.body.style.overflow = 'hidden';
    }
    if (e.target.closest('[data-close]') || e.target === dialog) dialog.close();
  });
  dialog.addEventListener('close', () => {
    document.body.style.overflow = '';
    if (!success.hidden) { success.hidden = true; renderCart(); }
  });

  // ---------- оформление ----------
  function fillSlots() {
    const sel = form.elements.time, prev = sel.value;
    const list = Hours.slots(new Date());
    sel.innerHTML = list.map(s => `<option value="${s.value}">${s.label}</option>`).join('') || '<option value="">сейчас не принимаем</option>';
    if (list.some(s => s.value === prev)) sel.value = prev;
  }

  form.addEventListener('submit', async e => {
    e.preventDefault();
    const err = $('[data-error]'), btn = $('.order__send');
    const f = Object.fromEntries(new FormData(form));
    const digits = (f.phone || '').replace(/\D/g, '');
    err.textContent = '';
    if ((f.name || '').trim().length < 2) { err.textContent = 'Напиши, как тебя зовут'; return form.elements.name.focus(); }
    if (!/^(375|80)(25|29|33|44)\d{7}$/.test(digits)) { err.textContent = 'Проверь номер: +375 29 123-45-67'; return form.elements.phone.focus(); }
    if (!f.consent) { err.textContent = 'Нужно согласие на обработку данных'; return form.elements.consent.focus(); }

    if (location.hostname.endsWith('github.io')) {
      err.textContent = 'Это демо-версия сайта: заказы здесь не принимаются. Позвони: +375 29 818-12-00';
      return;
    }
    orderKey = orderKey || (Date.now().toString(36) + Math.random().toString(36).slice(2, 10));
    btn.disabled = true;
    try {
      const res = await fetch('api/order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...f, consent: true, key: orderKey, items: cart }),
        signal: AbortSignal.timeout(15000)
      });
      const data = await res.json();
      if (!res.ok) { if (res.status === 422) fillSlots(); throw new Error(data.error || 'Не получилось отправить'); }
      showSuccess(data);
    } catch (ex) {
      err.textContent = ex.name === 'TimeoutError' || ex instanceof TypeError || ex instanceof SyntaxError
        ? 'Нет связи. Попробуй ещё раз или позвони: +375 29 818-12-00'
        : ex.message;
    } finally { btn.disabled = false; }
  });

  function showSuccess(d) {
    const note = d.delivery === 'sent' ? '<p>Кухня уже знает. Плати на месте.</p>'
      : d.delivery === 'test' ? '<p class="warn">Тестовый режим: заказ сохранён, но в бар не отправлен.</p>'
      : '<p class="warn">Заказ сохранён, но уведомление не дошло. Позвони: <a href="tel:+375298181200">+375 29 818-12-00</a></p>';
    success.innerHTML = `<span class="success__stamp">Принято</span><h3>Заказ ${esc(d.id)}</h3>
      ${d.time ? `<p>Забрать ${esc(d.time)} · ${money(d.total)} BYN</p>` : ''}${note}
      <button type="button" class="btn btn--orange" data-close>Окей</button>`;
    success.hidden = false;
    cart = [];
    orderKey = null;
    form.reset();
    renderCart();
    $('.cart__scroll').scrollTop = 0;
  }

  // ---------- часы ----------
  function renderHours() {
    const now = new Date();
    const st = Hours.status(now);
    $$('[data-status]').forEach(el => {
      el.classList.toggle('is-open', st.open);
      el.textContent = st.open
        ? (st.kind === 'breakfast' ? 'Завтраки до ' : 'Открыто до ') + st.until
        : 'Закрыто · откроемся в ' + st.opens;
    });

    const body = $('[data-hours]');
    if (body) {
      // ночь после полуночи относится к вчерашней смене
      const m = Hours.minsk(new Date(now.getTime() - 3 * 3600e3));
      const names = ['Воскресенье', 'Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота'];
      const fmt = n => String(Math.floor(n / 60) % 24).padStart(2, '0') + ':' + String(n % 60).padStart(2, '0');
      body.innerHTML = Array.from({ length: 7 }, (_, i) => {
        const d = new Date(m.getTime() + i * 864e5);
        const text = Hours.shifts(d).map(s => `${fmt(s.from)}–${fmt(s.to)}`).join(', ');
        return `<tr${i ? '' : ' class="today"'}><th scope="row">${i ? names[d.getUTCDay()] : 'Сегодня'}</th><td>${text}</td></tr>`;
      }).join('');
    }

    const num = $('[data-days]');
    if (num) {
      const days = Math.round((Date.parse(Hours.BREAKFAST_FROM) - Date.parse(Hours.minsk(now).toISOString().slice(0, 10))) / 864e5);
      const word = n => (n % 10 === 1 && n % 100 !== 11) ? 'день' : ([2, 3, 4].includes(n % 10) && ![12, 13, 14].includes(n % 100)) ? 'дня' : 'дней';
      num.hidden = days <= 0;
      num.textContent = days;
      $('[data-days-label]').textContent = days > 0 ? `${word(days)} до завтраков` : 'завтраки по будням';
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
  renderHours();
  setInterval(renderHours, 60e3);
  fetch('data/menu.json')
    .then(r => { if (!r.ok) throw new Error(r.status); return r.json(); })
    .then(render)
    .catch(() => {
      const el = $('[data-menu]') || $('[data-hits]');
      if (el) el.innerHTML = '<p class="mono">Меню не загрузилось. Обнови страницу или позвони: <a href="tel:+375298181200">+375 29 818-12-00</a></p>';
    });
})();
