// Часы работы. Один файл и для браузера, и для сервера.
// Время всегда минское (UTC+3, без переходов на летнее).
(function (root) {
  'use strict';
  var BREAKFAST_FROM = '2026-12-15'; // с этой даты по будням завтраки и сиеста
  var PREP_MIN = 30;                 // минимум на приготовление
  var STEP = 15;                     // шаг времени самовывоза
  var LAST_ORDER = 30;               // за сколько минут до закрытия перестаём принимать

  function minsk(date) { return new Date(date.getTime() + 3 * 3600e3); } // читать через getUTC*

  // интервалы смены, которая начинается в этот день; минуты от полуночи, >1440 — уже ночь
  function shifts(d) {
    var day = d.getUTCDay();
    var close = (day === 5 || day === 6) ? 26 * 60 : 25 * 60;
    var weekday = day >= 1 && day <= 5;
    if (weekday && d.toISOString().slice(0, 10) >= BREAKFAST_FROM) {
      return [{ from: 540, to: 780, kind: 'breakfast' }, { from: 900, to: close, kind: 'main' }];
    }
    return [{ from: 780, to: close, kind: 'main' }];
  }

  // все интервалы вокруг момента now в абсолютных миллисекундах «минского» времени
  function around(now) {
    var m = minsk(now), list = [];
    var midnight = Date.UTC(m.getUTCFullYear(), m.getUTCMonth(), m.getUTCDate());
    for (var i = -1; i <= 2; i++) {
      var base = midnight + i * 864e5;
      shifts(new Date(base)).forEach(function (s) {
        list.push({ start: base + s.from * 6e4, end: base + s.to * 6e4, kind: s.kind });
      });
    }
    return { t: m.getTime(), list: list };
  }

  function hhmm(ms) { return new Date(ms).toISOString().slice(11, 16); }

  function status(now) {
    var a = around(now);
    for (var i = 0; i < a.list.length; i++) {
      var s = a.list[i];
      if (a.t >= s.start && a.t < s.end) return { open: true, kind: s.kind, until: hhmm(s.end) };
      if (a.t < s.start) return { open: false, opens: hhmm(s.start) };
    }
    return { open: false, opens: '13:00' };
  }

  // Слоты самовывоза — только основное меню (меню завтраков ещё не опубликовано).
  function slots(now) {
    var a = around(now), out = [];
    var earliest = a.t + PREP_MIN * 6e4;
    var today = new Date(a.t).toISOString().slice(0, 10);
    a.list.forEach(function (s) {
      if (s.kind !== 'main' || s.start - a.t > 20 * 36e5) return;
      var step = STEP * 6e4;
      var first = Math.ceil(Math.max(s.start + PREP_MIN * 6e4, earliest) / step) * step;
      for (var t = first; t <= s.end - LAST_ORDER * 6e4; t += step) {
        var day = new Date(t).toISOString().slice(0, 10);
        out.push({ value: new Date(t).toISOString().slice(0, 16), label: (day === today ? 'сегодня ' : 'завтра ') + hhmm(t) });
      }
    });
    return out.slice(0, 48);
  }

  var api = { status: status, slots: slots, shifts: shifts, minsk: minsk, BREAKFAST_FROM: BREAKFAST_FROM };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Hours = api;
})(this);
