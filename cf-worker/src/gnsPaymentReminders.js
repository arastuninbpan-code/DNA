import { getSheetsReadOnlyAccessToken } from './googleAuth.js';
import { sendMessage } from './telegram.js';

const DAY_MS = 86400000;
const SHEETS_EPOCH = 25569;
const TZ = 'Europe/Moscow';
const PLAN_RANGE = "'Платежи'!A2:D300";
// Configuration is server-only and opt-in. The spreadsheet must contain only payment reminders.
const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
});
const rub = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });
const escapeHtml = (value) => String(value).replace(/[&<>]/g, x => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[x]);

function moscowClock(now) {
  const part = Object.fromEntries(clock.formatToParts(now).map(({ type, value }) => [type, value]));
  return { day: Date.UTC(+part.year, +part.month - 1, +part.day) / DAY_MS + SHEETS_EPOCH, hour: +part.hour };
}

function heading(days) {
  return days === 0 ? 'Сегодня' : days === 1 ? 'Завтра' : 'Через ' + days + ' дн.';
}

function dateLabel(serial) {
  const date = new Date((serial - SHEETS_EPOCH) * DAY_MS);
  return new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', day: 'numeric', month: 'long' }).format(date);
}

export function pendingPayments(rows, day, sent = {}) {
  const seen = new Set();
  const due = [];
  for (const [deadline, rawTitle, amount, status] of rows) {
    if (!Number.isInteger(deadline) || !Number.isFinite(amount) || amount <= 0 ||
        status !== 'Запланировано' || typeof rawTitle !== 'string') continue;
    const title = rawTitle.trim().replace(/\s+/g, ' ').slice(0, 100);
    const days = deadline - day;
    if (!title || days < 0 || days > 7) continue;
    const checkpoint = days === 0 ? 0 : days <= 3 ? 3 : 7;
    // Keep an identical plan row from firing twice; a change to the amount or date is a new reminder.
    const normalized = title.toLowerCase();
    const key = JSON.stringify([deadline, normalized, amount, checkpoint]);
    if (seen.has(key) || Object.hasOwn(sent, key)) continue;
    seen.add(key);
    due.push({ key, deadline, days, title, amount });
  }
  return due.sort((a, b) => a.deadline - b.deadline || a.title.localeCompare(b.title, 'ru'));
}

async function readPlan(env) {
  const authorization = await getSheetsReadOnlyAccessToken(env.FIREBASE_CLIENT_EMAIL, env.FIREBASE_PRIVATE_KEY);
  const target = new URL('https://sheets.googleapis.com/v4/spreadsheets/' +
    encodeURIComponent(env.GNS_REMINDERS_SHEET_ID) + '/values/' + encodeURIComponent(PLAN_RANGE));
  target.searchParams.set('valueRenderOption', 'UNFORMATTED_VALUE');
  target.searchParams.set('dateTimeRenderOption', 'SERIAL_NUMBER');
  const response = await fetch(target, { headers: { authorization: 'Bearer ' + authorization } });
  if (!response.ok) throw new Error('Could not read payment feed');
  const data = await response.json();
  return Array.isArray(data.values) ? data.values : [];
}

export async function runGnsPaymentReminders(env, firestore, dependencies = {}) {
  // A positive Telegram ID denotes the explicitly configured private recipient, never a group.
  const recipient = String(env.GNS_REMINDERS_TELEGRAM_ID || '');
  if (!/^[1-9][0-9]{0,15}$/.test(recipient) ||
      !/^[A-Za-z0-9_-]{20,}$/.test(String(env.GNS_REMINDERS_SHEET_ID || '')) ||
      !env.TELEGRAM_BOT_TOKEN) return;
  const { day, hour } = moscowClock(dependencies.now ?? new Date());
  if (hour < 10) return;

  const statePath = 'gnsPaymentReminderState/' + recipient;
  try {
    const plan = await (dependencies.read ?? readPlan)(env);
    const state = (await firestore.getDoc(statePath)) || {};
    const sent = Object.fromEntries(Object.entries(state.sent || {})
      .filter(([, sentDay]) => Number.isInteger(sentDay) && sentDay >= day - 10));
    const due = pendingPayments(plan, day, sent);
    let offset = 0;
    while (offset < due.length) {
      // Stay well below Telegram's message limit, even with HTML escaping.
      const chunk = due.slice(offset, offset + 5);
      const messages = ['<b>Good Night Show · К оплате</b>'];
      for (const item of chunk) {
        messages.push(heading(item.days) + ', ' + dateLabel(item.deadline) + ': ' +
          escapeHtml(item.title) + ' · <b>' + rub.format(item.amount) + ' ₽</b>');
      }
      await (dependencies.send ?? sendMessage)(env.TELEGRAM_BOT_TOKEN, recipient, messages.join('\n'));
      for (const item of chunk) sent[item.key] = day;
      await firestore.setDoc(statePath, { sent });
      offset += chunk.length;
    }
  } catch {
    // No recipient, amounts, URLs with credentials, Google body, or token in logs.
    console.error('Good Night Show payment check failed');
  }
}
