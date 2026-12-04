// Сервер Telegyou: поле, пиксели, онлайн и рейтинг топ-20. Нужен только Node 18+.
// Переменные окружения: BOT_TOKEN (обязательно), DATABASE_URL (или SUPABASE_URL и SUPABASE_KEY), SUPPORT_BOT, PORT, OWNER_ID, DATA_FILE.
const http = require('http'), crypto = require('crypto'), fs = require('fs');

const SIZE = 500, MAX_CHARGES = 5, REGEN_MS = 60000, COLORS = 17, TOP = 20;
const TOKEN = process.env.BOT_TOKEN;
const OWNER_ID = process.env.OWNER_ID || '8512557198';
const DATA_FILE = process.env.DATA_FILE || 'data.json';
if (!TOKEN) { console.error('Задай переменную окружения BOT_TOKEN'); process.exit(1); }

let board = Array(SIZE * SIZE).fill('0'), users = {}, contest = null, closedAt = 0, support = { waiting: {}, replies: {} };
// первый запуск: переносим рисунок со старого сервера
if (!fs.existsSync(DATA_FILE) && fs.existsSync(__dirname + '/board.txt')) {
  const seed = fs.readFileSync(__dirname + '/board.txt', 'utf8').trim();
  if (seed.length === SIZE * SIZE) board = seed.split('');
}
if (fs.existsSync(DATA_FILE)) {
  const d = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  board = d.board.split(''); users = d.users; contest = d.contest || null; closedAt = d.closedAt || 0; support = d.support || support;
}
// База: Render Postgres (DATABASE_URL), или Supabase (SUPABASE_URL и SUPABASE_KEY), иначе файл
const PG_URL = process.env.DATABASE_URL || '';
let pool = null;
if (PG_URL) {
  const { Pool } = require('pg');
  // внешний адрес Render требует шифрование, внутренний (без точек в имени) нет
  const outside = /@[^/]*\.render\.com/.test(PG_URL);
  pool = new Pool({ connectionString: PG_URL, max: 2, connectionTimeoutMillis: 15000, query_timeout: 15000, ...(outside ? { ssl: true } : {}) });
  pool.on('error', e => console.error('База:', e.message));
}
const DB_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, ''), DB_KEY = process.env.SUPABASE_KEY || '';
async function db(query, options = {}) {
  const headers = { apikey: DB_KEY, 'Content-Type': 'application/json', ...options.headers };
  if (DB_KEY.startsWith('eyJ')) headers.Authorization = 'Bearer ' + DB_KEY; // старый формат ключа
  const r = await fetch(DB_URL + '/rest/v1/telegyou_state' + query, { ...options, headers, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error('Supabase ' + r.status + ': ' + (await r.text()).slice(0, 200));
  return r;
}
async function readRows() {
  if (!pool) return (await db('?id=eq.1&select=data')).json();
  // таблица создаётся сама, другие таблицы в базе сервер не трогает
  await pool.query('create table if not exists telegyou_state (id int primary key, data jsonb not null, updated_at timestamptz not null default now())');
  return (await pool.query('select data from telegyou_state where id = 1')).rows;
}
async function load() {
  if (!pool && !DB_URL) return;
  const rows = await readRows();
  if (!rows.length) { dirty = true; return; } // пустая база: запишем то, что есть
  const d = rows[0].data;
  if (typeof d.board !== 'string' || d.board.length !== SIZE * SIZE) throw new Error('в базе повреждённое поле');
  board = d.board.split(''); users = d.users; contest = d.contest || null;
  closedAt = d.closedAt || 0; support = d.support || support;
}
// если базу прочитать не удалось, сервер не запускается, чтобы не затереть данные
const ready = load().catch(e => { console.error('Не удалось загрузить данные:', e.message); process.exit(1); });

let dirty = false, saving = null;
function save() {
  if (saving) return saving;
  if (!dirty) return Promise.resolve();
  dirty = false;
  const data = { board: board.join(''), users, contest, closedAt, support };
  saving = (async () => {
    try {
      if (pool) await pool.query('insert into telegyou_state (id, data) values (1, $1) on conflict (id) do update set data = excluded.data, updated_at = now()', [JSON.stringify(data)]);
      else if (DB_URL) await db('?on_conflict=id', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify({ id: 1, data, updated_at: new Date().toISOString() }) });
      else { fs.writeFileSync(DATA_FILE + '.tmp', JSON.stringify(data)); fs.renameSync(DATA_FILE + '.tmp', DATA_FILE); }
    } catch (e) { dirty = true; console.error('Не удалось сохранить:', e.message); }
  })().finally(() => { saving = null; });
  return saving;
}
ready.then(() => {
  setInterval(save, pool || DB_URL ? Number(process.env.SAVE_MS) || 10000 : 3000);
  if (DB_URL) setInterval(() => { dirty = true; }, 6 * 3600000); // чтобы бесплатная база не засыпала
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => ready.then(async () => { await saving; await save(); process.exit(0); }));

// Проверка подписи Telegram: подделать чужой ID нельзя
const secret = crypto.createHmac('sha256', 'WebAppData').update(TOKEN).digest();
function verify(initData) {
  try {
    const p = new URLSearchParams(initData), hash = p.get('hash');
    p.delete('hash');
    const str = [...p].map(([k, v]) => k + '=' + v).sort().join('\n');
    const good = crypto.createHmac('sha256', secret).update(str).digest();
    const got = Buffer.from(hash || '', 'hex');
    if (got.length !== good.length || !crypto.timingSafeEqual(got, good)) return null;
    if (Date.now() / 1000 - Number(p.get('auth_date')) > 86400) return null;
    const user = JSON.parse(p.get('user'));
    user.start_param = p.get('start_param') || '';
    return user;
  } catch { return null; }
}

function profile(tg) {
  const id = String(tg.id);
  let u = users[id];
  if (!u) {
    u = users[id] = { score: 0, invited: 0, n: MAX_CHARGES, t: 0 };
    // пригласивший запоминается только у нового пользователя
    const m = /^ref_(\d+)$/.exec(tg.start_param);
    if (m && m[1] !== id && users[m[1]]) u.ref = m[1];
  }
  u.name = [tg.first_name, tg.last_name].filter(Boolean).join(' ').slice(0, 64) || 'Игрок';
  u.username = tg.username || '';
  u.photo = typeof tg.photo_url === 'string' && tg.photo_url.startsWith('https://') ? tg.photo_url : '';
  return u;
}

// Задания обновляются в начале каждого часа и засчитываются сами. level: 1 лёгкое, 2 среднее, 3 сложное
const HOUR = 3600000;
const TASKS = [
  { title: 'Поставь 10 пикселей', key: 'hp', goal: 10, bonus: 5, level: 1 },
  { title: 'Поставь 50 пикселей', key: 'hp', goal: 50, bonus: 25, level: 2 },
  { title: 'Пригласи 1 друга', key: 'hf', goal: 1, bonus: 25, level: 2 },
  { title: 'Поставь 150 пикселей', key: 'hp', goal: 150, bonus: 80, level: 3 },
  { title: 'Пригласи 3 друзей', key: 'hf', goal: 3, bonus: 100, level: 3 }
];
function roll(u) {
  const hour = Math.floor(Date.now() / HOUR);
  if (u.hour !== hour) Object.assign(u, { hour, hp: 0, hf: 0, done: [] });
}
function progress(u, key) { // засчитать +1 и выдать награды за выполненное
  roll(u);
  u[key]++;
  TASKS.forEach((t, i) => {
    if (u[t.key] >= t.goal && !u.done.includes(i)) { u.done.push(i); u.bonus = (u.bonus || 0) + t.bonus; }
  });
}
// Очки = пиксели + 10 за друга + награды за задания (награды остаются навсегда)
function points(u) {
  return u.score + 10 * (u.invited || 0) + (u.bonus || 0);
}

let botName = process.env.BOT_USERNAME || '';
async function findBotName() {
  if (botName) return;
  try {
    const r = await (await fetch('https://api.telegram.org/bot' + TOKEN + '/getMe', { signal: AbortSignal.timeout(10000) })).json();
    if (!r.ok) throw new Error();
    botName = r.result.username;
  } catch { setTimeout(findBotName, 60000); console.error('Не удалось узнать имя бота, повторю через минуту'); }
}
findBotName();

// Поддержка в боте. Включается SUPPORT_BOT=1, только если у бота нет другого кода, который читает сообщения
const TG_API = (process.env.TG_API || 'https://api.telegram.org') + '/bot' + TOKEN + '/';
async function api(method, body) {
  const r = await (await fetch(TG_API + method, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(40000) })).json();
  if (!r.ok) throw new Error(method + ': ' + r.description);
  return r.result;
}
const askButton = { inline_keyboard: [[{ text: '✍️ Написать в поддержку', callback_data: 'support' }]] };
const say = (chat_id, text, extra) => api('sendMessage', { chat_id, text, ...extra });

async function onUpdate(up) {
  const q = up.callback_query;
  if (q) {
    if (q.data !== 'support') return;
    await api('answerCallbackQuery', { callback_query_id: q.id });
    support.waiting[q.from.id] = true; dirty = true;
    return say(q.from.id, 'Напиши свой вопрос одним сообщением, и я передам его в поддержку.');
  }
  const m = up.message;
  if (!m || m.chat.type !== 'private') return;
  const chat = String(m.chat.id), text = m.text || '';
  const answerTo = chat === OWNER_ID && m.reply_to_message && support.replies[m.reply_to_message.message_id];
  if (answerTo) {
    await say(answerTo, 'Ответ поддержки:');
    await api('copyMessage', { chat_id: answerTo, from_chat_id: chat, message_id: m.message_id });
    return say(chat, 'Ответ отправлен ✓');
  }
  if (/^\/(start|support)\b/.test(text) || !support.waiting[chat])
    return say(chat, 'Привет! Выбери пункт ниже.', { reply_markup: askButton });
  const f = m.from;
  const head = await say(OWNER_ID, 'Обращение в поддержку от ' + f.first_name + (f.username ? ' @' + f.username : '') + ' (ID ' + f.id + '). Чтобы ответить, сделай «Ответить» на это или следующее сообщение.');
  const copy = await api('copyMessage', { chat_id: OWNER_ID, from_chat_id: chat, message_id: m.message_id });
  support.replies[head.message_id] = support.replies[copy.message_id] = chat;
  delete support.waiting[chat]; dirty = true;
  return say(chat, 'Сообщение отправлено в поддержку ✓', { reply_markup: askButton });
}

async function poll() {
  let offset = 0;
  for (;;) {
    try {
      for (const up of await api('getUpdates', { offset, timeout: 25, allowed_updates: ['message', 'callback_query'] })) {
        offset = up.update_id + 1;
        await onUpdate(up).catch(e => console.error('Поддержка:', e.message));
      }
    } catch (e) {
      console.error('Поддержка: нет связи с Telegram:', e.message.startsWith('getUpdates') ? e.message : 'ошибка сети');
      await new Promise(ok => setTimeout(ok, 5000));
    }
  }
}
if (process.env.SUPPORT_BOT === '1') ready.then(poll);

function rating(id) {
  const list = Object.entries(users).map(([k, u]) => [k, u, points(u)]).filter(x => x[2] > 0)
    .sort((a, b) => b[2] - a[2] || a[1].name.localeCompare(b[1].name));
  const rank = list.findIndex(([k]) => k === id) + 1, me = users[id];
  roll(me);
  return {
    bot: botName,
    top: list.slice(0, TOP).map(([k, u, pts]) => ({ name: u.name, username: u.username, photo: u.photo, score: u.score, invited: u.invited || 0, points: pts, me: k === id })),
    me: { score: me.score, invited: me.invited || 0, points: points(me), rank: rank || null },
    resetIn: Math.ceil((HOUR - Date.now() % HOUR) / 1000),
    tasks: TASKS.map((t, i) => ({ title: t.title, bonus: t.bonus, level: t.level, goal: t.goal, have: Math.min(t.goal, me[t.key]), done: me.done.includes(i) }))
  };
}

const seen = new Map();

// Конкурс берётся из публичной страницы канала: пост с #конкурс открывает его, пост с #итоги закрывает
const CHANNEL = process.env.CHANNEL || 'telegyoumod';
const CHANNEL_PAGE = process.env.CHANNEL_PAGE || 'https://t.me/s/' + CHANNEL;
const OPEN = /#конкурс(?![\p{L}\p{N}_])/iu, CLOSE = /#итоги(?![\p{L}\p{N}_])/iu;
let checked = false;

function plain(h) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', nbsp: ' ' };
  return h.replace(/<br\s*\/?>/g, '\n').replace(/<[^>]+>/g, '')
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => {
      if (e[0] !== '#') return named[e] || m;
      const n = e[1] === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
      return n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }).trim();
}

async function checkContest() {
  try {
    const r = await fetch(CHANNEL_PAGE, { signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error(r.status);
    const parts = (await r.text()).split('data-post="').slice(1);
    if (!parts.length) throw new Error('нет постов на странице');
    for (const part of parts) { // от старых к новым
      const id = part.match(/^([A-Za-z0-9_]+)\/(\d+)"/);
      const body = part.match(/<div class="tgme_widget_message_text js-message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/);
      if (!id || !body || id[1].toLowerCase() !== CHANNEL.toLowerCase()) continue;
      const text = plain(body[1]), num = Number(id[2]);
      if (CLOSE.test(text)) {
        if (contest && num > contest.id) { contest = null; dirty = true; }
        closedAt = Math.max(closedAt, num);
      } else if (OPEN.test(text) && num > closedAt && (!contest || num >= contest.id)) {
        contest = { id: num, url: 'https://t.me/' + CHANNEL + '/' + num, text: text.slice(0, 300) };
        dirty = true;
      }
    }
    checked = true;
  } catch (e) { console.error('Конкурс: не удалось прочитать канал:', e.message); }
}
ready.then(() => { checkContest(); setInterval(checkContest, Number(process.env.CHECK_MS) || 120000); });

function send(res, code, body) {
  const text = typeof body === 'string';
  res.writeHead(code, {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Content-Type': text ? 'text/plain' : 'application/json',
    'Cache-Control': 'no-store'
  });
  res.end(text ? body : JSON.stringify(body));
}

const app = http.createServer((req, res) => {
  const path = req.url.split('?')[0];
  if (req.method === 'OPTIONS') return send(res, 204, '');
  if (req.method === 'GET' && path === '/board') return send(res, 200, board.join(''));
  if (req.method === 'GET' && path === '/contest') return send(res, 200, { checked: checked || !!contest, url: contest && contest.url, text: contest && contest.text });
  if (req.method !== 'POST') return send(res, 404, { error: 'not found' });
  let raw = '';
  req.on('data', c => { raw += c; if (raw.length > 10000) req.destroy(); });
  req.on('end', () => {
    let b;
    try { b = JSON.parse(raw); } catch { return send(res, 400, { error: 'bad json' }); }
    const tg = b && verify(b.initData);
    if (!tg) return send(res, 401, { error: 'auth' });
    const id = String(tg.id), u = profile(tg), now = Date.now();

    if (path === '/online') {
      seen.set(id, now);
      for (const [k, t] of seen) if (now - t > 25000) seen.delete(k);
      return send(res, 200, { online: seen.size });
    }
    if (path === '/pixel') {
      const { x, y, c } = b;
      const inside = v => Number.isInteger(v) && v >= 0 && v < SIZE;
      if (!inside(x) || !inside(y) || !Number.isInteger(c) || c < 0 || c >= COLORS) return send(res, 400, { error: 'bad pixel' });
      if (c === 0 && id !== OWNER_ID) return send(res, 403, { error: 'owner only' });
      if (c !== 0) {
        if (u.n >= MAX_CHARGES || now - u.t >= REGEN_MS) { u.n = MAX_CHARGES; u.t = now; }
        // небольшой запас на задержку сети
        if (u.n < 1 && now - u.t < REGEN_MS - 3000) return send(res, 429, { error: 'no charges' });
        if (u.n < 1) { u.n = MAX_CHARGES; u.t = now; }
        u.n--; u.score++; progress(u, 'hp');
        if (u.ref && !u.counted && users[u.ref]) { users[u.ref].invited = (users[u.ref].invited || 0) + 1; progress(users[u.ref], 'hf'); u.counted = true; }
      }
      board[y * SIZE + x] = c.toString(36); dirty = true;
      return send(res, 200, { ok: true });
    }
    if (path === '/rating') {
      return send(res, 200, rating(id));
    }
    if (path === '/clear') {
      if (id !== OWNER_ID) return send(res, 403, { error: 'owner only' });
      board.fill('0'); dirty = true;
      return send(res, 200, { ok: true });
    }
    send(res, 404, { error: 'not found' });
  });
});
ready.then(() => app.listen(process.env.PORT || 3000, () => console.log('Telegyou server запущен')));
