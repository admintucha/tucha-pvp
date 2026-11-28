"use strict";
// =====================================================
// TUCHA GAMES — «ЛЕДЯНАЯ АРЕНА» (PvP-сервер, Render)
// Раунд: ставки → отсчёт → запуск шарика → результат → новый раунд.
// Победитель выбирается на сервере (HMAC от seed раунда), честность: commit–reveal.
// Баланс остаётся в Google Таблице: мост pvp_* в Code.gs (Code.gs менять не нужно).
//
// Render → Environment: BOT_TOKEN, APPS_SCRIPT_URL, PVP_SECRET (как раньше)
// Необязательные: COUNTDOWN_MS (15000), LAUNCH_MS (7000), RESULT_MS (6000), FEE_PCT (8)
// =====================================================
const http = require("http");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");

const PORT = Number(process.env.PORT) || 3000;
const BOT_TOKEN = process.env.BOT_TOKEN || "";
const SCRIPT_URL = process.env.APPS_SCRIPT_URL || "";
const PVP_SECRET = process.env.PVP_SECRET || "";
if (!BOT_TOKEN || !SCRIPT_URL || !PVP_SECRET) {
  console.error("Не заданы переменные окружения: BOT_TOKEN, APPS_SCRIPT_URL, PVP_SECRET");
  process.exit(1);
}

// ---------- НАСТРОЙКИ ----------
const FEE_PCT = Number(process.env.FEE_PCT) || 8;
const MIN_CENTS = 10;                                             // мин. ставка $0.10
const MAX_CENTS = 10000;                                          // макс. на игрока за раунд $100
const COUNTDOWN_MS = Number(process.env.COUNTDOWN_MS) || 15000;   // отсчёт после входа 2-го игрока
const LAUNCH_MS = 7000;   // полёт шарика: 420 шагов физики по 1/60 с (фиксировано, клиент ждёт ровно столько)
const RESULT_MS = Number(process.env.RESULT_MS) || 6000;          // показ победителя
const COLORS = ["#38bdf8", "#a78bfa", "#34d399", "#fbbf24", "#f472b6", "#fb923c", "#2dd4bf", "#60a5fa", "#e879f9", "#facc15"];
const EMOTES = {fire: 1, heart: 1, like: 1, dislike: 1, sad: 1, laugh: 1, wow: 1, money: 1, luck: 1};
const EMOTE_GAP_MS = 100;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const safeName = s => String(s || "Игрок").replace(/[<>&"']/g, "").slice(0, 20) || "Игрок";
const safePhoto = s => { s = String(s || ""); return /^https:\/\/[^\s"'<>]{4,300}$/.test(s) ? s : ""; };
const sha256 = s => crypto.createHash("sha256").update(s).digest("hex");

// ---------- МОСТ К APPS SCRIPT ----------
async function bridge(action, payload, tries, retryAll) {
  tries = tries || 1;
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(SCRIPT_URL, {
        method: "POST",
        headers: {"Content-Type": "text/plain;charset=utf-8"},
        body: JSON.stringify(Object.assign({}, payload, {action: action, secret: PVP_SECRET})),
        redirect: "follow",
        signal: AbortSignal.timeout(25000)
      });
      const d = await res.json();
      if (!d || d.status !== "success") {
        const e = new Error((d && d.message) || "Ошибка сервера баланса");
        e.business = true;
        throw e;
      }
      return d;
    } catch (e) {
      last = e;
      if (e.business && !retryAll) throw e;
      await sleep(800 * (i + 1));
    }
  }
  throw last;
}

// ---------- ПРОВЕРКА TELEGRAM ----------
function verifyInitData(initData) {
  const params = new URLSearchParams(String(initData || ""));
  const hash = params.get("hash");
  if (!hash) throw new Error("Открой игру через Telegram.");
  params.delete("hash");
  const check = Array.from(params.entries()).sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(kv => kv[0] + "=" + kv[1]).join("\n");
  const secret = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
  const calc = crypto.createHmac("sha256", secret).update(check).digest("hex");
  const a = Buffer.from(calc), b = Buffer.from(hash);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new Error("Подпись Telegram не прошла.");
  const authDate = Number(params.get("auth_date") || 0);
  if (!authDate || Date.now() / 1000 - authDate > 86400) throw new Error("Данные Telegram устарели. Перезапусти игру.");
  let user = {};
  try { user = JSON.parse(params.get("user") || "{}"); } catch (e) { throw new Error("Не удалось прочитать игрока."); }
  if (!user.id) throw new Error("Нет ID игрока.");
  return {id: String(user.id), name: safeName(user.username || user.first_name), photo: safePhoto(user.photo_url)};
}

// ---------- СОСТОЯНИЕ РАУНДА ----------
// phase: waiting → countdown → locking → launch → result → (новый раунд)
let ready = false;          // true после возврата «зависших» ставок при запуске
let history = [];           // последние победители
const failedSettles = [];   // выплаты, которые не прошли — повторяем

function newRound() {
  const seed = crypto.randomBytes(32).toString("hex");
  return {
    id: crypto.randomUUID(), seed: seed, commit: sha256(seed),
    phase: "waiting", endsAt: 0, launchEndsAt: 0,
    bets: [], pending: 0, pendingBy: new Map(), result: null, timer: null
  };
}
let round = newRound();

function isOpen(r) { return r.phase === "waiting" || r.phase === "countdown"; }

function aggregate(r) {
  const map = new Map();
  r.bets.forEach(b => {
    let p = map.get(b.userid);
    if (!p) {
      p = {userid: b.userid, name: b.name, photo: b.photo || "", cents: 0, color: COLORS[map.size % COLORS.length]};
      map.set(b.userid, p);
    }
    p.cents += b.cents;
  });
  return Array.from(map.values());
}
function userCents(r, uid) {
  return r.bets.reduce((s, b) => (b.userid === uid ? s + b.cents : s), 0) + (r.pendingBy.get(uid) || 0);
}
function publicState() {
  const ps = aggregate(round), total = ps.reduce((s, p) => s + p.cents, 0);
  const res = round.result ? {
    winner: round.result.winner, fraction: round.result.fraction,
    seed: round.seed,                       // seed раскрываем только когда исход уже определён
    payout: round.result.payout, total: round.result.total,
    traj: round.result.traj, rest: round.result.rest, attempt: round.result.attempt
  } : null;
  return {type: "state", history: history, round: {
    id: round.id, phase: round.phase, commit: round.commit,
    endsAt: round.endsAt, launchEndsAt: round.launchEndsAt, launchMs: LAUNCH_MS, now: Date.now(),
    players: ps.map(p => ({userid: p.userid, name: p.name, photo: p.photo, amount: p.cents / 100, color: p.color})),
    total: total / 100, min: MIN_CENTS / 100, max: MAX_CENTS / 100, fee: FEE_PCT, result: res}};
}

// ---------- РАССЫЛКА ----------
const server = http.createServer((req, res) => { res.writeHead(200, {"Content-Type": "text/plain"}); res.end("tucha arena ok"); });
const wss = new WebSocketServer({server: server, maxPayload: 4096});

function send(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }
function broadcast(obj) {
  const data = JSON.stringify(obj);
  wss.clients.forEach(c => { if (c.user && c.readyState === 1) c.send(data); });
}
function broadcastState() { broadcast(publicState()); }
function notifyBalances(map) {
  if (!map) return;
  wss.clients.forEach(c => { if (c.user && map[c.user.id] !== undefined) send(c, {type: "balance", balance: map[c.user.id]}); });
}

// ---------- СТИКЕРЫ ----------
function handleEmote(ws, m) {
  const id = String(m.id || "");
  if (!EMOTES[id]) return;
  const now = Date.now();
  if (ws.lastEmote && now - ws.lastEmote < EMOTE_GAP_MS) return;
  ws.lastEmote = now;
  broadcast({type: "emote", userid: ws.user.id, name: ws.user.name, id: id});
}

// ---------- СТАВКИ ----------
async function handleBet(ws, m) {
  const u = ws.user, r = round;
  if (!ready) return send(ws, {type: "error", message: "Сервер запускается, подожди 10 секунд."});
  if (!isOpen(r)) return send(ws, {type: "error", message: "Ставки закрыты. Дождись следующего раунда."});
  const cents = Math.round(Number(m.amount) * 100);
  if (!Number.isInteger(cents) || cents < MIN_CENTS || cents > MAX_CENTS) return send(ws, {type: "error", message: "Ставка от $0.10 до $100."});
  if (userCents(r, u.id) + cents > MAX_CENTS) return send(ws, {type: "error", message: "Максимум $100 за раунд."});
  if (ws.betting || ws.cancelling) return;

  ws.betting = true;
  r.pending++;
  r.pendingBy.set(u.id, (r.pendingBy.get(u.id) || 0) + cents);
  try {
    const betId = crypto.randomUUID();
    const d = await bridge("pvp_bet", {userid: u.id, round_id: r.id, bet_id: betId, amount: cents / 100});

    // Раунд закрылся, пока шёл запрос: возвращаем деньги, в раунд ставку не добавляем.
    if (!isOpen(r)) {
      const back = await bridge("pvp_cancel", {userid: u.id, round_id: r.id, bet_ids: [betId]}, 3, true);
      send(ws, {type: "balance", balance: back.balance});
      return send(ws, {type: "error", message: "Ставки уже закрыты. Деньги вернулись."});
    }

    r.bets.push({betId: betId, userid: u.id, name: u.name, photo: u.photo, cents: cents});
    send(ws, {type: "balance", balance: d.balance});
    send(ws, {type: "bet_ok"});
    if (r.phase === "waiting" && aggregate(r).length >= 2) startCountdown(r);
    broadcastState();
  } catch (e) {
    send(ws, {type: "error", message: String(e.message || "Не удалось поставить")});
  } finally {
    r.pending--;
    r.pendingBy.set(u.id, (r.pendingBy.get(u.id) || 0) - cents);
    ws.betting = false;
  }
}

// Отмена всех ставок игрока в текущем раунде (пока раунд открыт).
async function handleCancelBet(ws) {
  const u = ws.user, r = round;
  if (!ready) return send(ws, {type: "error", message: "Сервер запускается. Попробуй ещё раз."});
  if (!isOpen(r)) return send(ws, {type: "error", message: "Раунд уже закрывается. Отменить ставку нельзя."});
  if (ws.betting || ws.cancelling || (r.pendingBy.get(u.id) || 0) > 0) {
    return send(ws, {type: "error", message: "Дождись подтверждения текущей операции."});
  }
  const mine = r.bets.filter(b => b.userid === u.id);
  if (!mine.length) return send(ws, {type: "error", message: "У тебя нет ставки для отмены."});

  ws.cancelling = true;
  r.pending++;
  const betIds = mine.map(b => b.betId);
  const localSum = mine.reduce((s, b) => s + b.cents, 0) / 100;
  try {
    const d = await bridge("pvp_cancel", {userid: u.id, round_id: r.id, bet_ids: betIds}, 3, true);
    const ids = new Set(betIds);
    r.bets = r.bets.filter(b => !ids.has(b.betId));
    // Остался один игрок — отсчёт останавливаем.
    if (r.phase === "countdown" && aggregate(r).length < 2) {
      clearTimeout(r.timer); r.timer = null; r.phase = "waiting"; r.endsAt = 0;
    }
    send(ws, {type: "balance", balance: d.balance});
    send(ws, {type: "cancel_ok",
      amount: Number(d.cancelled_amount) > 0 ? Number(d.cancelled_amount) : localSum,
      count: betIds.length, balance: d.balance});
    broadcastState();
  } catch (e) {
    send(ws, {type: "error", message: String(e.message || "Не удалось отменить ставку")});
  } finally {
    r.pending--;
    ws.cancelling = false;
  }
}

function startCountdown(r) {
  r.phase = "countdown";
  r.endsAt = Date.now() + COUNTDOWN_MS;
  r.timer = setTimeout(() => { finishRound(r).catch(e => console.error("finishRound", e)); }, COUNTDOWN_MS);
}

function nextRound() {
  round = newRound();
  broadcastState();
}

async function settle(payload) {
  try {
    const d = await bridge("pvp_settle", payload, 6, true);
    notifyBalances(d.balances);
    return true;
  } catch (e) {
    console.error("settle failed, в очередь повтора:", e.message);
    failedSettles.push(payload);
    return false;
  }
}

// ---------- ФИЗИКА ШАРИКА (сервер считает полёт, клиент его проигрывает) ----------
// Поле 340×260, центр диска (170,130). Шарик вылетает из центра в случайную сторону,
// отскакивает от стен и ледяных тумб, теряет скорость и останавливается.
// Зона, где он остановился (угол от центра), — выигрышная.
const PHYS = {W: 340, H: 260, CX: 170, CY: 130, BR: 7, PEG_R: 7, DT: 1 / 60, STEPS: 420,
              DAMP: 0.985, REST_W: 0.85, REST_P: 0.8, REST_STOP: 8};
const PEGS = [[110, 90], [230, 90], [170, 60], [110, 170], [230, 170], [170, 200]];
const MAX_PHYS_TRIES = 2000;

// Один вариант полёта. Под-seed = HMAC(seed, "phys|i"), поэтому любой может повторить расчёт.
function simBall(seedHex, i) {
  const h = crypto.createHmac("sha256", seedHex).update("phys|" + i).digest();
  const ang = h.readUInt32BE(0) / 4294967296 * Math.PI * 2;
  const sp = 700 + h.readUInt32BE(4) / 4294967296 * 300;     // стартовая скорость 700–1000 px/с
  let x = PHYS.CX, y = PHYS.CY, vx = Math.cos(ang) * sp, vy = Math.sin(ang) * sp;
  const pts = [[x, y]];
  const BR = PHYS.BR;
  for (let s = 0; s < PHYS.STEPS; s++) {
    x += vx * PHYS.DT; y += vy * PHYS.DT;
    if (x < BR) { x = 2 * BR - x; vx = Math.abs(vx) * PHYS.REST_W; }
    else if (x > PHYS.W - BR) { x = 2 * (PHYS.W - BR) - x; vx = -Math.abs(vx) * PHYS.REST_W; }
    if (y < BR) { y = 2 * BR - y; vy = Math.abs(vy) * PHYS.REST_W; }
    else if (y > PHYS.H - BR) { y = 2 * (PHYS.H - BR) - y; vy = -Math.abs(vy) * PHYS.REST_W; }
    for (const [px, py] of PEGS) {
      const dx = x - px, dy = y - py, d = Math.hypot(dx, dy), min = BR + PHYS.PEG_R;
      if (d < min && d > 1e-6) {
        const nx = dx / d, ny = dy / d;
        x = px + nx * min; y = py + ny * min;
        const vn = vx * nx + vy * ny;
        if (vn < 0) { vx -= (1 + PHYS.REST_P) * vn * nx; vy -= (1 + PHYS.REST_P) * vn * ny; }
      }
    }
    vx *= PHYS.DAMP; vy *= PHYS.DAMP;
    pts.push([x, y]);
  }
  const dxr = x - PHYS.CX, dyr = y - PHYS.CY;
  const f = ((Math.atan2(dyr, dxr) + 2 * Math.PI) % (2 * Math.PI)) / (2 * Math.PI);
  const stopped = Math.hypot(vx, vy) < PHYS.REST_STOP;
  const tooClose = Math.hypot(dxr, dyr) < 12;                // шарик встал прямо в центре — неоднозначно
  return {pts: pts, rest: [x, y], f: f, ok: stopped && !tooClose};
}
// Зона по доле круга f (0..1): зоны идут по часовой от верха, в порядке игроков
function zoneOwner(ps, total, f) {
  let cum = 0;
  for (const p of ps) { cum += p.cents; if (f < cum / total) return p; }
  return ps[ps.length - 1];
}
// Победитель: сначала взвешенно по ставкам (честно через HMAC), затем подбираем полёт,
// который реально останавливается в зоне этого игрока. Так вероятность совпадает со ставками.
function pickOutcome(r, ps, totalCents) {
  const digest = crypto.createHmac("sha256", r.seed)
    .update("ticket|" + r.id + "|" + totalCents + "|" + ps.map(p => p.userid + ":" + p.cents).join(","))
    .digest();
  const ticket = Number(digest.readBigUInt64BE(0) % BigInt(totalCents));
  let target = ps[ps.length - 1], g0 = 0, g1 = 1, cum = 0;
  for (const p of ps) {
    const start = cum / totalCents; cum += p.cents;
    if (ticket < cum) { target = p; g0 = start; g1 = cum / totalCents; break; }
  }
  let chosen = null, first = null;
  for (let i = 0; i < MAX_PHYS_TRIES; i++) {
    const sim = simBall(r.seed, i);
    if (!first && sim.ok) first = {sim: sim, i: i};
    if (sim.ok && sim.f >= g0 && sim.f < g1) { chosen = {sim: sim, i: i, winner: target}; break; }
  }
  if (!chosen) {                                              // редкий случай: берём первый честный полёт
    const pick = first || {sim: simBall(r.seed, 0), i: 0};
    chosen = {sim: pick.sim, i: pick.i, winner: zoneOwner(ps, totalCents, pick.sim.f)};
  }
  return {
    winner: chosen.winner,
    fraction: chosen.sim.f,
    rest: chosen.sim.rest.map(v => Math.round(v * 10) / 10),
    traj: chosen.sim.pts.flatMap(p => [Math.round(p[0] * 10) / 10, Math.round(p[1] * 10) / 10]),
    attempt: chosen.i,
    payoutCents: Math.floor(totalCents * (100 - FEE_PCT) / 100)
  };
}

async function finishRound(r) {
  if (r !== round) return;
  r.timer = null;
  r.phase = "locking";
  broadcastState();
  while (r.pending > 0) await sleep(100);       // ждём завершения ставок в обработке

  const ps = aggregate(r);
  const totalCents = ps.reduce((s, p) => s + p.cents, 0);
  if (ps.length < 2) {                          // некому играть — возвращаем ставки
    await settle({round_id: r.id, winner: "", payout: 0, bet_ids: []});
    broadcast({type: "info", message: "Недостаточно игроков — ставки возвращены."});
    return nextRound();
  }

  const out = pickOutcome(r, ps, totalCents);
  r.result = {
    winner: {userid: out.winner.userid, name: out.winner.name},
    fraction: out.fraction, payout: out.payoutCents / 100, total: totalCents / 100,
    traj: out.traj, rest: out.rest, attempt: out.attempt
  };
  r.phase = "launch";
  r.launchEndsAt = Date.now() + LAUNCH_MS;
  broadcastState();

  const settleP = settle({
    round_id: r.id, winner: out.winner.userid, payout: out.payoutCents / 100,
    bet_ids: r.bets.map(b => b.betId)
  });
  await Promise.all([sleep(LAUNCH_MS), settleP]);

  history.unshift({name: out.winner.name, payout: out.payoutCents / 100, total: totalCents / 100});
  history = history.slice(0, 10);
  r.phase = "result";
  broadcastState();
  await sleep(RESULT_MS);
  nextRound();
}

// Повтор невыплаченных расчётов
setInterval(async () => {
  const list = failedSettles.splice(0, failedSettles.length);
  for (const p of list) await settle(p);
}, 30000);

// ---------- ПОДКЛЮЧЕНИЯ ----------
wss.on("connection", ws => {
  if (wss.clients.size > 1500) return ws.close();
  ws.isAlive = true; ws.user = null; ws.msgCount = 0;
  ws.betting = false; ws.cancelling = false; ws.authing = false; ws.lastEmote = 0;
  const authTimer = setTimeout(() => { if (!ws.user) ws.close(); }, 10000);
  ws.on("pong", () => { ws.isAlive = true; });
  ws.on("close", () => clearTimeout(authTimer));
  ws.on("error", () => {});

  ws.on("message", async raw => {
    if (++ws.msgCount > 20) return ws.close();  // защита от спама
    let m;
    try { m = JSON.parse(String(raw)); } catch (e) { return; }
    try {
      if (m.type === "auth") {
        if (ws.user || ws.authing) return;
        ws.authing = true;
        try {
          const u = verifyInitData(m.initData);
          const d = await bridge("pvp_balance", {userid: u.id});
          ws.user = u;
          send(ws, {type: "balance", balance: d.balance});
          send(ws, {type: "ready"});
          send(ws, publicState());
        } catch (e) {
          send(ws, {type: "error", message: String(e.message || "Ошибка входа")});
          ws.close();
        }
        return;
      }
      if (!ws.user) return;
      if (m.type === "bet") await handleBet(ws, m);
      else if (m.type === "cancel_bet") await handleCancelBet(ws);
      else if (m.type === "emote") handleEmote(ws, m);
    } catch (e) { console.error("message error", e); }
  });
});

setInterval(() => { wss.clients.forEach(c => { c.msgCount = 0; }); }, 1000);
setInterval(() => {                             // убираем «мёртвые» соединения
  wss.clients.forEach(c => {
    if (!c.isAlive) return c.terminate();
    c.isAlive = false; c.ping();
  });
}, 25000);

// ---------- ЗАПУСК ----------
// При старте возвращаем ставки раундов, оборвавшихся из-за перезапуска.
async function recoverLoop() {
  for (;;) {
    try {
      const d = await bridge("pvp_recover", {}, 3, true);
      console.log("pvp_recover: возвращено ставок:", d.refunded || 0);
      ready = true;
      broadcastState();
      return;
    } catch (e) {
      console.error("pvp_recover не удался, повтор через 10 с:", e.message);
      await sleep(10000);
    }
  }
}
process.on("unhandledRejection", e => console.error("unhandledRejection", e));
server.listen(PORT, () => { console.log("Ледяная арена: сервер слушает порт", PORT); recoverLoop(); });
