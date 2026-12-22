// реквизиты берутся из админки, чтобы не править страницу руками
fetch('api/info').then(r => r.json()).then(info => {
  const set = (sel, text) => { const el = document.querySelector(sel); if (el && text) el.textContent = text; };
  set('[data-operator]', info.operator);
  set('[data-email]', info.operatorEmail);
  set('[data-keep]', String(info.keepDays));
  if (info.operator && info.operatorEmail) document.querySelector('[data-draft]').hidden = true;
});
