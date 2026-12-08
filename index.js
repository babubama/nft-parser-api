/**
 * NFT Parser — Telegram bot Worker
 * Cloudflare Workers (ES modules) + D1
 *
 * Required bindings/secrets:
 *   BOT_TOKEN             Telegram bot token (secret)
 *   WEBHOOK_SECRET        Telegram webhook secret token (secret)
 *   WEBHOOK_SETUP_KEY     Protects /setup/webhook (secret)
 *   DB                    D1 database binding
 *
 * Optional secrets/vars:
 *   GETGEMS_API_KEY       Getgems Public Read API authorization value
 *   TON_TO_STARS          Estimated Stars per 1 TON; configure from a trusted rate source
 *   MAX_PRICE_PAGES       Max Getgems result pages to inspect (default 2, max 5)
 *
 * Finder scope: this does NOT scan all Telegram. It indexes users who post in
 * groups where this bot is installed and allowed to receive group messages.
 * Message text is never persisted. Only public username, Telegram language code,
 * language counters, gift count and source chat metadata are stored.
 */

const BUTTON_FIND = "Найти людей с NFT";
const BUTTON_PRICE = "Узнать цену NFT";
const WEBHOOK_PATH = "/telegram/webhook";
const STATE_AWAITING_LINK = "awaiting_nft_link";
const DAY_SECONDS = 24 * 60 * 60;
const MAX_FIND_RESULTS = 20;
const TG_API = "https://api.telegram.org";
const GETGEMS_API = "https://api.getgems.io/public-api";

const MENU = {
  keyboard: [[{ text: BUTTON_FIND }], [{ text: BUTTON_PRICE }]],
  resize_keyboard: true,
  is_persistent: true,
  input_field_placeholder: "Выберите действие"
};

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS indexed_users (
    user_id INTEGER PRIMARY KEY,
    username TEXT,
    language_code TEXT,
    russian_messages INTEGER NOT NULL DEFAULT 0,
    other_messages INTEGER NOT NULL DEFAULT 0,
    has_nft INTEGER NOT NULL DEFAULT 0,
    nft_count INTEGER NOT NULL DEFAULT 0,
    nft_checked_at INTEGER NOT NULL DEFAULT 0,
    last_seen_at INTEGER NOT NULL DEFAULT 0,
    source_chat_id TEXT,
    source_chat_title TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_indexed_users_finder
    ON indexed_users(has_nft, language_code, russian_messages, last_seen_at)`,
  `CREATE TABLE IF NOT EXISTS user_seen (
    requester_id INTEGER NOT NULL,
    target_id INTEGER NOT NULL,
    seen_at INTEGER NOT NULL,
    PRIMARY KEY (requester_id, target_id)
  )`,
  `CREATE TABLE IF NOT EXISTS user_states (
    user_id INTEGER PRIMARY KEY,
    state TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS opted_out_users (
    user_id INTEGER PRIMARY KEY,
    opted_out_at INTEGER NOT NULL
  )`
];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/") {
      return json({ service: "NFT Parser", status: "online", version: "1.0.0" });
    }

    if (request.method === "GET" && url.pathname === "/health") {
      return json({
        service: "NFT Parser",
        status: "ok",
        telegramConfigured: Boolean(env.BOT_TOKEN),
        webhookSecretConfigured: Boolean(env.WEBHOOK_SECRET),
        databaseConfigured: Boolean(env.DB),
        getgemsConfigured: Boolean(env.GETGEMS_API_KEY),
        starsRateConfigured: Number.isFinite(Number(env.TON_TO_STARS)) && Number(env.TON_TO_STARS) > 0
      });
    }

    if (request.method === "GET" && url.pathname === "/setup/webhook") {
      return setupWebhook(url, env);
    }

    if (request.method === "POST" && url.pathname === WEBHOOK_PATH) {
      if (!env.BOT_TOKEN || !env.WEBHOOK_SECRET) {
        return json({ ok: false, error: "BOT_TOKEN or WEBHOOK_SECRET is not configured" }, 500);
      }

      const receivedSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
      if (!constantTimeEqual(receivedSecret, env.WEBHOOK_SECRET)) {
        return new Response("Unauthorized", { status: 401 });
      }

      let update;
      try {
        update = await request.json();
      } catch {
        return json({ ok: false, error: "Invalid JSON" }, 400);
      }

      // Acknowledge Telegram quickly; process the update in the background.
      ctx.waitUntil(handleUpdate(update, env).catch((error) => {
        console.error("update processing failed", safeError(error));
      }));
      return json({ ok: true });
    }

    return json({ ok: false, error: "Not found" }, 404);
  }
};

async function setupWebhook(url, env) {
  const key = url.searchParams.get("key") || "";
  if (!env.WEBHOOK_SETUP_KEY || !constantTimeEqual(key, env.WEBHOOK_SETUP_KEY)) {
    return new Response("Unauthorized", { status: 401 });
  }
  if (!env.BOT_TOKEN || !env.WEBHOOK_SECRET) {
    return json({ ok: false, error: "Set BOT_TOKEN and WEBHOOK_SECRET first" }, 400);
  }

  const webhookUrl = `${url.origin}${WEBHOOK_PATH}`;
  const result = await telegram(env, "setWebhook", {
    url: webhookUrl,
    secret_token: env.WEBHOOK_SECRET,
    allowed_updates: ["message", "my_chat_member"],
    drop_pending_updates: false
  });

  if (!result.ok) {
    return json({ ok: false, error: "Telegram rejected setWebhook", details: result.description || "unknown" }, 502);
  }
  return json({ ok: true, webhook: webhookUrl, telegram: result.result });
}

async function handleUpdate(update, env) {
  if (!env.DB) {
    console.error("D1 binding DB is missing");
    return;
  }
  await ensureSchema(env.DB);

  if (update.my_chat_member) {
    await handleBotAddedToGroup(update.my_chat_member, env);
    return;
  }

  const message = update.message;
  if (!message || !message.chat || !message.from || message.from.is_bot) return;

  const chatType = message.chat.type;
  const text = typeof message.text === "string" ? message.text.trim() : "";

  if (chatType === "group" || chatType === "supergroup") {
    if (text.startsWith("/optout")) {
      await optOutUser(message.from.id, message.chat.id, env);
      return;
    }
    if (text.startsWith("/optin")) {
      await optInUser(message.from.id, message.chat.id, env);
      return;
    }
    await indexGroupUser(message, env);
    return;
  }

  if (chatType !== "private") return;

  if (text === "/start" || text === "/help") {
    await clearUserState(message.from.id, env.DB);
    await sendMessage(env, message.chat.id,
      "NFT Parser\n\nВыберите одну из двух функций:\n\n«Найти людей с NFT» — поиск публичных профилей, обнаруженных в подключённых тематических группах.\n\n«Узнать цену» — отправьте ссылку на коллекционный подарок t.me/nft после выбора кнопки.",
      { reply_markup: MENU }
    );
    return;
  }

  if (text === "/optout") {
    await optOutUser(message.from.id, message.chat.id, env);
    return;
  }

  if (text === "/optin") {
    await optInUser(message.from.id, message.chat.id, env);
    return;
  }

  if (text === BUTTON_FIND) {
    await findUsers(message.from.id, message.chat.id, env);
    return;
  }

  if (text === BUTTON_PRICE) {
    await setUserState(message.from.id, STATE_AWAITING_LINK, env.DB);
    await sendMessage(env, message.chat.id,
      "Пришлите ссылку на коллекционный подарок, например https://t.me/nft/UniqueGiftName-123. Ссылка проверится автоматически.",
      { reply_markup: MENU }
    );
    return;
  }

  const state = await getUserState(message.from.id, env.DB);
  if (state === STATE_AWAITING_LINK) {
    if (text === "/cancel") {
      await clearUserState(message.from.id, env.DB);
      await sendMessage(env, message.chat.id, "Проверка отменена.", { reply_markup: MENU });
      return;
    }
    await clearUserState(message.from.id, env.DB);
    await checkGiftPrice(text, message.chat.id, env);
    return;
  }

  await sendMessage(env, message.chat.id, "Используйте две кнопки меню ниже.", { reply_markup: MENU });
}

async function ensureSchema(db) {
  await db.batch(SCHEMA_STATEMENTS.map((sql) => db.prepare(sql)));
}

async function handleBotAddedToGroup(update, env) {
  const chat = update.chat;
  const newStatus = update.new_chat_member && update.new_chat_member.status;
  const oldStatus = update.old_chat_member && update.old_chat_member.status;
  const wasNotMember = !["member", "administrator", "creator"].includes(oldStatus);
  const isNowMember = ["member", "administrator", "creator"].includes(newStatus);
  if (!chat || !["group", "supergroup"].includes(chat.type) || !wasNotMember || !isNowMember) return;

  const notice =
    "NFT Parser подключён. Поиск индексирует только сообщения участников групп с публичным @username, где бот установлен и получает сообщения. Сохраняются только username, язык клиента и счётчики языка/подарков; текст сообщений не сохраняется. Чтобы исключить свой профиль, напишите /optout.";
  await sendMessage(env, chat.id, notice).catch((error) => console.error("group notice failed", safeError(error)));
}

async function indexGroupUser(message, env) {
  // Index only publicly addressable groups; do not build a directory from private groups.
  if (!message.chat || !message.chat.username) return;
  const user = message.from;
  if (!user || user.is_bot || !user.id) return;
  const optedOut = await env.DB.prepare("SELECT user_id FROM opted_out_users WHERE user_id = ?")
    .bind(user.id).first();
  if (optedOut) return;
  const chat = message.chat;
  const body = typeof message.text === "string" ? message.text : (typeof message.caption === "string" ? message.caption : "");
  if (!user.username && !user.language_code && !containsCyrillic(body)) return;

  const now = Math.floor(Date.now() / 1000);
  const isRu = looksRussian(body);
  const lang = typeof user.language_code === "string" ? user.language_code.toLowerCase() : null;

  await env.DB.prepare(`
    INSERT INTO indexed_users (
      user_id, username, language_code, russian_messages, other_messages,
      last_seen_at, source_chat_id, source_chat_title
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      username = COALESCE(excluded.username, indexed_users.username),
      language_code = COALESCE(excluded.language_code, indexed_users.language_code),
      russian_messages = indexed_users.russian_messages + excluded.russian_messages,
      other_messages = indexed_users.other_messages + excluded.other_messages,
      last_seen_at = excluded.last_seen_at,
      source_chat_id = excluded.source_chat_id,
      source_chat_title = excluded.source_chat_title
  `).bind(
    user.id,
    user.username || null,
    lang,
    isRu ? 1 : 0,
    isRu ? 0 : (body.length > 0 ? 1 : 0),
    now,
    String(chat.id),
    chat.title || chat.username || "Telegram group"
  ).run();

  const previous = await env.DB.prepare(
    "SELECT nft_checked_at FROM indexed_users WHERE user_id = ?"
  ).bind(user.id).first();

  if (!previous || now - Number(previous.nft_checked_at || 0) >= DAY_SECONDS) {
    await refreshUserGifts(user.id, env);
  }
}

function containsCyrillic(value) {
  return /[А-Яа-яЁё]/.test(value || "");
}

function looksRussian(value) {
  if (!value || value.length < 4) return false;
  const letters = value.match(/[A-Za-zА-Яа-яЁё]/g) || [];
  if (letters.length < 4) return false;
  const cyrillic = value.match(/[А-Яа-яЁё]/g) || [];
  const ratio = cyrillic.length / letters.length;
  const commonRussian = /\b(и|в|во|не|что|это|как|на|я|мы|вы|они|привет|спасибо|да|нет|тоже|можно|будет|есть)\b/i.test(value);
  return ratio >= 0.35 && (cyrillic.length >= 5 || commonRussian);
}

async function refreshUserGifts(userId, env) {
  const now = Math.floor(Date.now() / 1000);
  let uniqueCount = 0;
  let offset = "";
  let checkedSuccessfully = false;

  try {
    for (let page = 0; page < 3; page += 1) {
      const args = { user_id: userId, limit: 100 };
      if (offset) args.offset = offset;
      const response = await telegram(env, "getUserGifts", args);
      if (!response.ok) throw new Error(response.description || "getUserGifts failed");

      checkedSuccessfully = true;
      const payload = response.result || {};
      const gifts = Array.isArray(payload.gifts) ? payload.gifts : [];
      uniqueCount += gifts.filter((item) => item && item.type === "unique" && item.gift && !item.gift.is_burned).length;
      offset = typeof payload.next_offset === "string" ? payload.next_offset : "";
      if (!offset || gifts.length === 0) break;
    }
  } catch (error) {
    console.warn("getUserGifts unavailable for user", userId, safeError(error));
  }

  if (checkedSuccessfully) {
    await env.DB.prepare(`
      UPDATE indexed_users
      SET has_nft = ?, nft_count = ?, nft_checked_at = ?
      WHERE user_id = ?
    `).bind(uniqueCount > 0 ? 1 : 0, uniqueCount, now, userId).run();
  } else {
    // Avoid repeatedly querying an inaccessible account on every new message.
    await env.DB.prepare(
      "UPDATE indexed_users SET nft_checked_at = ? WHERE user_id = ?"
    ).bind(now, userId).run();
  }
}

async function findUsers(requesterId, chatId, env) {
  const results = await env.DB.prepare(`
    SELECT u.user_id, u.username, u.nft_count, u.source_chat_title
    FROM indexed_users u
    WHERE u.has_nft = 1
      AND u.username IS NOT NULL
      AND LENGTH(u.username) > 0
      AND u.user_id != ?
      AND (
        LOWER(COALESCE(u.language_code, '')) = 'ru'
        OR LOWER(COALESCE(u.language_code, '')) LIKE 'ru-%'
        OR (u.russian_messages >= 2 AND u.russian_messages > u.other_messages)
      )
      AND NOT EXISTS (
        SELECT 1 FROM user_seen s
        WHERE s.requester_id = ? AND s.target_id = u.user_id
      )
    ORDER BY u.last_seen_at DESC
    LIMIT ${MAX_FIND_RESULTS}
  `).bind(requesterId, requesterId).all();

  const users = results && Array.isArray(results.results) ? results.results : [];
  if (users.length === 0) {
    await sendMessage(env, chatId,
      "Пока нет новых подтверждённых профилей.\n\nПоиск работает по участникам тематических групп, где установлен NFT Parser. Добавьте бота в подходящие группы, отключите Privacy Mode через BotFather (/setprivacy → Disable) и дождитесь, пока участники начнут писать. Бот проверяет наличие уникальных подарков, а не угадывает по имени.\n\nКогда появятся новые профили, следующая проверка покажет их автоматически.",
      { reply_markup: MENU }
    );
    return;
  }

  const now = Math.floor(Date.now() / 1000);
  await env.DB.batch(users.map((user) => env.DB.prepare(
    "INSERT OR IGNORE INTO user_seen (requester_id, target_id, seen_at) VALUES (?, ?, ?)"
  ).bind(requesterId, user.user_id, now)));

  const lines = users.map((user, index) => {
    const username = String(user.username).replace(/^@/, "");
    const count = Number(user.nft_count || 0);
    return `${index + 1}. @${username} — уникальных подарков: ${count}\nhttps://t.me/${username}`;
  });

  await sendMessage(env, chatId,
    `Найдено профилей: ${users.length} из 20\n\n${lines.join("\n\n")}\n\nНажмите «${BUTTON_FIND}» ещё раз, чтобы получить следующую порцию без повторов. Поиск продолжается по мере накопления новых профилей.`,
    { reply_markup: MENU }
  );
}

async function optOutUser(userId, chatId, env) {
  await env.DB.batch([
    env.DB.prepare("INSERT OR REPLACE INTO opted_out_users (user_id, opted_out_at) VALUES (?, ?)").bind(userId, Math.floor(Date.now() / 1000)),
    env.DB.prepare("DELETE FROM indexed_users WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM user_seen WHERE target_id = ? OR requester_id = ?").bind(userId, userId)
  ]);
  await sendMessage(env, chatId, "Профиль удалён из индекса NFT Parser. Повторная индексация отключена. Для возврата напишите /optin.",
    chatId < 0 ? {} : { reply_markup: MENU }
  );
}

async function optInUser(userId, chatId, env) {
  await env.DB.prepare("DELETE FROM opted_out_users WHERE user_id = ?").bind(userId).run();
  await sendMessage(env, chatId, "Индексация профиля снова разрешена. Профиль появится в поиске после следующего сообщения в публичной тематической группе.",
    chatId < 0 ? {} : { reply_markup: MENU }
  );
}

async function setUserState(userId, state, db) {
  await db.prepare(`
    INSERT INTO user_states (user_id, state, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at
  `).bind(userId, state, Math.floor(Date.now() / 1000)).run();
}

async function getUserState(userId, db) {
  const row = await db.prepare("SELECT state FROM user_states WHERE user_id = ?").bind(userId).first();
  return row ? row.state : null;
}

async function clearUserState(userId, db) {
  await db.prepare("DELETE FROM user_states WHERE user_id = ?").bind(userId).run();
}

function parseGiftLink(input) {
  const raw = String(input || "").trim();
  if (!raw || raw.length > 500) return null;

  let url;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return null;
  }

  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  let name = "";
  if (["t.me", "telegram.me"].includes(host) && url.pathname.startsWith("/nft/")) {
    name = url.pathname.split("/").filter(Boolean)[1] || "";
  } else if (host === "fragment.com" && url.pathname.startsWith("/gift/")) {
    name = url.pathname.split("/").filter(Boolean)[1] || "";
  } else {
    return null;
  }

  name = decodeURIComponent(name).replace(/\.(html|json)$/i, "");
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(name)) return null;
  return { name, url: url.href };
}

async function checkGiftPrice(input, chatId, env) {
  const parsed = parseGiftLink(input);
  if (!parsed) {
    await sendMessage(env, chatId,
      "Не удалось распознать ссылку. Отправьте ссылку на уникальный Telegram-подарок формата https://t.me/nft/НазваниеПодарка-123.",
      { reply_markup: MENU }
    );
    return;
  }

  const giftResponse = await telegram(env, "getUniqueGift", { name: parsed.name });
  if (!giftResponse.ok || !giftResponse.result) {
    await sendMessage(env, chatId,
      "Telegram не смог найти этот уникальный подарок. Проверьте ссылку и попробуйте ещё раз. Обычные подарки без уникальной ссылки не поддерживаются.",
      { reply_markup: MENU }
    );
    return;
  }

  const gift = giftResponse.result;
  const model = gift.model && gift.model.name ? gift.model.name : "не указана";
  const symbol = gift.symbol && gift.symbol.name ? gift.symbol.name : "не указан";
  const backdrop = gift.backdrop && gift.backdrop.name ? gift.backdrop.name : "не указан";
  const metadata = [
    `Подарок: ${gift.name || parsed.name}`,
    `Коллекция: ${gift.base_name || "не указана"}`,
    `Номер: ${gift.number || "не указан"}`,
    `Модель: ${model}`,
    `Символ: ${symbol}`,
    `Фон: ${backdrop}`
  ].join("\n");

  if (!env.GETGEMS_API_KEY) {
    await sendMessage(env, chatId,
      `${metadata}\n\nРыночные объявления пока не подключены. Для расчёта нужны ключ Getgems Public Read API и активный доступ.`,
      { reply_markup: MENU }
    );
    return;
  }

  try {
    const listings = await getMatchingGiftListings(gift, env);
    if (listings.length === 0) {
      await sendMessage(env, chatId,
        `${metadata}\n\nПохожих активных объявлений в полученной выборке Getgems не найдено. Это не означает, что подарок ничего не стоит: возможно, сейчас нет сопоставимых лотов.`,
        { reply_markup: MENU }
      );
      return;
    }

    const prices = listings.map((item) => item.ton).sort((a, b) => a - b);
    const lowest = prices[0];
    const median = medianOf(prices);
    const highest = prices[prices.length - 1];
    const starsRate = Number(env.TON_TO_STARS);
    const starsLine = Number.isFinite(starsRate) && starsRate > 0
      ? `Оценка в Stars: около ${Math.round(median * starsRate).toLocaleString("ru-RU")} Stars (по настроенному курсу)`
      : "Оценка в Stars: не рассчитана — не задан курс TON_TO_STARS";

    const text = [
      metadata,
      "",
      "Оценка по активным объявлениям Getgems:",
      `Минимальное предложение: ${formatNumber(lowest)} TON`,
      `Медиана аналогичных предложений: ${formatNumber(median)} TON`,
      `Верхняя граница выборки: ${formatNumber(highest)} TON`,
      `Сопоставимых объявлений: ${prices.length}`,
      starsLine,
      "",
      "Это ориентир по ценам выставленных лотов, а не гарантированная цена продажи. Реальные сделки могут проходить дешевле или дороже.",
      "Источник: Getgems Public API."
    ].join("\n");

    await sendMessage(env, chatId, text, { reply_markup: MENU });
  } catch (error) {
    console.error("Getgems price lookup failed", safeError(error));
    await sendMessage(env, chatId,
      `${metadata}\n\nНе удалось получить рыночные объявления Getgems. Проверьте активность API-ключа и доступность API, затем повторите проверку.`,
      { reply_markup: MENU }
    );
  }
}

async function getMatchingGiftListings(gift, env) {
  const model = normalize(gift.model && gift.model.name);
  const symbol = normalize(gift.symbol && gift.symbol.name);
  const backdrop = normalize(gift.backdrop && gift.backdrop.name);
  const targetName = normalize(gift.base_name);
  const maxPagesRaw = Number(env.MAX_PRICE_PAGES || 2);
  const maxPages = Math.max(1, Math.min(5, Number.isFinite(maxPagesRaw) ? Math.floor(maxPagesRaw) : 2));
  let cursor = "";
  const matches = [];

  for (let page = 0; page < maxPages; page += 1) {
    const endpoint = new URL(`${GETGEMS_API}/v1/nfts/offchain/on-sale/gifts`);
    endpoint.searchParams.set("limit", "100");
    if (cursor) endpoint.searchParams.set("after", cursor);

    const response = await fetch(endpoint, {
      headers: {
        Authorization: env.GETGEMS_API_KEY,
        Accept: "application/json"
      }
    });
    if (!response.ok) throw new Error(`Getgems HTTP ${response.status}`);
    const data = await response.json();
    if (!data || data.success !== true || !data.response) throw new Error("Unexpected Getgems response");

    const items = Array.isArray(data.response.items) ? data.response.items : [];
    for (const item of items) {
      const score = giftMatchScore(item, { model, symbol, backdrop, targetName });
      if (score < 2) continue;
      const sale = item.sale || {};
      if (sale.currency !== "TON" || !sale.fullPrice) continue;
      const ton = parseTonAmount(sale.fullPrice);
      if (!Number.isFinite(ton) || ton <= 0) continue;
      matches.push({ ton, score, name: item.name || "" });
    }

    cursor = typeof data.response.cursor === "string" ? data.response.cursor : "";
    if (!cursor || items.length === 0) break;
  }

  // Keep the strongest matches, then report a robust price range from the cheapest comparable listings.
  matches.sort((a, b) => b.score - a.score || a.ton - b.ton);
  return matches.slice(0, 30);
}

function giftMatchScore(item, target) {
  const attrs = new Map();
  for (const attr of Array.isArray(item.attributes) ? item.attributes : []) {
    const key = normalize(attr.traitType || attr.trait_type || attr.name || "");
    const value = normalize(attr.value || "");
    if (key && value) attrs.set(key, value);
  }

  const name = normalize(item.name || "");
  let score = 0;
  const modelAttr = attrs.get("model") || attrs.get("gift model") || "";
  const symbolAttr = attrs.get("symbol") || "";
  const backdropAttr = attrs.get("backdrop") || attrs.get("background") || "";

  if (target.model && modelAttr === target.model) score += 4;
  else if (target.model && name.includes(target.model)) score += 2;

  if (target.symbol && symbolAttr === target.symbol) score += 2;
  if (target.backdrop && (backdropAttr === target.backdrop || attrs.get("background") === target.backdrop)) score += 2;
  if (target.targetName && name.includes(target.targetName)) score += 1;
  return score;
}

function parseTonAmount(raw) {
  const value = Number(raw);
  if (!Number.isFinite(value)) return NaN;
  // Getgems transaction prices are usually serialized in nanoTON; a decimal value is already TON.
  return String(raw).includes(".") || value < 10000 ? value : value / 1e9;
}

function medianOf(values) {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return 0;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function normalize(value) {
  return String(value || "").trim().toLowerCase().replace(/\s+/g, " ");
}

function formatNumber(value) {
  return Number(value).toLocaleString("ru-RU", { maximumFractionDigits: 4 });
}

async function telegram(env, method, payload) {
  const response = await fetch(`${TG_API}/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error(`Telegram returned HTTP ${response.status} without JSON`);
  }
  if (!response.ok && data && data.ok !== false) {
    throw new Error(`Telegram HTTP ${response.status}`);
  }
  return data;
}

async function sendMessage(env, chatId, text, extra = {}) {
  const result = await telegram(env, "sendMessage", {
    chat_id: chatId,
    text: String(text).slice(0, 4000),
    ...extra
  });
  if (!result.ok) throw new Error(result.description || "sendMessage failed");
  return result.result;
}

function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i += 1) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}

function safeError(error) {
  return error instanceof Error ? error.message : String(error);
}

function json(value, status = 200) {
  return new Response(JSON.stringify(value, null, 2), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
  });
}
