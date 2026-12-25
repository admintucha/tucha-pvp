// =====================================================
// ЛЕДЯНАЯ АРЕНА — сервер PvP (Render)
// WebSocket для клиента (index.html) + мост к Google Apps Script (Code.gs, действия pvp_*).
//
// Переменные окружения на Render:
//   TELEGRAM_BOT_TOKEN  — токен бота (проверка initData)
//   WEBAPP_URL          — адрес развёртывания Apps Script, оканчивается на /exec
//   PVP_SECRET          — тот же секрет, что в Script Properties
//   PORT                — Render задаёт сам
// Необязательные: FEE_PERCENT (по умолчанию 8), COUNTDOWN_MS (15000), LAUNCH_MS (8500), RESULT_MS (6000)
//
// ВАЖНО: LAUNCH_MS = 8500 = 1.5 с стрелка + 7 с полёт шарика. Должно совпадать с SPIN_MS + FLY_MS в index.html.
// Победителя выбирает ТОЛЬКО этот сервер (crypto, шанс = доля ставки). Клиент лишь рисует полёт к зоне победителя.
// Деньги: ставка списывается сразу (pvp_bet), расчёт раунда — в конце полёта (pvp_settle).
// Если сервер упал посреди раунда, при запуске вызывается pvp_recover — все открытые ставки возвращаются.
// =====================================================
"use strict";

const http = require("http");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");

// Ищем настройки под разными именами (в старой версии сервера переменные могли называться иначе)
// и, если имя нестандартное, находим значение по виду: токен бота «123456:ABC...», адрес «https://script.google.com/...».
function envFirst(names) { for (const n of names) { const v = String(process.env[n] || "").trim(); if (v) return v; } return ""; }
function envFind(re) { for (const k of Object.keys(process.env)) { const v = String(process.env[k] || "").trim(); if (re.test(v)) return v; } return ""; }
const BOT_TOKEN = envFirst(["TELEGRAM_BOT_TOKEN", "BOT_TOKEN", "TG_BOT_TOKEN", "TELEGRAM_TOKEN", "TG_TOKEN", "TOKEN"]) || envFind(/^\d{6,}:[A-Za-z0-9_-]{30,}$/);
const WEBAPP_URL = envFirst(["WEBAPP_URL", "GAS_URL", "SCRIPT_URL", "APPS_SCRIPT_URL", "GOOGLE_SCRIPT_URL", "WEB_APP_URL", "API_URL"]) || envFind(/^https:\/\/script\.google(usercontent)?\.com\//);
const PVP_SECRET = envFirst(["PVP_SECRET", "SECRET", "BRIDGE_SECRET", "PVP_KEY", "GAS_SECRET", "SCRIPT_SECRET"]);
const PORT = Number(process.env.PORT) || 3000;
const TEST_MODE = process.env.NODE_ENV === "test";   // только для локальных тестов: без проверки Telegram

const FEE_PERCENT = Number(process.env.FEE_PERCENT) || 8;
const COUNTDOWN_MS = Number(process.env.COUNTDOWN_MS) || 8000;  // отсчёт после входа второго игрока
const LOCK_MS = Number(process.env.LOCK_MS) || 800;              // «ставки закрыты»
const LAUNCH_MS = Number(process.env.LAUNCH_MS) || 8500;         // стрелка 1.5 с + полёт 7 с
const RESULT_MS = Number(process.env.RESULT_MS) || 6000;         // показ победителя до нового раунда
const MIN_BET = 0.2, MAX_BET = 200;                            // за раунд на игрока (в Code.gs pvp_bet тоже до $200)
const HISTORY_MAX = 10;
const COLORS = ["#ef4444", "#3b82f6", "#f59e0b", "#22c55e", "#a855f7", "#ec4899", "#14b8a6", "#f97316", "#06b6d4", "#84cc16"];
const EMO_IDS = ["fire", "heart", "like", "dislike", "sad", "laugh", "wow", "money", "luck"];

const money = v => Math.round((Number(v) || 0) * 100) / 100;
const uuid = () => crypto.randomUUID();
const BOT_ID = "bot_tucha", BOT_NAME = "Туча бот";
// «Туча бот» ставит САМ и ПЕРВЫМ, но только в каждой 3-й игре (3-я, 6-я, 9-я…): случайная сумма от $0.10 до $2.00 (шаг $0.05).
// В остальных играх бота нет — раунд стартует, когда ставят двое живых игроков.
// Когда ставят игроки, бот ничего не добавляет и не меняет — его ставка остаётся такой, как была.
// Его деньги — банка (в таблице у него нет баланса).
const BOT_MIN = 0.1, BOT_MAX = 5, BOT_EVERY = 3;
let gamesDone = 0;                                   // сколько раундов уже доиграно до конца
function botDue() { return gamesDone % BOT_EVERY === BOT_EVERY - 1; }
function botAmount() { return money(crypto.randomInt(Math.round(BOT_MIN * 20), Math.round(BOT_MAX * 20) + 1) * 0.05); }
function botSync() {
  if (!round) return;
  const add = (id, name, color) => {
    if (!round.players.some(p => p.userid === id)) round.players.push({ userid: id, name, photo: "", color, amount: botAmount(), bets: [], bot: true });
  };
  add(BOT_ID, BOT_NAME, "#38bdf8");
  if (botDue()) add("bot_tucha_2", "Снежок бот", "#f59e0b");   // каждый 3-й раунд
}
const humans = () => round.players.filter(p => !p.bot).length;
const sleep = ms => new Promise(r => setTimeout(r, ms));
function log() { console.log.apply(console, [new Date().toISOString()].concat([].slice.call(arguments))); }

// ---------- мост к Apps Script ----------
function urlHint() { try { const u = new URL(WEBAPP_URL); return u.host + u.pathname.slice(0, 18) + "…" + u.pathname.slice(-8); } catch (e) { return "(некорректный адрес)"; } }
async function bridge(action, payload) {
  if (!WEBAPP_URL || !PVP_SECRET) throw new Error("Сервер не настроен (WEBAPP_URL / PVP_SECRET).");
  const body = JSON.stringify(Object.assign({ action: action, secret: PVP_SECRET }, payload || {}));
  let res, text;
  try {
    res = await fetch(WEBAPP_URL, {
      method: "POST", redirect: "follow", headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: body, signal: AbortSignal.timeout(30000)
    });
    text = await res.text();
  } catch (e) { log("BRIDGE сеть:", action, e && e.message); throw new Error("Нет связи с банком. Попробуй ещё раз."); }
  let d;
  try { d = JSON.parse(text); }
  catch (e) {
    const snip = String(text).replace(/\s+/g, " ").slice(0, 220);
    log("BRIDGE не JSON | action=" + action + " | HTTP " + res.status + " | url=" + urlHint() + " | ответ: " + snip);
    if (/accounts\.google|Sign in|ServiceLogin|Войти/i.test(text)) throw new Error("Банк требует вход в Google: в Apps Script доступ должен быть «Все».");
    if (/<html|<!doctype/i.test(text)) throw new Error("Банк вернул страницу вместо данных. Проверь адрес WEBAPP_URL и доступ «Все».");
    throw new Error("Банк ответил некорректно.");
  }
  if (!d || d.status !== "success") throw new Error((d && d.message) || "Ошибка банка.");
  return d;
}
// Проверка при старте: открывает WEBAPP_URL как браузер и пишет в лог, что ответила таблица.
async function selfCheck() {
  if (!WEBAPP_URL) return;
  try {
    const r = await fetch(WEBAPP_URL, { redirect: "follow", signal: AbortSignal.timeout(20000) });
    const t = await r.text();
    let ok = false; try { ok = JSON.parse(t).status === "ok"; } catch (e) {}
    log("Проверка банка: HTTP " + r.status + ", " + (ok ? "OK, это Code.gs (" + t.slice(0, 60) + ")" : "НЕ Code.gs! Ответ: " + t.replace(/\s+/g, " ").slice(0, 200)) + " | url=" + urlHint());
  } catch (e) { log("Проверка банка: нет связи —", e && e.message); }
}

// ---------- проверка Telegram initData ----------
function verifyInitData(initData) {
  if (TEST_MODE) {
    try { const u = JSON.parse(String(initData)); if (u && u.id) return { userid: String(u.id), name: String(u.name || "Игрок"), photo: String(u.photo || "") }; } catch (e) {}
    throw new Error("Неверные данные.");
  }
  if (!BOT_TOKEN) throw new Error("Не задан TELEGRAM_BOT_TOKEN.");
  const params = new URLSearchParams(String(initData || ""));
  const hash = params.get("hash");
  if (!hash) throw new Error("Нет подписи Telegram.");
  params.delete("hash");
  const check = Array.from(params.entries()).map(([k, v]) => k + "=" + v).sort().join("\n");
  const secret = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
  const calc = crypto.createHmac("sha256", secret).update(check).digest("hex");
  const a = Buffer.from(calc), b = Buffer.from(hash);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new Error("Не удалось подтвердить Telegram.");
  const authDate = Number(params.get("auth_date") || 0);
  if (!authDate || Date.now() / 1000 - authDate > 86400) throw new Error("Данные Telegram устарели. Перезапусти игру.");
  let u; try { u = JSON.parse(params.get("user") || "{}"); } catch (e) { throw new Error("Не удалось прочитать игрока."); }
  if (!u.id) throw new Error("Нет ID игрока.");
  return { userid: String(u.id), name: String(u.username || u.first_name || "Игрок").slice(0, 24), photo: String(u.photo_url || "") };
}

// ---------- мьютекс: все изменения раунда идут строго по очереди ----------
let chain = Promise.resolve();
function locked(fn) {
  const run = chain.then(fn, fn);
  chain = run.then(() => {}, () => {});
  return run;
}

// ---------- состояние ----------
let round = null;           // текущий раунд
let history = [];           // последние победители
let timer = null;           // таймер перехода фазы
const clients = new Set();

function newRound() {
  clearTimeout(timer);
  round = {
    id: crypto.randomBytes(4).toString("hex"),
    phase: "waiting",                 // waiting → countdown → locking → launch → result
    players: [],                      // {userid,name,photo,color,amount,bets:[{id,amount}]}
    endsAt: 0, launchEndsAt: 0, launchMs: LAUNCH_MS,
    rot: crypto.randomInt(0, 1000000) / 1000000,   // случайный поворот поля: зоны каждый раунд в новых местах
    result: null, settled: false
  };
  botSync();                          // бот делает свою ставку сразу, до игроков
  broadcast();
}
const total = () => money(round.players.reduce((s, p) => s + p.amount, 0));
function publicRound() {
  return {
    id: round.id, phase: round.phase, total: total(), fee: FEE_PERCENT, now: Date.now(), rot: round.rot,
    endsAt: round.endsAt, launchEndsAt: round.launchEndsAt, launchMs: round.launchMs,
    players: round.players.map(p => ({ userid: p.userid, name: p.name, photo: p.photo, color: p.color, amount: money(p.amount) })),
    result: round.result
  };
}
function send(ws, obj) { if (ws.readyState === 1) { try { ws.send(JSON.stringify(obj)); } catch (e) {} } }
function broadcast() {
  const msg = JSON.stringify({ type: "state", round: publicRound(), history: history });
  clients.forEach(ws => { if (ws.authed && ws.readyState === 1) { try { ws.send(msg); } catch (e) {} } });
}
function sendBalance(userid, balance) {
  clients.forEach(ws => { if (ws.authed && ws.userid === userid) send(ws, { type: "balance", balance: money(balance) }); });
}
function pickColor() {
  const used = {}; round.players.forEach(p => { used[p.color] = 1; });
  return COLORS.find(c => !used[c]) || COLORS[round.players.length % COLORS.length];
}

// ---------- ставки ----------
function inBetting() { return round && (round.phase === "waiting" || round.phase === "countdown"); }

function onBet(ws, amount) {
  return locked(async () => {
    if (!inBetting()) throw new Error("Ставки сейчас закрыты.");
    amount = money(amount);
    if (!(amount >= MIN_BET)) throw new Error("Минимальная ставка — $" + MIN_BET.toFixed(2) + ".");
    let p = round.players.find(x => x.userid === ws.userid);
    if (money((p ? p.amount : 0) + amount) > MAX_BET) throw new Error("Максимум $" + MAX_BET + " за раунд.");
    const betId = round.id + ":" + uuid();
    let r;
    try { r = await bridge("pvp_bet", { userid: ws.userid, round_id: round.id, bet_id: betId, amount: amount }); }
    catch (e) {
      // ответ мог потеряться уже после списания: пробуем вернуть именно эту ставку
      await bridge("pvp_cancel", { userid: ws.userid, round_id: round.id, bet_ids: [betId] }).catch(() => {});
      throw e;
    }
    // за время запроса раунд мог закрыться — тогда возвращаем ставку
    if (!inBetting()) {
      try { await bridge("pvp_cancel", { userid: ws.userid, round_id: round.id, bet_ids: [betId] }); } catch (e) { log("cancel-after-close failed", e.message); }
      throw new Error("Ставки закрылись. Деньги вернулись.");
    }
    if (!p) { p = { userid: ws.userid, name: ws.name, photo: ws.photo, color: pickColor(), amount: 0, bets: [] }; round.players.push(p); }
    p.amount = money(p.amount + amount); p.bets.push({ id: betId, amount: amount });
    botSync();
    sendBalance(ws.userid, r.balance);
    send(ws, { type: "bet_ok" });
    if (round.phase === "waiting" && humans() > 0 && round.players.length >= 2) startCountdown();
    broadcast();
  });
}

function onCancel(ws) {
  return locked(async () => {
    if (!inBetting()) throw new Error("Ставки уже закрыты, отменить нельзя.");
    const p = round.players.find(x => x.userid === ws.userid);
    if (!p) throw new Error("У тебя нет ставки в этом раунде.");
    const r = await bridge("pvp_cancel", { userid: ws.userid, round_id: round.id, bet_ids: p.bets.map(b => b.id) });
    if (!inBetting()) return;       // раунд успел закрыться — расчёт сам разберётся
    round.players = round.players.filter(x => x.userid !== ws.userid);
    botSync();
    if (round.phase === "countdown" && humans() === 0) { clearTimeout(timer); round.phase = "waiting"; round.endsAt = 0; }
    sendBalance(ws.userid, r.balance);
    send(ws, { type: "cancel_ok", amount: money(r.cancelled_amount) });
    broadcast();
  });
}

// ---------- фазы ----------
function startCountdown() {
  round.phase = "countdown"; round.endsAt = Date.now() + COUNTDOWN_MS;
  clearTimeout(timer);
  const id = round.id;
  timer = setTimeout(() => locked(() => { if (round.id === id && round.phase === "countdown") return lockRound(); }), COUNTDOWN_MS);
}

function pickWinner() {
  const sum = total();
  // криптостойкий случайный выбор: шанс = доля ставки
  let r = (crypto.randomInt(0, 1000000000) / 1000000000) * sum;
  for (const p of round.players) { r -= p.amount; if (r < 0) return p; }
  return round.players[round.players.length - 1];
}

async function lockRound() {
  if (humans() === 0 || round.players.length < 2) { round.phase = "waiting"; round.endsAt = 0; broadcast(); return; }
  round.phase = "locking"; broadcast();
  await sleep(LOCK_MS);
  const winner = pickWinner();
  const pool = total(), payout = money(pool * (100 - FEE_PERCENT) / 100);
  round.result = { winner: { userid: winner.userid, name: winner.name }, payout: payout };
  round.phase = "launch"; round.launchMs = LAUNCH_MS; round.launchEndsAt = Date.now() + LAUNCH_MS;
  log("round", round.id, "pool", pool, "winner", winner.name, "payout", payout);
  broadcast();
  // Считаемся с таблицей СРАЗУ, пока шарик летит: к остановке шарика результат уже готов, ждать банк не придётся.
  round.settleP = settleWithRetry();
  round.settleP.catch(() => {});
  const id = round.id;
  timer = setTimeout(() => locked(() => { if (round.id === id && round.phase === "launch") return finishRound(); }), LAUNCH_MS);
}

async function settleWithRetry() {
  const allBets = [];
  round.players.forEach(p => p.bets.forEach(b => allBets.push(b.id)));
  const botWon = !!(round.players.find(p => p.userid === round.result.winner.userid) || {}).bot;
  const botSum = money(round.players.filter(p => p.bot).reduce((s, p) => s + p.amount, 0));
  const payload = { round_id: round.id, winner: botWon ? (round.players.find(p => !p.bot) || {}).userid : round.result.winner.userid, payout: botWon ? 0 : round.result.payout, bet_ids: allBets, bonus: botWon ? 0 : botSum };
  for (let i = 0; i < 6; i++) {
    try { return await bridge("pvp_settle", payload); }
    catch (e) { log("settle attempt", i + 1, "failed:", e.message); await sleep(2000); }
  }
  // не вышло — возвращаем ставки всем (без победителя)
  try { return await bridge("pvp_settle", { round_id: round.id, winner: "", payout: 0, bet_ids: [], bonus: 0 }); }
  catch (e) { log("REFUND FAILED, нужен pvp_recover:", e.message); return null; }
}

async function finishRound() {
  const res = await (round.settleP || settleWithRetry());
  round.phase = "result"; round.settled = true; gamesDone++;
  if (res && res.balances) Object.keys(res.balances).forEach(uid => sendBalance(uid, res.balances[uid]));
  history.unshift({ name: round.result.winner.name, payout: round.result.payout, total: total() });
  history = history.slice(0, HISTORY_MAX);
  broadcast();
  timer = setTimeout(() => locked(() => newRound()), RESULT_MS);
}

// ---------- WebSocket ----------
// Реле Telegram → Apps Script: GAS отвечает на POST редиректом 302, а Telegram его не принимает.
const HOOK_SECRET = String(process.env.TG_WEBHOOK_SECRET || "").trim();
const PUBLIC_URL = String(process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || "").replace(/\/+$/, "");
const server = http.createServer((req, res) => {
  if (!(HOOK_SECRET && req.method === "POST" && req.url === "/tg/" + HOOK_SECRET)) { res.writeHead(200, { "Content-Type": "text/plain" }); return res.end("ice-arena ok"); }
  const chunks = [];
  req.on("data", c => chunks.push(c));
  req.on("end", async () => {
    try {
      const r = await fetch(WEBAPP_URL + "?tg=" + encodeURIComponent(HOOK_SECRET), { method: "POST", headers: { "Content-Type": "application/json" }, body: Buffer.concat(chunks) });
      const d = await r.json();
      if (!d.ok) throw new Error("GAS: " + JSON.stringify(d));
      res.writeHead(200); res.end("ok");
    } catch (e) { log("tg relay error", e.message); res.writeHead(500); res.end("retry"); }
  });
});
if (HOOK_SECRET && PUBLIC_URL && BOT_TOKEN) {
  fetch("https://api.telegram.org/bot" + BOT_TOKEN + "/setWebhook", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: PUBLIC_URL + "/tg/" + HOOK_SECRET, allowed_updates: ["pre_checkout_query", "message"] }) })
    .then(r => r.json()).then(d => log("setWebhook", JSON.stringify(d))).catch(e => log("setWebhook error", e.message));
}
const wss = new WebSocketServer({ server: server, maxPayload: 4096 });

wss.on("connection", ws => {
  ws.authed = false; ws.alive = true; ws.msgs = []; ws.lastEmo = 0;
  clients.add(ws);
  const kill = setTimeout(() => { if (!ws.authed) ws.close(); }, 10000);   // без авторизации за 10 с — отключаем
  ws.on("pong", () => { ws.alive = true; });
  ws.on("close", () => { clearTimeout(kill); clients.delete(ws); });
  ws.on("error", () => {});
  ws.on("message", async raw => {
    const now = Date.now();
    ws.msgs = ws.msgs.filter(t => now - t < 5000); ws.msgs.push(now);
    if (ws.msgs.length > 25) return send(ws, { type: "error", message: "Слишком часто. Подожди секунду." });
    let m; try { m = JSON.parse(String(raw)); } catch (e) { return; }
    try {
      if (m.type === "auth") {
        if (!round) { send(ws, { type: "error", message: "Арена запускается, подожди несколько секунд." }); return ws.close(); }
        const u = verifyInitData(m.initData);
        ws.userid = u.userid; ws.name = u.name; ws.photo = u.photo; ws.authed = true;
        let bal; try { bal = (await bridge("pvp_balance", { userid: u.userid })).balance; } catch (e) { send(ws, { type: "error", message: e.message }); return ws.close(); }
        sendBalance(u.userid, bal);
        send(ws, { type: "ready" });
        send(ws, { type: "state", round: publicRound(), history: history });
        return;
      }
      if (!ws.authed) return;
      if (m.type === "bet") { await onBet(ws, Number(m.amount)); return; }
      if (m.type === "cancel_bet") { await onCancel(ws); return; }
      if (m.type === "emote") {
        if (EMO_IDS.indexOf(m.id) < 0 || now - ws.lastEmo < 300) return;
        ws.lastEmo = now;
        clients.forEach(o => { if (o !== ws && o.authed) send(o, { type: "emote", userid: ws.userid, id: m.id }); });
      }
    } catch (e) { send(ws, { type: "error", message: e.message || "Ошибка." }); }
  });
});

// пинг: убираем «мёртвые» соединения (и не даём Render усыпить сокет)
setInterval(() => { wss.clients.forEach(ws => { if (!ws.alive) return ws.terminate(); ws.alive = false; try { ws.ping(); } catch (e) {} }); }, 25000);

// ---------- старт ----------
(async function start() {
  // порт открываем сразу, иначе хостинг может решить, что сервер завис, и перезапускать его
  server.listen(PORT, () => log("Ice Arena server on :" + PORT, "fee", FEE_PERCENT + "%", "maxBet", MAX_BET, "launch", LAUNCH_MS + "ms"));
  log("Настройки: TELEGRAM_BOT_TOKEN " + (BOT_TOKEN ? "найден" : "НЕ НАЙДЕН") + ", WEBAPP_URL " + (WEBAPP_URL ? "найден" : "НЕ НАЙДЕН") + ", PVP_SECRET " + (PVP_SECRET ? "найден" : "НЕ НАЙДЕН"));
  if (!TEST_MODE) await selfCheck();
  if (!TEST_MODE) {
    // после перезапуска возвращаем все открытые ставки прошлых раундов
    for (let i = 0; i < 5; i++) {
      try { const r = await bridge("pvp_recover"); log("recover: возвращено ставок", r.refunded); break; }
      catch (e) { log("recover failed:", e.message); await sleep(3000); }
    }
  }
  newRound();
})();

process.on("unhandledRejection", e => log("unhandledRejection", e && e.message));
process.on("uncaughtException", e => log("uncaughtException", e && e.message));
