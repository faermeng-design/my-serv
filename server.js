// Сервер Telegyou пиксель-баттл. Без внешних зависимостей, нужен Node.js 18+.
// Переменные окружения: BOT_TOKEN (обязательно), UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN,
// а также необязательные OWNER_ID, ALLOWED_ORIGIN, DATA_DIR.
const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const PORT = process.env.PORT || 3000;
const BOT_TOKEN = process.env.BOT_TOKEN || "";
const OWNER_ID = String(process.env.OWNER_ID || "8512557198");
const ORIGIN = process.env.ALLOWED_ORIGIN || "*";
const DATA_FILE = path.join(process.env.DATA_DIR || ".", "board.bin");

const SIZE = 500, COLORS = 16;
const MAX_CHARGES = 5;
const WINDOW_MS = 58000;            // чуть меньше минуты, чтобы не спорить с часами клиента
const MAX_AGE_SEC = 72 * 3600;      // как долго initData считается свежим

if (!BOT_TOKEN) console.warn("BOT_TOKEN не задан: игроки не смогут ставить пиксели");

// ---------- Поле и хранение ----------
// Если заданы UPSTASH_REDIS_REST_URL и UPSTASH_REDIS_REST_TOKEN, поле хранится в Upstash Redis
// (бесплатно, переживает перезапуски). Иначе используется файл на диске.
const UP_URL = process.env.UPSTASH_REDIS_REST_URL || "";
const UP_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || "";
const UP_KEY = "telegyou:board";
const USE_UP = !!(UP_URL && UP_TOKEN);
const SAVE_EVERY_MS = 30000;

const board = new Uint8Array(SIZE * SIZE);
const START = Date.now();
let version = 1, dirty = false, cache = null;
function touch() { version++; dirty = true; cache = null; }

async function upstash(cmd) {
  const r = await fetch(UP_URL, {
    method: "POST",
    headers: { Authorization: "Bearer " + UP_TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify(cmd)
  });
  if (!r.ok) throw new Error("Upstash вернул " + r.status);
  return (await r.json()).result;
}
async function load() {
  if (USE_UP) {
    const v = await upstash(["GET", UP_KEY]);
    if (v) {
      const b = zlib.gunzipSync(Buffer.from(v, "base64"));
      if (b.length === board.length) board.set(b);
    }
    return;
  }
  try {
    const saved = fs.readFileSync(DATA_FILE);
    if (saved.length === board.length) board.set(saved);
  } catch (e) {}
}
async function save() {
  if (USE_UP) await upstash(["SET", UP_KEY, zlib.gzipSync(Buffer.from(board)).toString("base64")]);
  else await fs.promises.writeFile(DATA_FILE, board);
}
setInterval(function () {
  if (!dirty) return;
  dirty = false;
  save().catch(function (err) { dirty = true; console.error("Сохранение не удалось:", err.message); });
}, SAVE_EVERY_MS);
// Render перед остановкой шлёт SIGTERM: успеваем сохранить поле
process.on("SIGTERM", async function () {
  try { if (dirty) await save(); } catch (e) {}
  process.exit(0);
});

const DIGITS = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz", "latin1");
function boardCache() {
  if (!cache) {
    const buf = Buffer.allocUnsafe(board.length);
    for (let i = 0; i < board.length; i++) buf[i] = DIGITS[board[i]];
    cache = { etag: '"' + START + "-" + version + '"', raw: buf, gz: zlib.gzipSync(buf) };
  }
  return cache;
}

// ---------- Проверка игрока по initData ----------
function verify(initData) {
  if (!BOT_TOKEN || typeof initData !== "string" || initData.length > 4096) return null;
  const p = new URLSearchParams(initData);
  const hash = p.get("hash");
  if (!hash) return null;
  p.delete("hash");
  const dcs = Array.from(p.entries())
    .sort(function (a, b) { return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0; })
    .map(function (kv) { return kv[0] + "=" + kv[1]; })
    .join("\n");
  const secret = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
  const calc = Buffer.from(crypto.createHmac("sha256", secret).update(dcs).digest("hex"));
  const given = Buffer.from(hash);
  if (calc.length !== given.length || !crypto.timingSafeEqual(calc, given)) return null;
  if (Date.now() / 1000 - Number(p.get("auth_date")) > MAX_AGE_SEC) return null;
  try {
    const u = JSON.parse(p.get("user"));
    return u && u.id ? String(u.id) : null;
  } catch (e) { return null; }
}

// ---------- Лимит: 5 пикселей за окно в минуту от первого потраченного ----------
const users = new Map();
function spend(id) {
  const now = Date.now();
  let u = users.get(id);
  if (!u || now - u.t >= WINDOW_MS) u = { n: 0, t: now };
  if (u.n >= MAX_CHARGES) { users.set(id, u); return false; }
  u.n++; users.set(id, u);
  return true;
}
setInterval(function () {
  const now = Date.now();
  users.forEach(function (u, id) { if (now - u.t > 5 * 60000) users.delete(id); });
}, 60000);

// ---------- Онлайн: уникальные игроки, пингавшие сервер за последние 25 секунд ----------
const ONLINE_MS = 25000;
const presence = new Map();
function seen(id) { presence.set(id, Date.now()); }
function onlineCount() {
  const now = Date.now(); let n = 0;
  presence.forEach(function (t) { if (now - t < ONLINE_MS) n++; });
  return n;
}
setInterval(function () {
  const now = Date.now();
  presence.forEach(function (t, id) { if (now - t > 5 * 60000) presence.delete(id); });
}, 60000);

// ---------- HTTP ----------
function send(res, code, body, headers) {
  res.writeHead(code, Object.assign({
    "Access-Control-Allow-Origin": ORIGIN,
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS"
  }, headers || {}));
  res.end(body);
}
function readJson(req) {
  return new Promise(function (resolve, reject) {
    let s = "";
    req.on("data", function (c) { s += c; if (s.length > 4096) { reject(new Error("big")); req.destroy(); } });
    req.on("end", function () { try { resolve(JSON.parse(s || "{}")); } catch (e) { reject(e); } });
    req.on("error", reject);
  });
}

const server = http.createServer(async function (req, res) {
  const url = req.url.split("?")[0];
  if (req.method === "OPTIONS") return send(res, 204, "");
  try {
    if (req.method === "GET" && url === "/board") {
      const c = boardCache();
      if (req.headers["if-none-match"] === c.etag) return send(res, 304, "", { ETag: c.etag });
      const gz = /\bgzip\b/.test(req.headers["accept-encoding"] || "");
      const h = { "Content-Type": "text/plain", "Cache-Control": "no-cache", "Vary": "Accept-Encoding", ETag: c.etag };
      if (gz) h["Content-Encoding"] = "gzip";
      return send(res, 200, gz ? c.gz : c.raw, h);
    }
    if (req.method === "GET" && (url === "/" || url === "/health")) {
      return send(res, 200, "ok", { "Content-Type": "text/plain" });
    }
    if (req.method === "POST" && url === "/pixel") {
      const b = await readJson(req);
      const id = verify(b.initData);
      if (!id) return send(res, 401, "unauthorized");
      const x = b.x, y = b.y, c = b.c;
      if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(c) ||
          x < 0 || y < 0 || x >= SIZE || y >= SIZE || c < 0 || c > COLORS) return send(res, 400, "bad pixel");
      seen(id);
      if (c === 0) {
        if (id !== OWNER_ID) return send(res, 403, "forbidden");   // стирать может только владелец, без траты зарядов
      } else if (!spend(id)) return send(res, 429, "too fast");
      board[y * SIZE + x] = c; touch();
      return send(res, 200, "ok");
    }
    if (req.method === "POST" && url === "/online") {
      const b = await readJson(req);
      const id = verify(b.initData);
      if (id) seen(id);
      return send(res, 200, JSON.stringify({ online: onlineCount() }), { "Content-Type": "application/json" });
    }
    if (req.method === "POST" && url === "/clear") {
      const b = await readJson(req);
      const id = verify(b.initData);
      if (!id) return send(res, 401, "unauthorized");
      if (id !== OWNER_ID) return send(res, 403, "forbidden");
      board.fill(0); touch();
      return send(res, 200, "ok");
    }
    send(res, 404, "not found");
  } catch (e) {
    send(res, 400, "bad request");
  }
});

async function start() {
  for (let i = 1; ; i++) {
    try { await load(); break; }
    catch (e) {
      console.error("Загрузка поля не удалась (" + i + "):", e.message);
      if (i >= 5) process.exit(1);   // не стартуем с пустым полем, чтобы не затереть сохранённое
      await new Promise(function (r) { setTimeout(r, 2000); });
    }
  }
  server.listen(PORT, function () { console.log("Сервер запущен на порту " + PORT + (USE_UP ? " (Upstash)" : " (файл)")); });
}
start();
