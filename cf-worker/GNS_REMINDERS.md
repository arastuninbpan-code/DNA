# Private payment reminders

Optional outbound-only integration. It does not change the Telegram webhook, morning digest,
or production configuration. When unset, it does not read Sheets or send Telegram messages.

1. Prepare a **separate private Google spreadsheet** with a tab called `Платежи`. It must contain
   only four columns: a real Google Sheets date, payment description, a positive numeric
   amount in rubles, and the status `Запланировано`, `Оплачено`, or `Отменено`.
   Link that tab to the source plan. Do not copy client lists, contact information, payroll, or the full finance workbook.
2. Enable Google Sheets API for the Cloudflare Worker's existing Google service-account project if needed.
   Share **only the separate payment spreadsheet** with that service account as a **Viewer**.
   Do not grant the service account access to the finance workbook; do not make either spreadsheet public.
3. In the existing Worker configuration, set `GNS_REMINDERS_SHEET_ID` (the separate spreadsheet ID)
   and `GNS_REMINDERS_TELEGRAM_ID` (the verified owner's private numeric Telegram user ID).
   Set these server-side, never in the frontend or GitHub. Verify the recipient before enabling.
   The existing Telegram bot token and Google service-account credentials are reused in Cloudflare;
   do not create or share replacements for this feature.
4. The existing Worker cron checks after 10:00 Europe/Moscow. It sends at most one reminder per
   payment at each milestone: 7 days, 3 days, and due date. A new payment within the window is caught
   on the next check. Paid and cancelled rows are skipped. Remove either setting to disable.
   For a live test, use a small clearly labelled test payment and an owner-approved recipient.
   Check the test actually arrives before relying on Telegram. Preserve any separate fallback reminder
   until the real channel has been verified.

Local verification: `node --test test/gnsPaymentReminders.test.js` from `cf-worker`.
