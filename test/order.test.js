'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { buildOrder } = require('../index.js');
const Hours = require('../public/js/hours.js');

const at = s => new Date(s + '+03:00');           // минское время
const now = at('2026-12-07T17:00:00');            // понедельник
const good = () => ({ name: 'Тест', phone: '+375 29 000-00-00', consent: true,
  time: Hours.slots(now)[0].value, items: [{ id: 'honey', qty: 2 }, { id: 'cappuccino', variant: 1, qty: 1 }] });

test('сумма считается по меню сервера, а не по присланной цене', () => {
  const body = good(); body.items[0].price = 0.01; body.total = 1;
  assert.strictEqual(buildOrder(body, now).order.total, 65.5);
});

test('плохие заказы отклоняются', () => {
  for (const patch of [{ name: '' }, { phone: '123' }, { consent: false }, { time: '2020-01-01T10:00' }, { items: [] },
    { items: [{ id: 'нет', qty: 1 }] }, { items: [{ id: 'honey', qty: -1 }] }, { items: [{ id: 'pepsi', qty: 1 }] }]) {
    assert.ok(buildOrder({ ...good(), ...patch }, now).error, JSON.stringify(patch));
  }
});

test('часы: ночь пятницы открыта до 02:00', () => {
  assert.deepStrictEqual(Hours.status(at('2026-12-12T01:30:00')), { open: true, kind: 'main', until: '02:00' });
  assert.strictEqual(Hours.status(at('2026-12-12T02:30:00')).open, false);
});

test('с 15 декабря по будням завтраки и сиеста', () => {
  assert.strictEqual(Hours.status(at('2026-12-14T10:00:00')).open, false);
  assert.strictEqual(Hours.status(at('2026-12-15T10:00:00')).kind, 'breakfast');
  assert.deepStrictEqual(Hours.status(at('2026-12-15T14:00:00')), { open: false, opens: '15:00' });
});

test('слоты не раньше чем через 30 минут и не позже чем за 30 минут до закрытия', () => {
  const s = Hours.slots(now);
  assert.strictEqual(s[0].value, '2026-12-07T17:30');
  assert.ok(s.some(x => x.value === '2026-12-08T00:30'));
  assert.ok(!s.some(x => x.value === '2026-12-08T00:45'));
});
