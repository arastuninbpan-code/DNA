import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pendingPayments, runGnsPaymentReminders } from '../src/gnsPaymentReminders.js';

const serial = (d) => Date.parse(d + 'T00:00:00Z') / 86400000 + 25569;
const date = serial('2026-12-12');
const planned = [date, 'Оборудование <тест>', 50000, 'Запланировано'];
const env = { GNS_REMINDERS_SHEET_ID: 'not-a-real-sheet-1234567890',
  GNS_REMINDERS_TELEGRAM_ID: '123456789', TELEGRAM_BOT_TOKEN: 'test-only' };

test('only valid planned rows in the next seven days; one copy per payment', () => {
  const rows = [planned, planned, [date, 'already paid', 99, 'Оплачено'],
    [date, 'cancelled', 99, 'Отменено'], [date, 'bad amount', '99', 'Запланировано']];
  assert.deepEqual(pendingPayments(rows, date - 8), []);
  const due = pendingPayments(rows, date - 7);
  assert.equal(due.length, 1);
  assert.equal(due[0].amount, 50000);
  assert.equal(due[0].days, 7);
  assert.deepEqual(pendingPayments(rows, date + 1), []);
});

test('same reminder is not repeated on the next tick; posts at 7, 3 and 0 days', async () => {
  let state;
  const firestore = { getDoc: async () => state, setDoc: async (_path, next) => { state = next; } };
  const sent = [];
  const deps = { read: async () => [planned],
    send: async (_token, id, body) => { sent.push({ id, body }); } };
  for (const now of ['2026-12-05T06:59:00Z', '2026-12-05T07:00:00Z',
    '2026-12-05T07:30:00Z', '2026-12-06T07:00:00Z', '2026-12-09T07:00:00Z',
    '2026-12-10T07:00:00Z', '2026-12-12T07:00:00Z']) {
    await runGnsPaymentReminders(env, firestore, { ...deps, now: new Date(now) });
  }
  assert.equal(sent.length, 3);
  assert.ok(sent.every(x => x.id === '123456789' && x.body.includes('&lt;тест&gt;')));
  assert.ok(sent[0].body.includes('Через 7'));
  assert.ok(sent[1].body.includes('Через 3'));
  assert.ok(sent[2].body.includes('Сегодня'));
});

test('feature is disabled unless a private recipient and private feed are configured', async () => {
  for (const bad of [{}, { ...env, GNS_REMINDERS_TELEGRAM_ID: '-100123456789' }]) {
    await runGnsPaymentReminders(bad, {}, { now: new Date('2026-12-05T07:00:00Z'),
      read: async () => assert.fail('must not fetch') });
  }
});
