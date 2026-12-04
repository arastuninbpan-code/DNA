// Cloudflare Worker — замена Firebase Cloud Functions (functions/index.js), перенесённая
// один в один по логике, только под другую платформу: пользователю с российской картой
// невозможно включить Blaze-план Firebase (нужна оплата), а у Cloudflare Workers щедрый
// бесплатный тариф без привязки карты вообще. База данных (Firestore) не переносится —
// остаётся той же, Worker обращается к ней напрямую через REST API (см. firestore.js).
import { createFirestoreClient } from './firestore.js';
import { createCustomToken } from './googleAuth.js';
import { verifyFirebaseIdToken } from './jwt.js';
import {
  sendMessage, sendMediaGroup, answerCallbackQuery, deleteMessage,
  verifyLoginWidgetPayload, getUserProfilePhotoFilePath, fetchTelegramFile, getFilePath,
} from './telegram.js';
import {
  DEFAULT_TZ, todayKey, escapeHtml, uidForTelegramId, getUpcomingPlannerEvents,
  addFinanceTransaction, parseAmountAndNote,
} from './reminders.js';
import { runDailyDigests } from './digest.js';
import { runGnsPaymentReminders } from './gnsPaymentReminders.js';
import { renderScreen, runAction, renderHome, renderToMainMenu, renderAiPlanScreen } from './bot.js';
import { createYandexProvider } from './ai/provider.js';
import { planTurn, confirmActions } from './ai/router.js';
import { logAiUsage, getUsageOverview, getUserUsage } from './ai/usage.js';
import { isDuplicateTurn } from './ai/idempotency.js';
import {
  tryUnlockAdmin, lockAdmin, isUserAdmin, redeemPromoCode, createPromoCode, listPromoCodes,
  submitSupportMessage, listSupportMessages, submitDevRequest, listDevRequests, resolveDevRequest,
  touchUserActivity, getUserStatsOverview, listAllUsers, findUserByUsername,
} from './admin.js';
import { hasPremium, getSubscription, grantPremium, revokePremium } from './subscription.js';
import { saveClassificationRule } from './ai/classify.js';

// Полчаса — достаточно, чтобы спокойно открыть одну и ту же ссылку и с телефона, и с
// компьютера, не отправляя /start заново под каждое устройство (ссылка теперь не
// одноразовая, см. handleTelegramLinkAuth).
const LOGIN_TOKEN_TTL_MS = 30 * 60 * 1000;

// Потолок длины голосового сообщения для AI — тот же лимит, что и в веб-клиенте
// (AI_VOICE_MAX_SECONDS в index.html): длинная запись — это и долгий SpeechKit, и большой
// вход в YandexGPT, а значит лишние деньги без видимой пользы для короткой команды/вопроса.
const AI_VOICE_MAX_SECONDS = 30;

function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Профиль (имя/юзернейм/фото) обновляем при каждом входе — он может поменяться в Telegram.
// Настройки напоминаний трогаем только при первой привязке, чтобы не затирать то, что
// пользователь мог уже изменить. Общая точка для входа через виджет и входа по ссылке от бота.
async function upsertTelegramUser(firestore, telegramId, profile) {
  const uid = uidForTelegramId(telegramId);
  const path = `users/${uid}`;
  const existing = await firestore.getDoc(path);
  await firestore.mergeDoc(path, {
    telegramId,
    telegramUsername: profile.username || null,
    telegramFirstName: profile.firstName || '',
    telegramLastName: profile.lastName || '',
    // Виджет входа отдаёт готовый публичный URL фото; вход по ссылке от бота — только
    // file_path (см. getUserProfilePhotoFilePath), который отдаётся клиенту не напрямую,
    // а через прокси /avatar/:uid (см. handleAvatar), чтобы не светить токен бота в URL.
    telegramPhotoUrl: profile.photoUrl || null,
    telegramPhotoFilePath: profile.photoFilePath || null,
    linkedAt: existing ? existing.linkedAt ?? Date.now() : Date.now(),
    reminderHourLocal: existing ? existing.reminderHourLocal ?? 20 : 20,
    // Вкл/выкл напоминаний целиком — настраивается в приложении (Настройки), пишется клиентом
    // напрямую в users/{uid} (правила Firestore это уже разрешают). Общий выключатель для всей
    // системы уведомлений — и дайджестов (см. digest.js), и напоминаний о скором событии
    // (handlePlannerReminders ниже).
    remindersEnabled: existing ? existing.remindersEnabled ?? true : true,
  });
  return uid;
}

const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
};

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...extraHeaders },
  });
}

async function handleTelegramAuthVerify(req, env, firestore) {
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS_HEADERS });
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405, CORS_HEADERS);
  const payload = await req.json().catch(() => ({}));
  if (!(await verifyLoginWidgetPayload(env.TELEGRAM_BOT_TOKEN, payload))) {
    return json({ error: 'invalid telegram signature' }, 401, CORS_HEADERS);
  }
  const uid = await upsertTelegramUser(firestore, payload.id, {
    username: payload.username,
    firstName: payload.first_name,
    lastName: payload.last_name,
    photoUrl: payload.photo_url,
  });
  const customToken = await createCustomToken(env.FIREBASE_CLIENT_EMAIL, env.FIREBASE_PRIVATE_KEY, uid);
  // Меню появляется только после реально завершённой регистрации (не при /start — тогда
  // пользователь ещё даже не открыл приложение), см. renderToMainMenu ниже в handleTelegramLinkAuth.
  // Если у пользователя ни разу не было диалога с ботом (вход только через виджет на сайте),
  // отправка сообщения ожидаемо не удастся — это не должно ломать сам вход.
  const widgetLoginUser = await firestore.getDoc(`users/${uid}`);
  await renderToMainMenu(env, firestore, env.TELEGRAM_BOT_TOKEN, uid, payload.id, renderHome(!!widgetLoginUser?.isAdmin))
    .catch((err) => console.error('renderToMainMenu (post-login, widget) failed', err));
  return json({ customToken }, 200, CORS_HEADERS);
}

// Вход по ссылке из бота (проще виджета — не требует BotFather /setdomain). Бот при /start
// кладёт токен в loginTokens/{token} и присылает ссылку вида APP_URL?telegram_login=<token>.
// Ссылка НЕ одноразовая — живёт LOGIN_TOKEN_TTL_MS (30 минут) и её можно открыть несколько
// раз за это окно (например, сначала с телефона, потом с компьютера); удаляем только когда
// она реально протухла, просто для уборки за собой.
async function handleTelegramLinkAuth(req, env, firestore) {
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS_HEADERS });
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405, CORS_HEADERS);
  const body = await req.json().catch(() => ({}));
  const loginToken = body.token;
  if (!loginToken || typeof loginToken !== 'string') return json({ error: 'missing token' }, 400, CORS_HEADERS);

  const tokenPath = `loginTokens/${loginToken}`;
  const data = await firestore.getDoc(tokenPath);
  if (!data) return json({ error: 'invalid or expired token' }, 401, CORS_HEADERS);
  if (Date.now() > data.expiresAt) {
    await firestore.deleteDoc(tokenPath);
    return json({ error: 'token expired' }, 401, CORS_HEADERS);
  }

  const uid = await upsertTelegramUser(firestore, data.telegramId, {
    username: data.username,
    firstName: data.firstName,
    lastName: data.lastName,
    photoFilePath: data.photoFilePath,
  });
  const customToken = await createCustomToken(env.FIREBASE_CLIENT_EMAIL, env.FIREBASE_PRIVATE_KEY, uid);
  // Главное меню создаётся и закрепляется здесь, а не в /start — по задумке оно должно
  // появляться только после того, как регистрация реально завершена (пользователь открыл
  // приложение по ссылке и вошёл), а не сразу при нажатии /start, когда аккаунта ещё нет.
  const linkLoginUser = await firestore.getDoc(`users/${uid}`);
  await renderToMainMenu(env, firestore, env.TELEGRAM_BOT_TOKEN, uid, data.telegramId, renderHome(!!linkLoginUser?.isAdmin))
    .catch((err) => console.error('renderToMainMenu (post-login) failed', err));
  return json({ customToken }, 200, CORS_HEADERS);
}

// Три картинки-инструкции (обложка + установка на iPhone + установка на Android) — лежат
// в репозитории (assets/onboarding/) и раздаются тем же GitHub Pages, что и само приложение,
// поэтому Telegram спокойно подтягивает их по URL, без ручной загрузки файла через бота.
const ONBOARDING_IMAGE_PATHS = ['assets/onboarding/1-cover.jpg', 'assets/onboarding/2-iphone.jpg', 'assets/onboarding/3-android.jpg'];
const ONBOARDING_CAPTION = [
  '✨ <b>D.N.A. — как отдельное приложение</b>',
  '',
  '📲 Установи на телефон по инструкции на картинках выше — иконка на экране, открывается мгновенно, без адресной строки браузера.',
  '',
  '⚠️ <b>Никому не пересылай ссылку в следующем сообщении</b> — по ней открывается именно твой личный аккаунт, а не просто сайт.',
].join('\n');

// Свободный текст пользователя вне команд/кнопок. Основной случай — сумма+описание после
// кнопок "➕ Пополнение"/"➖ Расход" в Финансах (см. renderFinancePromptScreen в bot.js):
// pendingFinanceInput на users/{uid} говорит, что следующее сообщение нужно разобрать именно
// так. Разбор — parseAmountAndNote (reminders.js), обычные регулярки, НЕ AI (по прямой просьбе
// пользователя — должно работать бесплатно и мгновенно, без внешнего API). Если разобрать не
// удалось, pendingFinanceInput нарочно НЕ снимается — пользователь может просто попробовать
// ещё раз тем же сообщением, не открывая Финансы заново.
async function handleTelegramFreeText(env, firestore, token, message) {
  const uid = uidForTelegramId(message.from.id);
  const user = await firestore.getDoc(`users/${uid}`);
  const pending = user && user.pendingFinanceInput;
  if (pending === 'income' || pending === 'expense') {
    const parsed = parseAmountAndNote(message.text);
    if (!parsed) {
      await sendMessage(token, message.chat.id, 'Не понял сумму — напиши, например: «100 на шоколадку». Или нажми «❌ Отмена» в Финансах.');
      return;
    }
    await firestore.mergeDoc(`users/${uid}`, { pendingFinanceInput: null });
    await addFinanceTransaction(firestore, uid, {
      amount: pending === 'income' ? Math.abs(parsed.amount) : -Math.abs(parsed.amount),
      type: pending,
      category: null,
      note: parsed.note,
      date: todayKey(DEFAULT_TZ),
    });
    // Сообщение пользователя с суммой НЕ удаляется — пользователь должен видеть, что именно
    // он написал (см. просьбу не убирать его запросы). forceNew — экран Финансов после этого
    // пересоздаётся заново внизу чата, а не редактируется в старой позиции: старое сообщение
    // могло уже уйти вверх под этим самым сообщением с суммой и стать не видно без прокрутки.
    const payload = await renderScreen(env, firestore, uid, 'finance');
    await renderToMainMenu(env, firestore, token, uid, message.chat.id, payload, { forceNew: true });
    return;
  }
  // "✉️ Поддержка" в главном меню (см. renderHome/runAction в bot.js) ставит этот флаг перед
  // тем, как ждать следующее сообщение как текст обращения — тот же паттерн, что и
  // pendingFinanceInput выше.
  if (user && user.pendingSupportInput) {
    await firestore.mergeDoc(`users/${uid}`, { pendingSupportInput: null });
    await submitSupportMessage(firestore, { uid, text: message.text, source: 'telegram' });
    await sendMessage(token, message.chat.id, '✅ Спасибо! Сообщение передано в поддержку.');
    return;
  }
  // "📝 Заметка для разработки" в панели разработчика (только у админа — см. runAction в
  // bot.js) — отдельно от pendingSupportInput выше: это не жалоба пользователя владельцу,
  // а собственная заметка владельца "поправить/добавить" (см. submitDevRequest в admin.js).
  if (user && user.pendingDevRequestInput) {
    await firestore.mergeDoc(`users/${uid}`, { pendingDevRequestInput: null });
    await submitDevRequest(firestore, { uid, text: message.text });
    await sendMessage(token, message.chat.id, '📝 Записал — будет видно в панели разработчика.');
    return;
  }
  // "🔎 Найти по нику" в списке пользователей панели разработчика (только у админа — см. runAction
  // в bot.js) — по прямой просьбе пользователя: выдавать Premium можно, напечатав ник (тот же
  // тот же паттерн pendingXInput, что и выше). isUserAdmin перепроверяем здесь же — флаг мог
  // быть выставлен раньше, но права с тех пор могли смениться (см. lockAdmin).
  if (user && user.pendingAdminUserSearch) {
    await firestore.mergeDoc(`users/${uid}`, { pendingAdminUserSearch: null });
    if (!(await isUserAdmin(firestore, uid))) return;
    const found = await findUserByUsername(firestore, message.text);
    if (!found) {
      await sendMessage(token, message.chat.id, `❌ Не нашёл пользователя с ником «${escapeHtml(String(message.text || '').trim())}». Проверь, что он входил через Telegram-виджет на сайте.`);
      const payload = await renderScreen(env, firestore, uid, 'admin:stats');
      await renderToMainMenu(env, firestore, token, uid, message.chat.id, payload, { forceNew: true });
      return;
    }
    const payload = await renderScreen(env, firestore, uid, `admin:user:${found.uid}`);
    await renderToMainMenu(env, firestore, token, uid, message.chat.id, payload, { forceNew: true });
    return;
  }
  // Промокод — просто присланный текст, без отдельной кнопки (по просьбе пользователя: "можно
  // было просто прислать промокоды"). Короткий алфанумерик без пробелов сверяется с реальным
  // промокодом (см. generatePromoCode в admin.js) одним прямым getDoc по имени документа — не
  // тратим AI-вызов на распознавание того, что это вообще такое, и не путаем обычные вопросы к
  // ассистенту (в них почти всегда есть пробелы/пунктуация) с кодом.
  const trimmedText = String(message.text || '').trim();
  // Секретный пароль панели разработчика — тоже просто присланным текстом, без команды
  // /admin (по просьбе пользователя: тот же принцип, что и у промокодов ниже). Сравнение
  // строгое (===), поэтому почти никогда не совпадёт со случайным сообщением; когда НЕ
  // совпало — молча идём дальше к промокоду/AI, а не отвечаем "неверный пароль" на каждое
  // обычное сообщение (это заодно не палит посторонним, что подбор пароля вообще возможен).
  if (env.ADMIN_SECRET && trimmedText === env.ADMIN_SECRET) {
    const result = await tryUnlockAdmin(firestore, env, uid, trimmedText);
    if (result.ok) {
      // Сам пароль удаляем из чата сразу после успешной разблокировки (по просьбе пользователя) —
      // не должен висеть открытым текстом в истории переписки. Сбой удаления (например, прошло
      // больше 48 часов — Telegram не даёт удалять старые чужие сообщения, но тут ровно только
      // что отправленное своё) не должен мешать самой разблокировке, поэтому отдельный catch.
      await deleteMessage(token, message.chat.id, message.message_id).catch((err) => console.error('deleteMessage (password) failed', err));
      // Раньше здесь только сообщали текстом, что пункт "появится в Главном меню" — на деле
      // само меню не перерисовывалось, и пункт был виден лишь после отдельного захода куда-то
      // и обратно (см. жалобу пользователя на синхронизацию). Теперь сразу показываем обновлённое
      // меню с уже видимой кнопкой панели — так же, как /menu ниже (repair:true чинит пин).
      await sendMessage(token, message.chat.id, '✅ Панель разработчика разблокирована.');
      await renderToMainMenu(env, firestore, token, uid, message.chat.id, renderHome(true), { repair: true });
      return;
    }
  }
  if (/^[A-Za-z0-9-]{4,20}$/.test(trimmedText)) {
    const promo = await firestore.getDoc(`promoCodes/${trimmedText.toUpperCase()}`);
    if (promo) {
      const result = await redeemPromoCode(firestore, uid, trimmedText);
      await sendMessage(token, message.chat.id, result.ok ? '🎉 Промокод активирован!' : `❌ ${escapeHtml(result.error)}`);
      return;
    }
  }
  // Любой другой текст (не команда, не ожидаемая сумма) — тот же AI-ассистент, что и в
  // приложении (см. п.24 исходной просьбы: "та же схема AI работает и для Telegram, не
  // создавать отдельную AI-логику"). planTurn/confirmActions — общие с handleAiChat в этом же
  // файле, разница только в представлении результата (см. renderAiPlanScreen в bot.js).
  await handleAiTurn(env, firestore, token, uid, message.chat.id, message.text);
}

// Текстовый ход AI прямо в боте — планирует действия (planTurn), но ничего не применяет: если
// AI нашёл действия, они кладутся в users/{uid}.pendingAiActions и ждут подтверждения кнопками
// "✅ Добавить всё"/"❌ Отмена" (см. runAction#aiconfirm в bot.js) — тот же принцип "ничего не
// применяется без явного согласия", что и в приложении.
async function handleAiTurn(env, firestore, token, uid, chatId, text, source = 'telegram_text', traceId = crypto.randomUUID()) {
  // Двойное сообщение/ретрай с тем же текстом в узком окне — не второй платный AI-вызов (см.
  // п.15 аудита AI-себестоимости, idempotency.js); молча выходим, ответ на первый вызов уже идёт
  // своим чередом.
  if (isDuplicateTurn(uid, text)) return;
  // См. requirePremiumOrDeny в handleAiChat — тот же принцип для Telegram-канала (см. ТЗ п.24:
  // Atlas недоступен без Premium одинаково и в приложении, и в боте).
  if (!(await hasPremium(firestore, uid))) {
    await sendMessage(token, chatId, '🔒 Атлас доступен только с активной подпиской Premium.');
    return;
  }
  try {
    const provider = createYandexProvider(env);
    const plan = await planTurn(provider, firestore, uid, text);
    if (plan.usage) {
      await logAiUsage(firestore, {
        uid, source, kind: 'gpt', model: plan.usage.model, operation: plan.operation, proReason: plan.proReason,
        traceId, inputTokens: plan.usage.inputTokens, outputTokens: plan.usage.outputTokens, cachedTokens: plan.usage.cachedTokens,
      });
    }
    await firestore.mergeDoc(`users/${uid}`, { pendingAiActions: plan.actions.length ? plan.actions : null });
    // forceNew — ответ AI всегда заново отправляется внизу чата, у самого поля ввода, а не
    // редактирует старое сообщение на его прежнем месте (оно могло уже уйти вверх под новыми
    // сообщениями переписки и стать не видно без прокрутки — см. просьбу пользователя).
    await renderToMainMenu(env, firestore, token, uid, chatId, await renderAiPlanScreen(firestore, uid, plan), { forceNew: true });
  } catch (err) {
    console.error('handleAiTurn failed', err);
    await sendMessage(token, chatId, `🤖 Атлас сейчас недоступен: ${escapeHtml(String(err.message || err))}`);
  }
}

// Голосовое сообщение в Telegram — тот же AI-пайплайн, что и текст (handleAiTurn), плюс
// распознавание речи в начале. В отличие от браузера (см. index.html#audioBlobToPcm16),
// Telegram присылает настоящий Ogg/Opus файл — конвертация не нужна, format:'oggopus' передаётся
// в SpeechKit как есть (см. provider.js#transcribe). Распознанный текст отправляется отдельным
// сообщением ДО ответа AI (п.5 исходной просьбы: пользователь должен видеть, что именно
// распознала система, прежде чем увидит реакцию на это).
async function handleTelegramVoice(env, firestore, token, message) {
  const uid = uidForTelegramId(message.from.id);
  // Telegram, в отличие от веб-клиента (см. AI_VOICE_MAX_SECONDS в index.html), сам запись не
  // ограничивает — без этой проверки пользователь может прислать голосовое на несколько минут,
  // что означает и длинный STT, и огромный вход в YandexGPT. duration Telegram присылает в самом
  // апдейте, поэтому лимит проверяется ДО скачивания файла и ДО любого платного вызова.
  if (Number(message.voice.duration) > AI_VOICE_MAX_SECONDS) {
    await sendMessage(token, message.chat.id, `🎤 Голосовое сообщение длиннее ${AI_VOICE_MAX_SECONDS} секунд — не обработано, запиши покороче.`);
    return;
  }
  // До скачивания файла и до любого платного вызова SpeechKit — та же причина, что и в
  // handleAiVoice: голос сам по себе платный, отдельно от последующего planTurn.
  if (!(await hasPremium(firestore, uid))) {
    await sendMessage(token, message.chat.id, '🔒 Атлас доступен только с активной подпиской Premium.');
    return;
  }
  try {
    const filePath = await getFilePath(token, message.voice.file_id);
    if (!filePath) throw new Error('Telegram не отдал файл голосового сообщения');
    const file = await fetchTelegramFile(token, filePath);
    if (!file) throw new Error('не удалось скачать голосовое сообщение');
    const audioBytes = await new Response(file.body).arrayBuffer();
    const provider = createYandexProvider(env);
    // Один trace_id на весь ход (STT + возможный GPT-вызов внутри handleAiTurn) — см. п.17
    // аудита: "SpeechKit и YandexGPT одного действия должны иметь один trace_id".
    const traceId = crypto.randomUUID();
    const transcript = await provider.transcribe(audioBytes, { format: 'oggopus' });
    await logAiUsage(firestore, { uid, source: 'telegram_voice', kind: 'stt', traceId, speechSeconds: message.voice.duration });
    if (!transcript.trim()) {
      await sendMessage(token, message.chat.id, 'Не удалось распознать речь — попробуй ещё раз или напиши текстом.');
      return;
    }
    await sendMessage(token, message.chat.id, `🎤 <i>${escapeHtml(transcript)}</i>`);
    await handleAiTurn(env, firestore, token, uid, message.chat.id, transcript, 'telegram_voice', traceId);
  } catch (err) {
    console.error('handleTelegramVoice failed', err);
    await sendMessage(token, message.chat.id, `🤖 Не получилось распознать голос: ${escapeHtml(String(err.message || err))}`);
  }
}

async function handleTelegramWebhook(req, env, firestore) {
  const token = env.TELEGRAM_BOT_TOKEN;
  const update = await req.json().catch(() => ({}));

  try {
    // "Было взаимодействие" — тот же учёт, что и у веб-канала (см. requireFirebaseUid), сюда же
    // уходит "частота заходов" в статистике (см. getUserStatsOverview в admin.js). Пропускаем
    // /start: в этот момент профиль ещё не создан (см. ветку ниже — вход завершается только
    // после реального открытия приложения по ссылке), тап по кнопке бота до регистрации не
    // должен засчитываться визитом пользователя.
    const fromId = update.message?.from?.id ?? update.callback_query?.from?.id;
    if (fromId && update.message?.text !== '/start') {
      await touchUserActivity(firestore, uidForTelegramId(fromId), todayKey(DEFAULT_TZ));
    }

    if (update.message && update.message.text === '/start') {
      const from = update.message.from;
      const loginToken = randomToken();
      const photoFilePath = await getUserProfilePhotoFilePath(token, from.id).catch(() => null);
      await firestore.setDoc(`loginTokens/${loginToken}`, {
        telegramId: from.id,
        username: from.username || null,
        firstName: from.first_name || '',
        lastName: from.last_name || '',
        photoFilePath,
        expiresAt: Date.now() + LOGIN_TOKEN_TTL_MS,
      });
      // Сбой отправки картинок не должен срывать сам вход — это дополнение, поэтому свой
      // try/catch, отдельный от отправки ссылки ниже. Главное меню тут намеренно НЕ создаётся —
      // см. renderToMainMenu в handleTelegramLinkAuth: оно появляется только после того, как
      // пользователь реально откроет приложение по ссылке и войдёт, а не сразу по /start.
      await sendMediaGroup(token, from.id, ONBOARDING_IMAGE_PATHS.map((p) => `${env.APP_URL}/${p}`), ONBOARDING_CAPTION)
        .catch((err) => console.error('sendMediaGroup (onboarding) failed', err));
      await sendMessage(token, from.id, 'Открой приложение — сразу окажешься в своём аккаунте:', {
        reply_markup: {
          inline_keyboard: [[{ text: '📲 Открыть D.N.A.', url: `${env.APP_URL}/?telegram_login=${loginToken}` }]],
        },
      });
    } else if (update.message && update.message.text === '/menu') {
      const from = update.message.from;
      const uid = uidForTelegramId(from.id);
      const homeUser = await firestore.getDoc(`users/${uid}`);
      // /menu просто обновляет то же закреплённое сообщение до "Главного меню" — не шлёт
      // отдельную свежую копию (см. просьбу пользователя не плодить сообщения; закреплённое
      // всегда доступно через шапку чата Telegram, прокручивать вверх вручную не нужно).
      // repair:true — форсирует unpinAll+pin даже если правка текста прошла успешно: если из-за
      // прошлых сбоев/пересозданий в чате незаметно накопилось несколько пинов сразу (Telegram
      // их не заменяет автоматически), /menu как раз естественная команда "почини мне меню".
      await renderToMainMenu(env, firestore, token, uid, from.id, renderHome(!!homeUser?.isAdmin), { repair: true });
    } else if (update.message && /^\/admin(\s|$)/.test(update.message.text || '')) {
      // Альтернатива простой отправке пароля текстом (см. handleTelegramFreeText) — работает
      // и без совпадения по shape-фильтру там. Пароль хранится ТОЛЬКО как секрет Worker'а
      // (env.ADMIN_SECRET), см. tryUnlockAdmin в admin.js. Сообщение с командой удаляется сразу
      // после обработки (успешной или нет — пароль всё равно был напечатан в чат) — по просьбе
      // пользователя не оставлять пароль видимым в истории переписки.
      const from = update.message.from;
      const uid = uidForTelegramId(from.id);
      const password = update.message.text.replace(/^\/admin\s*/, '').trim();
      if (!password) {
        await sendMessage(token, from.id, 'Пришли пароль вторым словом: <code>/admin &lt;пароль&gt;</code>');
      } else {
        const result = await tryUnlockAdmin(firestore, env, uid, password);
        await deleteMessage(token, update.message.chat.id, update.message.message_id).catch((err) => console.error('deleteMessage (/admin) failed', err));
        if (result.ok) {
          // См. аналогичный фикс выше в handleTelegramFreeText — меню перерисовывается сразу,
          // без отдельного захода куда-то и обратно.
          await sendMessage(token, from.id, '✅ Панель разработчика разблокирована.');
          await renderToMainMenu(env, firestore, token, uid, update.message.chat.id, renderHome(true), { repair: true });
        } else {
          await sendMessage(token, from.id, `❌ ${escapeHtml(result.error || 'не удалось')}`);
        }
      }
    } else if (update.callback_query && String(update.callback_query.data).startsWith('s:')) {
      const cq = update.callback_query;
      const uid = uidForTelegramId(cq.from.id);
      const screen = cq.data.slice('s:'.length);
      // Любой обычный переход по меню (включая "❌ Отмена" на экране приглашения, см.
      // renderFinancePromptScreen, и уход с экрана подтверждения действий AI, см.
      // renderAiPlanScreen) снимает все "жду чего-то" состояния — иначе залипли бы навсегда,
      // если пользователь передумал и ушёл в другой раздел, ничего не подтвердив/не написав.
      await firestore.mergeDoc(`users/${uid}`, {
        pendingFinanceInput: null, pendingAiActions: null, pendingSupportInput: null, pendingDevRequestInput: null,
        pendingAdminUserSearch: null,
      });
      const payload = await renderScreen(env, firestore, uid, screen);
      await answerCallbackQuery(token, cq.id);
      await renderToMainMenu(env, firestore, token, uid, cq.message.chat.id, payload);
    } else if (update.callback_query && String(update.callback_query.data).startsWith('a:')) {
      const cq = update.callback_query;
      const uid = uidForTelegramId(cq.from.id);
      const action = cq.data.slice('a:'.length);
      const result = await runAction(firestore, uid, action);
      await answerCallbackQuery(token, cq.id, result.toast || undefined);
      const payload = await renderScreen(env, firestore, uid, result.nextScreen);
      await renderToMainMenu(env, firestore, token, uid, cq.message.chat.id, payload);
    } else if (update.message && update.message.voice) {
      await handleTelegramVoice(env, firestore, token, update.message);
    } else if (update.message && update.message.text) {
      await handleTelegramFreeText(env, firestore, token, update.message);
    }
  } catch (err) {
    console.error('telegramWebhook failed', err);
  }
  // Telegram ретраит на не-2xx — отвечаем 200 и в случае внутренней ошибки.
  return new Response('ok', { status: 200 });
}

// "Скоро начнётся" — отдельно от дайджестов (см. digest.js): это единственный тип уведомления,
// которому оправданно быть отдельным сообщением вне общего утро/вечер/итог-ритма — важные
// события должны долетать сразу, а не ждать вечернего дайджеста. Тикает каждые 30 минут (тот
// же крон) и ловит события планера, чьё начало попадает в ближайшие полчаса. sentIds на
// сегодня — защита от повторной отправки того же события на следующем тике крона.
async function handlePlannerReminders(env, firestore) {
  const token = env.TELEGRAM_BOT_TOKEN;
  const users = await firestore.listCollection('users');
  const today = todayKey(DEFAULT_TZ);
  for (const { id: uid, data: user } of users) {
    if (user.remindersEnabled === false) continue;
    try {
      const upcoming = await getUpcomingPlannerEvents(firestore, uid, DEFAULT_TZ, 30);
      if (!upcoming.length) continue;
      const statePath = `users/${uid}/appData/plannerReminderState`;
      const state = (await firestore.getDoc(statePath)) || {};
      const alreadySent = state.date === today && Array.isArray(state.sentIds) ? state.sentIds : [];
      const sentSet = new Set(alreadySent);
      const fresh = upcoming.filter((e) => !sentSet.has(e.id));
      if (!fresh.length) continue;
      for (const e of fresh) {
        await sendMessage(token, user.telegramId, `⏰ Скоро: <b>${e.time} ${escapeHtml(e.title)}</b>`);
      }
      await firestore.setDoc(statePath, { date: today, sentIds: [...alreadySent, ...fresh.map((e) => e.id)] });
    } catch (err) {
      console.error(`sendPlannerReminders failed for ${uid}`, err);
    }
  }
}

// Прокси-аватар: /avatar/tg_<telegramId>. Виджет входа даёт готовый публичный URL фото — для
// него достаточно redirect. Вход по ссылке от бота даёт только file_path, который скачивается
// с serverов Telegram лишь вместе с токеном бота — поэтому качаем сами и отдаём уже сами байты,
// токен наружу не уходит. uid не секрет (это просто "tg_<telegramId>", тот же формат, что и
// в Firestore, публично виден любому, кто напишет боту).
async function handleAvatar(env, firestore, uid) {
  const user = await firestore.getDoc(`users/${uid}`);
  if (!user) return new Response('not found', { status: 404 });
  if (user.telegramPhotoUrl) {
    return Response.redirect(user.telegramPhotoUrl, 302);
  }
  if (user.telegramPhotoFilePath) {
    const file = await fetchTelegramFile(env.TELEGRAM_BOT_TOKEN, user.telegramPhotoFilePath);
    if (file) {
      return new Response(file.body, {
        headers: { 'content-type': file.contentType, 'cache-control': 'public, max-age=3600' },
      });
    }
  }
  return new Response('no avatar', { status: 404 });
}

// Проверка личности звонящего для /ai/* — единственные эндпоинты, где клиент действует от
// имени уже вошедшего пользователя (а не просто предъявляет одноразовый токен входа, как
// /telegramLinkAuth). Без этой проверки любой мог бы прислать чужой uid и писать в чужие
// данные (см. п.36 просьбы: "проверить пользователя, проверить права доступа"). Клиент уже
// авторизован в Firebase (signInWithCustomToken после входа через Telegram), поэтому шлёт
// свой обычный Firebase ID-токен — тот же, которым Firestore Security Rules проверяют доступ
// на клиенте; здесь его проверяем сами, без Admin SDK (см. verifyFirebaseIdToken в jwt.js).
async function requireFirebaseUid(req, env, firestore) {
  const auth = req.headers.get('authorization') || '';
  const m = /^Bearer\s+(.+)$/.exec(auth);
  if (!m) throw new Error('missing bearer token');
  const uid = await verifyFirebaseIdToken(m[1], env.FIREBASE_PROJECT_ID);
  // Единая точка для "было взаимодействие" по веб-каналу — см. просьбу про статистику
  // пользователей/активность. Await, а не fire-and-forget: Cloudflare Workers может остановить
  // выполнение изолята сразу после того, как ответ ушёл, если запись не обёрнута в
  // ctx.waitUntil (которого тут нет) — без ожидания запись иногда просто не успевала бы дойти.
  if (firestore) await touchUserActivity(firestore, uid, todayKey(DEFAULT_TZ));
  return uid;
}

const AI_CORS_HEADERS = {
  ...CORS_HEADERS,
  'access-control-allow-headers': 'content-type, authorization',
};

// Единственная точка отказа "нет Premium" для веб-эндпоинтов /ai/* — см. ТЗ п.24/33: подписка
// проверяется ДО AI-роутера (даже до local-парсера — тот тоже часть Atlas, а не просто "если
// платный вызов"), поэтому вызывается сразу после requireFirebaseUid и раньше createYandexProvider/
// planTurn/provider.transcribe в каждом из /ai/chat, /ai/voice. 402 Payment Required — самый точный
// HTTP-код для "нужна подписка", не 403 (это не про права, а про её отсутствие/истечение).
async function requirePremiumOrDeny(firestore, uid) {
  if (await hasPremium(firestore, uid)) return null;
  return json({ error: 'premium_required', message: 'Atlas доступен только с активной подпиской Premium.' }, 402, AI_CORS_HEADERS);
}

// Текстовый ход диалога с AI-ассистентом: {text} -> {reply, actions, rejected}. actions —
// уже провалидированные (см. actions.js), но НЕ применённые действия — клиент показывает их
// пользователю как карточку подтверждения и, если он согласен, шлёт их же на /ai/confirm.
async function handleAiChat(req, env, firestore) {
  if (req.method === 'OPTIONS') return new Response(null, { headers: AI_CORS_HEADERS });
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405, AI_CORS_HEADERS);
  let uid;
  try {
    uid = await requireFirebaseUid(req, env, firestore);
  } catch (err) {
    return json({ error: 'unauthorized' }, 401, AI_CORS_HEADERS);
  }
  // Порядок строго auth -> subscription -> AI-роутер (см. ТЗ п.33) — ДО чтения тела на текст,
  // не только до самого дорогого вызова: пользователь без Premium не должен запускать даже
  // local-парсер/Query Engine через этот эндпоинт (см. ТЗ п.24: "Atlas недоступен" целиком).
  const denied = await requirePremiumOrDeny(firestore, uid);
  if (denied) return denied;
  const body = await req.json().catch(() => ({}));
  const text = String(body.text || '').trim();
  if (!text) return json({ error: 'missing text' }, 400, AI_CORS_HEADERS);
  // См. п.15 аудита AI-себестоимости / idempotency.js — двойной сабмит/сетевой ретрай с тем же
  // текстом в узком окне не должен стоить второго AI-вызова.
  if (isDuplicateTurn(uid, text)) return json({ error: 'duplicate_request', message: 'Предыдущий запрос ещё обрабатывается' }, 429, AI_CORS_HEADERS);
  try {
    const provider = createYandexProvider(env);
    // queryContext — компактный {intent,filters} от ПРЕДЫДУЩЕГО ответа Query Engine (см. ТЗ п.16:
    // "а за год?"), а не история переписки — клиент присылает его сам, эхом того, что получил в
    // прошлый раз (см. financeQuery.js#mergeQueryContext).
    const plan = await planTurn(provider, firestore, uid, text, { queryContext: body.queryContext || null });
    if (plan.usage) {
      await logAiUsage(firestore, {
        uid, source: 'web_text', kind: 'gpt', model: plan.usage.model, operation: plan.operation, proReason: plan.proReason,
        inputTokens: plan.usage.inputTokens, outputTokens: plan.usage.outputTokens, cachedTokens: plan.usage.cachedTokens,
      });
    }
    return json(plan, 200, AI_CORS_HEADERS);
  } catch (err) {
    console.error('handleAiChat failed', err);
    return json({ error: 'ai_unavailable', message: String(err.message || err) }, 502, AI_CORS_HEADERS);
  }
}

// Голосовой ход: тело запроса — сырые байты записи (Content-Type: реальный mime от
// MediaRecorder). Сначала распознаём в текст (SpeechKit), дальше — та же логика, что в
// handleAiChat, плюс transcript в ответе, чтобы клиент показал "ты сказал: ..." до ответа AI
// (см. п.5 просьбы: пользователь должен видеть, что именно распознала система).
async function handleAiVoice(req, env, firestore) {
  if (req.method === 'OPTIONS') return new Response(null, { headers: AI_CORS_HEADERS });
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405, AI_CORS_HEADERS);
  let uid;
  try {
    uid = await requireFirebaseUid(req, env, firestore);
  } catch (err) {
    return json({ error: 'unauthorized' }, 401, AI_CORS_HEADERS);
  }
  // См. requirePremiumOrDeny в handleAiChat — здесь ЕЩЁ важнее: без этой проверки SpeechKit
  // (платный ДО планирования, сам по себе) вызывался бы для любого вошедшего пользователя вообще
  // без подписки (см. ТЗ п.24/34: "нельзя вызвать YandexGPT/SpeechKit даже напрямую").
  const denied = await requirePremiumOrDeny(firestore, uid);
  if (denied) return denied;
  // Фронтенд (index.html) всегда шлёт сюда сырой PCM16 моно (декодированный из записи браузера
  // через Web Audio API — см. audioBlobToPcm16), а не оригинальный webm/ogg от MediaRecorder:
  // раньше это поле бралось из mime-типа MediaRecorder напрямую и лейблилось как "oggopus", хотя
  // Chrome/Firefox пишут WebM-контейнер, а не настоящий Ogg — SpeechKit не мог разобрать звук,
  // распознавание просто не работало. Частота дискретизации — из Content-Type (audio/l16;rate=N).
  const contentType = req.headers.get('content-type') || '';
  const rateMatch = /rate=(\d+)/.exec(contentType);
  const sampleRateHertz = rateMatch ? Number(rateMatch[1]) : 16000;
  const audioBytes = await req.arrayBuffer();
  if (!audioBytes.byteLength) return json({ error: 'empty audio' }, 400, AI_CORS_HEADERS);
  // Клиент уже сам не даёт записать больше AI_VOICE_MAX_SECONDS (см. index.html), но это только
  // UX-ограничение — сам эндпоинт публичный по HTTP, поэтому лимит нужно проверить и тут:
  // PCM16 моно — 2 байта на сэмпл, отсюда длительность в секундах без декодирования звука.
  const durationSeconds = audioBytes.byteLength / 2 / sampleRateHertz;
  if (durationSeconds > AI_VOICE_MAX_SECONDS) {
    return json({ error: 'voice_too_long', message: `Голосовое сообщение длиннее ${AI_VOICE_MAX_SECONDS} секунд — не обработано` }, 400, AI_CORS_HEADERS);
  }
  try {
    const provider = createYandexProvider(env);
    // Один trace_id на весь ход (STT + возможный GPT-вызов) — см. п.17 аудита.
    const traceId = crypto.randomUUID();
    const transcript = await provider.transcribe(audioBytes, { format: 'lpcm', sampleRateHertz });
    await logAiUsage(firestore, { uid, source: 'web_voice', kind: 'stt', traceId, speechSeconds: durationSeconds });
    if (!transcript.trim()) {
      return json({ transcript: '', error: 'empty_transcript' }, 200, AI_CORS_HEADERS);
    }
    // См. п.15 аудита — дубль распознанного текста (например повторная отправка того же
    // аудио) не должен стоить второго GPT-вызова.
    if (isDuplicateTurn(uid, transcript)) {
      return json({ transcript, error: 'duplicate_request', message: 'Предыдущий запрос ещё обрабатывается' }, 429, AI_CORS_HEADERS);
    }
    const plan = await planTurn(provider, firestore, uid, transcript);
    if (plan.usage) {
      await logAiUsage(firestore, {
        uid, source: 'web_voice', kind: 'gpt', model: plan.usage.model, operation: plan.operation, proReason: plan.proReason,
        traceId, inputTokens: plan.usage.inputTokens, outputTokens: plan.usage.outputTokens, cachedTokens: plan.usage.cachedTokens,
      });
    }
    return json({ transcript, ...plan }, 200, AI_CORS_HEADERS);
  } catch (err) {
    console.error('handleAiVoice failed', err);
    return json({ error: 'ai_unavailable', message: String(err.message || err) }, 502, AI_CORS_HEADERS);
  }
}

// Подтверждение: клиент присылает ровно те actions, что получил от /ai/chat или /ai/voice
// (после того, как пользователь нажал "Добавить всё" — см. п.16 просьбы, ничего не пишется
// без явного подтверждения нескольких изменений сразу). confirmActions заново валидирует
// каждое действие перед исполнением — не доверяет тому, что пришло от клиента, целиком.
async function handleAiConfirm(req, env, firestore) {
  if (req.method === 'OPTIONS') return new Response(null, { headers: AI_CORS_HEADERS });
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405, AI_CORS_HEADERS);
  let uid;
  try {
    uid = await requireFirebaseUid(req, env, firestore);
  } catch (err) {
    return json({ error: 'unauthorized' }, 401, AI_CORS_HEADERS);
  }
  const body = await req.json().catch(() => ({}));
  const results = await confirmActions(firestore, uid, body.actions);
  return json({ results }, 200, AI_CORS_HEADERS);
}

// Секретный вход в панель разработчика из приложения (веб-версия "/admin <пароль>" в боте —
// см. handleTelegramWebhook) — пароль сверяется с env.ADMIN_SECRET, сам никогда не попадает
// в Firestore или код, только флаг isAdmin на уже вошедшем пользователе.
async function handleAdminUnlock(req, env, firestore) {
  if (req.method === 'OPTIONS') return new Response(null, { headers: AI_CORS_HEADERS });
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405, AI_CORS_HEADERS);
  let uid;
  try {
    uid = await requireFirebaseUid(req, env, firestore);
  } catch (err) {
    return json({ error: 'unauthorized' }, 401, AI_CORS_HEADERS);
  }
  const body = await req.json().catch(() => ({}));
  const result = await tryUnlockAdmin(firestore, env, uid, body.password);
  return json(result, result.ok ? 200 : 403, AI_CORS_HEADERS);
}

// Выход из режима разработчика — по просьбе пользователя. Не требует уже быть админом (снять
// с себя то, чего и так нет — безобидный no-op), достаточно быть просто вошедшим пользователем.
async function handleAdminLock(req, env, firestore) {
  if (req.method === 'OPTIONS') return new Response(null, { headers: AI_CORS_HEADERS });
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405, AI_CORS_HEADERS);
  let uid;
  try {
    uid = await requireFirebaseUid(req, env, firestore);
  } catch (err) {
    return json({ error: 'unauthorized' }, 401, AI_CORS_HEADERS);
  }
  const result = await lockAdmin(firestore, uid);
  return json(result, 200, AI_CORS_HEADERS);
}

// Данные для панели разработчика: AI-траты (см. usage.js), обращения в поддержку, промокоды,
// заметки для разработки, статистика пользователей — одним запросом, чтобы не плодить
// round-trips на каждый виджет панели.
async function handleAdminSummary(req, env, firestore) {
  if (req.method === 'OPTIONS') return new Response(null, { headers: AI_CORS_HEADERS });
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405, AI_CORS_HEADERS);
  let uid;
  try {
    uid = await requireFirebaseUid(req, env, firestore);
  } catch (err) {
    return json({ error: 'unauthorized' }, 401, AI_CORS_HEADERS);
  }
  if (!(await isUserAdmin(firestore, uid))) return json({ error: 'forbidden' }, 403, AI_CORS_HEADERS);
  const [usage, support, promoCodes, devRequests, userStats] = await Promise.all([
    getUsageOverview(firestore),
    listSupportMessages(firestore),
    listPromoCodes(firestore),
    listDevRequests(firestore),
    getUserStatsOverview(firestore),
  ]);
  return json({ usage, support, promoCodes, devRequests, userStats }, 200, AI_CORS_HEADERS);
}

async function handleAdminDevRequestSend(req, env, firestore) {
  if (req.method === 'OPTIONS') return new Response(null, { headers: AI_CORS_HEADERS });
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405, AI_CORS_HEADERS);
  let uid;
  try {
    uid = await requireFirebaseUid(req, env, firestore);
  } catch (err) {
    return json({ error: 'unauthorized' }, 401, AI_CORS_HEADERS);
  }
  if (!(await isUserAdmin(firestore, uid))) return json({ error: 'forbidden' }, 403, AI_CORS_HEADERS);
  const body = await req.json().catch(() => ({}));
  const result = await submitDevRequest(firestore, { uid, text: body.text });
  return json(result, result.ok ? 200 : 400, AI_CORS_HEADERS);
}

// Убрать заметку из списка после того, как правки сделаны — та же двойная авторизация, что и у
// /admin/devrequests (обычный админ-токен ИЛИ X-Admin-Secret), чтобы внешняя автоматизация,
// которая читает заметки по секрету, могла ими же и убирать закрытые, не открывая приложение.
async function handleAdminDevRequestResolve(req, env, firestore) {
  if (req.method === 'OPTIONS') return new Response(null, { headers: AI_CORS_HEADERS });
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405, AI_CORS_HEADERS);
  const secretHeader = req.headers.get('x-admin-secret');
  let authorized = !!(env.ADMIN_SECRET && secretHeader && secretHeader === env.ADMIN_SECRET);
  if (!authorized) {
    try {
      const uid = await requireFirebaseUid(req, env, firestore);
      authorized = await isUserAdmin(firestore, uid);
    } catch (err) {
      authorized = false;
    }
  }
  if (!authorized) return json({ error: 'forbidden' }, 403, AI_CORS_HEADERS);
  const body = await req.json().catch(() => ({}));
  const result = await resolveDevRequest(firestore, body.id);
  return json(result, result.ok ? 200 : 400, AI_CORS_HEADERS);
}

// Список заметок для разработки — единственный эндпоинт, рассчитанный на то, что его будут
// опрашивать не из самого приложения, а скриптом/расписанием (см. просьбу пользователя "чтобы
// какие-то запросы присылались прямяком тебе" — Worker технически не может САМ дотянуться и
// прислать сообщение в чужую переписку, поэтому вместо push — то, что можно periodически
// забирать по секрету, минуя обычный вход через Firebase). Принимает ЛИБО обычный Firebase-токен
// админа (как везде), ЛИБО заголовок X-Admin-Secret с тем же паролем, что и /admin/unlock —
// для автоматизации, у которой нет и не должно быть настоящего пользовательского логина.
async function handleAdminDevRequests(req, env, firestore) {
  if (req.method === 'OPTIONS') return new Response(null, { headers: AI_CORS_HEADERS });
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405, AI_CORS_HEADERS);
  const secretHeader = req.headers.get('x-admin-secret');
  let authorized = !!(env.ADMIN_SECRET && secretHeader && secretHeader === env.ADMIN_SECRET);
  if (!authorized) {
    try {
      const uid = await requireFirebaseUid(req, env, firestore);
      authorized = await isUserAdmin(firestore, uid);
    } catch (err) {
      authorized = false;
    }
  }
  if (!authorized) return json({ error: 'forbidden' }, 403, AI_CORS_HEADERS);
  const devRequests = await listDevRequests(firestore);
  return json({ devRequests }, 200, AI_CORS_HEADERS);
}

async function handleAdminCreatePromo(req, env, firestore) {
  if (req.method === 'OPTIONS') return new Response(null, { headers: AI_CORS_HEADERS });
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405, AI_CORS_HEADERS);
  let uid;
  try {
    uid = await requireFirebaseUid(req, env, firestore);
  } catch (err) {
    return json({ error: 'unauthorized' }, 401, AI_CORS_HEADERS);
  }
  if (!(await isUserAdmin(firestore, uid))) return json({ error: 'forbidden' }, 403, AI_CORS_HEADERS);
  const body = await req.json().catch(() => ({}));
  const code = await createPromoCode(firestore, { maxUses: body.maxUses, note: body.note });
  return json({ code }, 200, AI_CORS_HEADERS);
}

// Активация промокода — доступна любому вошедшему пользователю (не только админу), это же
// действие доступно и прямо в Telegram простой отправкой кода текстом (см. handleTelegramFreeText).
// -------- Пользователи в панели разработчика (см. ТЗ п.27-30) --------
async function handleAdminUsersList(req, env, firestore) {
  if (req.method === 'OPTIONS') return new Response(null, { headers: AI_CORS_HEADERS });
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405, AI_CORS_HEADERS);
  let uid;
  try {
    uid = await requireFirebaseUid(req, env, firestore);
  } catch (err) {
    return json({ error: 'unauthorized' }, 401, AI_CORS_HEADERS);
  }
  if (!(await isUserAdmin(firestore, uid))) return json({ error: 'forbidden' }, 403, AI_CORS_HEADERS);
  const users = await listAllUsers(firestore);
  return json({ users }, 200, AI_CORS_HEADERS);
}

// Карточка одного пользователя (см. ТЗ п.27: имя/email/id/Premium статус/дата окончания/источник/
// AI usage) — email у Telegram-входа нет, показываем то, что реально есть (имя/username/uid).
async function handleAdminUserDetail(req, env, firestore) {
  if (req.method === 'OPTIONS') return new Response(null, { headers: AI_CORS_HEADERS });
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405, AI_CORS_HEADERS);
  let uid;
  try {
    uid = await requireFirebaseUid(req, env, firestore);
  } catch (err) {
    return json({ error: 'unauthorized' }, 401, AI_CORS_HEADERS);
  }
  if (!(await isUserAdmin(firestore, uid))) return json({ error: 'forbidden' }, 403, AI_CORS_HEADERS);
  const body = await req.json().catch(() => ({}));
  let targetUid = String(body.uid || '');
  // Поиск по нику вместо uid (см. ТЗ: "отправив этот ник в панели разработчика давался Атлас") —
  // тот же самый ответ, что и по клику в списке, просто другой способ найти пользователя, когда
  // его uid неизвестен/неудобно листать список руками.
  if (!targetUid && body.username) {
    const found = await findUserByUsername(firestore, body.username);
    if (!found) return json({ error: `Пользователь с ником «${String(body.username).trim()}» не найден` }, 404, AI_CORS_HEADERS);
    targetUid = found.uid;
  }
  if (!targetUid) return json({ error: 'missing uid' }, 400, AI_CORS_HEADERS);
  const [user, usage] = await Promise.all([
    firestore.getDoc(`users/${targetUid}`),
    getUserUsage(firestore, targetUid),
  ]);
  if (!user) return json({ error: 'not found' }, 404, AI_CORS_HEADERS);
  return json({
    uid: targetUid,
    name: user.telegramFirstName || user.telegramUsername || targetUid,
    telegramUsername: user.telegramUsername || null,
    isAdmin: !!user.isAdmin,
    subscription: user.subscription || null,
    usage,
  }, 200, AI_CORS_HEADERS);
}

// +30/+90/бессрочно (см. ТЗ п.28/29) — days ИЛИ lifetime:true, одна и та же функция
// SubscriptionService.grantPremium, которой позже будет пользоваться и payment webhook (ТЗ п.26/31).
async function handleAdminUserGrant(req, env, firestore) {
  if (req.method === 'OPTIONS') return new Response(null, { headers: AI_CORS_HEADERS });
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405, AI_CORS_HEADERS);
  let uid;
  try {
    uid = await requireFirebaseUid(req, env, firestore);
  } catch (err) {
    return json({ error: 'unauthorized' }, 401, AI_CORS_HEADERS);
  }
  if (!(await isUserAdmin(firestore, uid))) return json({ error: 'forbidden' }, 403, AI_CORS_HEADERS);
  const body = await req.json().catch(() => ({}));
  const targetUid = String(body.uid || '');
  if (!targetUid) return json({ error: 'missing uid' }, 400, AI_CORS_HEADERS);
  const days = body.lifetime ? null : Number(body.days) || null;
  if (!body.lifetime && !days) return json({ error: 'need days or lifetime' }, 400, AI_CORS_HEADERS);
  const subscription = await grantPremium(firestore, targetUid, { days, lifetime: !!body.lifetime, source: 'admin', grantedBy: uid });
  return json({ ok: true, subscription }, 200, AI_CORS_HEADERS);
}

async function handleAdminUserRevoke(req, env, firestore) {
  if (req.method === 'OPTIONS') return new Response(null, { headers: AI_CORS_HEADERS });
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405, AI_CORS_HEADERS);
  let uid;
  try {
    uid = await requireFirebaseUid(req, env, firestore);
  } catch (err) {
    return json({ error: 'unauthorized' }, 401, AI_CORS_HEADERS);
  }
  if (!(await isUserAdmin(firestore, uid))) return json({ error: 'forbidden' }, 403, AI_CORS_HEADERS);
  const body = await req.json().catch(() => ({}));
  const targetUid = String(body.uid || '');
  if (!targetUid) return json({ error: 'missing uid' }, 400, AI_CORS_HEADERS);
  const subscription = await revokePremium(firestore, targetUid);
  return json({ ok: true, subscription }, 200, AI_CORS_HEADERS);
}

// Сохранение правила классификации после ручного исправления категории пользователем (см. ТЗ
// п.10) — вызывается из формы редактирования операции в index.html, не из AI-пайплайна напрямую.
async function handleFinanceClassificationRule(req, env, firestore) {
  if (req.method === 'OPTIONS') return new Response(null, { headers: AI_CORS_HEADERS });
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405, AI_CORS_HEADERS);
  let uid;
  try {
    uid = await requireFirebaseUid(req, env, firestore);
  } catch (err) {
    return json({ error: 'unauthorized' }, 401, AI_CORS_HEADERS);
  }
  const body = await req.json().catch(() => ({}));
  const result = await saveClassificationRule(firestore, uid, {
    keyText: body.keyText, category: body.category, subcategory: body.subcategory,
  });
  return json(result, result.ok ? 200 : 400, AI_CORS_HEADERS);
}

async function handlePromoRedeem(req, env, firestore) {
  if (req.method === 'OPTIONS') return new Response(null, { headers: AI_CORS_HEADERS });
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405, AI_CORS_HEADERS);
  let uid;
  try {
    uid = await requireFirebaseUid(req, env, firestore);
  } catch (err) {
    return json({ error: 'unauthorized' }, 401, AI_CORS_HEADERS);
  }
  const body = await req.json().catch(() => ({}));
  const code = String(body.code || '').trim();
  // То же поле "Промокод" в приложении удваивается и как вход в панель разработчика — по
  // просьбе пользователя не заводить для пароля отдельное поле. Сравнение строгое, поэтому
  // реальный промокод никогда с ним не перепутается (см. такую же логику в
  // handleTelegramFreeText для Telegram).
  if (env.ADMIN_SECRET && code === env.ADMIN_SECRET) {
    const result = await tryUnlockAdmin(firestore, env, uid, code);
    return json({ ...result, admin: true }, result.ok ? 200 : 403, AI_CORS_HEADERS);
  }
  const result = await redeemPromoCode(firestore, uid, code);
  return json(result, result.ok ? 200 : 400, AI_CORS_HEADERS);
}

async function handleSupportSend(req, env, firestore) {
  if (req.method === 'OPTIONS') return new Response(null, { headers: AI_CORS_HEADERS });
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405, AI_CORS_HEADERS);
  let uid;
  try {
    uid = await requireFirebaseUid(req, env, firestore);
  } catch (err) {
    return json({ error: 'unauthorized' }, 401, AI_CORS_HEADERS);
  }
  const body = await req.json().catch(() => ({}));
  const result = await submitSupportMessage(firestore, { uid, text: body.text, source: 'web' });
  return json(result, result.ok ? 200 : 400, AI_CORS_HEADERS);
}

export default {
  async fetch(req, env) {
    const firestore = createFirestoreClient(env.FIREBASE_PROJECT_ID, env.FIREBASE_CLIENT_EMAIL, env.FIREBASE_PRIVATE_KEY);
    const url = new URL(req.url);
    if (url.pathname.startsWith('/avatar/')) {
      return handleAvatar(env, firestore, url.pathname.slice('/avatar/'.length));
    }
    switch (url.pathname) {
      case '/telegramAuthVerify':
        return handleTelegramAuthVerify(req, env, firestore);
      case '/telegramLinkAuth':
        return handleTelegramLinkAuth(req, env, firestore);
      case '/telegramWebhook':
        return handleTelegramWebhook(req, env, firestore);
      case '/ai/chat':
        return handleAiChat(req, env, firestore);
      case '/ai/voice':
        return handleAiVoice(req, env, firestore);
      case '/ai/confirm':
        return handleAiConfirm(req, env, firestore);
      case '/admin/unlock':
        return handleAdminUnlock(req, env, firestore);
      case '/admin/lock':
        return handleAdminLock(req, env, firestore);
      case '/admin/summary':
        return handleAdminSummary(req, env, firestore);
      case '/admin/promo/create':
        return handleAdminCreatePromo(req, env, firestore);
      case '/admin/users/list':
        return handleAdminUsersList(req, env, firestore);
      case '/admin/users/detail':
        return handleAdminUserDetail(req, env, firestore);
      case '/admin/users/grant':
        return handleAdminUserGrant(req, env, firestore);
      case '/admin/users/revoke':
        return handleAdminUserRevoke(req, env, firestore);
      case '/finance/classification-rule':
        return handleFinanceClassificationRule(req, env, firestore);
      case '/admin/devrequest/send':
        return handleAdminDevRequestSend(req, env, firestore);
      case '/admin/devrequest/resolve':
        return handleAdminDevRequestResolve(req, env, firestore);
      case '/admin/devrequests':
        return handleAdminDevRequests(req, env, firestore);
      case '/promo/redeem':
        return handlePromoRedeem(req, env, firestore);
      case '/support/send':
        return handleSupportSend(req, env, firestore);
      default:
        return new Response('not found', { status: 404 });
    }
  },

  async scheduled(event, env, ctx) {
    const firestore = createFirestoreClient(env.FIREBASE_PROJECT_ID, env.FIREBASE_CLIENT_EMAIL, env.FIREBASE_PRIVATE_KEY);
    ctx.waitUntil(Promise.all([
      handlePlannerReminders(env, firestore),
      runDailyDigests(env, firestore),
      runGnsPaymentReminders(env, firestore),
    ]));
  },
};
