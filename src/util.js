'use strict';
// Общие мелочи. Время всегда минское: UTC+3, без переходов на летнее.
const OFFSET = 3 * 3600e3;

class HttpError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
}

const toLocal = date => date.getTime() + OFFSET;                 // читать через toISOString()
const fromLocal = ms => new Date(ms - OFFSET);
const stamp = ms => new Date(ms).toISOString().slice(0, 16);     // 2026-12-22T18:30
const dayOf = ms => new Date(ms).toISOString().slice(0, 10);
// «рабочий день» кончается в 06:00 — ночные заказы относятся к вчерашней смене
const businessDay = localMs => dayOf(localMs - 6 * 3600e3);

const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim().slice(0, max);

function phoneNorm(value) {
  let d = String(value ?? '').replace(/\D/g, '');
  if (/^80(25|29|33|44)\d{7}$/.test(d)) d = '375' + d.slice(2);
  return /^375(25|29|33|44)\d{7}$/.test(d) ? d : null;
}
const phonePretty = d => `+${d.slice(0, 3)} ${d.slice(3, 5)} ${d.slice(5, 8)}-${d.slice(8, 10)}-${d.slice(10)}`;
const money = kop => (kop / 100).toFixed(2).replace('.', ',').replace(/,00$/, '');

function int(value, min, max, what) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(422, `${what}: число от ${min} до ${max}`);
  return n;
}

module.exports = { HttpError, OFFSET, toLocal, fromLocal, stamp, dayOf, businessDay, clean, phoneNorm, phonePretty, money, int };
