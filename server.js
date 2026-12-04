// Сервер Telegyou: поле, пиксели, онлайн и рейтинг топ-100. Нужен только Node 18+.
// Переменные окружения: BOT_TOKEN (обязательно), DATABASE_URL (или SUPABASE_URL и SUPABASE_KEY), SUPPORT_BOT, PORT, OWNER_ID, DATA_FILE, ADMIN_CODE (пароль админ-панели).
const http = require('http'), crypto = require('crypto'), fs = require('fs');

const SIZE = 500, MAX_CHARGES = 5, REGEN_MS = 60000, COLORS = 17, TOP = 100;
const TOKEN = process.env.BOT_TOKEN;
const OWNER_ID = process.env.OWNER_ID || '8512557198';
const DATA_FILE = process.env.DATA_FILE || 'data.json';
if (!TOKEN) { console.error('Задай переменную окружения BOT_TOKEN'); process.exit(1); }

let board = Array(SIZE * SIZE).fill('0'), users = {}, contest = null, closedAt = 0, support = { waiting: {}, replies: {} }, news = [], posts = [], stats = {};
let settings = { game: true, note: '' }, edits = {}; // выключатель игры и правки новостей из админ-панели
// первый запуск: переносим рисунок со старого сервера
if (!fs.existsSync(DATA_FILE) && fs.existsSync(__dirname + '/board.txt')) {
  const seed = fs.readFileSync(__dirname + '/board.txt', 'utf8').trim();
  if (seed.length === SIZE * SIZE) board = seed.split('');
}
if (fs.existsSync(DATA_FILE)) {
  const d = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  board = d.board.split(''); users = d.users; contest = d.contest || null; closedAt = d.closedAt || 0; support = d.support || support; news = d.news || []; posts = d.posts || []; stats = d.stats || {}; settings = d.settings || settings; edits = d.edits || {};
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
  closedAt = d.closedAt || 0; support = d.support || support; news = d.news || [];
  posts = d.posts || []; stats = d.stats || {}; settings = d.settings || settings; edits = d.edits || {};
}
// если базу прочитать не удалось, сервер не запускается, чтобы не затереть данные
const ready = load().catch(e => { console.error('Не удалось загрузить данные:', e.message); process.exit(1); });

let dirty = false, saving = null;
function save() {
  if (saving) return saving;
  if (!dirty) return Promise.resolve();
  dirty = false;
  const data = { board: board.join(''), users, contest, closedAt, support, news, posts, stats, settings, edits };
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

const shownName = u => u.nick || u.name; // ник, заданный админом, важнее имени из Telegram
function rating(id) {
  const list = Object.entries(users).map(([k, u]) => [k, u, points(u)]).filter(x => x[2] > 0 && !x[1].banned)
    .sort((a, b) => b[2] - a[2] || shownName(a[1]).localeCompare(shownName(b[1])));
  const rank = list.findIndex(([k]) => k === id) + 1, me = users[id];
  roll(me);
  return {
    bot: botName,
    top: list.slice(0, TOP).map(([k, u, pts]) => ({ name: shownName(u), username: u.username, photo: u.photo, score: u.score, invited: u.invited || 0, points: pts, me: k === id })),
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
// News: посты канала с #новости или #news, храним последние 4
const NEWS = /#(новости|news)(?![\p{L}\p{N}_])/giu, NEWS_MAX = 4;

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
    const found = [], seenIds = [];
    for (const part of parts) { // от старых к новым
      const id = part.match(/^([A-Za-z0-9_]+)\/(\d+)"/);
      const body = part.match(/<div class="tgme_widget_message_text js-message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/);
      if (!id || id[1].toLowerCase() !== CHANNEL.toLowerCase()) continue;
      seenIds.push(Number(id[2]));
      if (!body) continue;
      const text = plain(body[1]), num = Number(id[2]);
      if (text.search(NEWS) >= 0) {
        const pic = part.match(/tgme_widget_message_photo_wrap[^>]*?background-image:url\('(https:\/\/[^'"\s]+)'\)/), when = part.match(/<time datetime="([^"]+)"/);
        found.push({ id: num, url: 'https://t.me/' + CHANNEL + '/' + num, text: text.replace(NEWS, '').trim().slice(0, 300), photo: pic ? pic[1] : '', time: (when && Date.parse(when[1])) || 0 });
      }
      if (CLOSE.test(text)) {
        if (contest && num > contest.id) { contest = null; dirty = true; }
        closedAt = Math.max(closedAt, num);
      } else if (OPEN.test(text) && num > closedAt && (!contest || num >= contest.id)) {
        contest = { id: num, url: 'https://t.me/' + CHANNEL + '/' + num, text: text.slice(0, 300) };
        dirty = true;
      }
    }
    // посты, которые ещё видны на странице, берём заново (правки и снятый тег), более старые сохраняем
    const oldest = Math.min(...seenIds);
    const fresh = [...news.filter(n => n.id < oldest), ...found].sort((a, b) => b.id - a.id).slice(0, NEWS_MAX);
    if (JSON.stringify(fresh) !== JSON.stringify(news)) { news = fresh; dirty = true; }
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

// ====== News в приложении: 4 таблички, лайки, просмотры, фото ======
const POSTS_MAX = 50, PHOTO_MAX = 500000, photoCache = new Map();
// фото лежат отдельно от поля: в той же таблице под своими номерами (больше 1) или в файлах рядом с DATA_FILE
async function putPhoto(pid, b64) { // пустая строка = фото удалено
  const data = { jpg: b64 };
  if (pool) await pool.query('insert into telegyou_state (id, data) values ($1, $2) on conflict (id) do update set data = excluded.data, updated_at = now()', [pid, JSON.stringify(data)]);
  else if (DB_URL) await db('?on_conflict=id', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify({ id: pid, data, updated_at: new Date().toISOString() }) });
  else fs.writeFileSync(DATA_FILE + '.photo' + pid, b64);
  photoCache.delete(pid);
}
async function getPhoto(pid) {
  if (photoCache.has(pid)) return photoCache.get(pid);
  let b64 = '';
  if (pool) { const r = (await pool.query('select data from telegyou_state where id = $1', [pid])).rows[0]; b64 = (r && r.data.jpg) || ''; }
  else if (DB_URL) { const r = (await (await db('?id=eq.' + pid + '&select=data')).json())[0]; b64 = (r && r.data.jpg) || ''; }
  else if (fs.existsSync(DATA_FILE + '.photo' + pid)) b64 = fs.readFileSync(DATA_FILE + '.photo' + pid, 'utf8');
  const buf = b64 ? Buffer.from(b64, 'base64') : null;
  if (buf) { photoCache.set(pid, buf); if (photoCache.size > 12) photoCache.delete(photoCache.keys().next().value); }
  return buf;
}
// четыре стандартные таблички (те же тексты есть в приложении)
const BASE = {
  b1: 'Новогоднее оформление\nСнег, гирлянды и новое главное меню.',
  b2: 'Теперь 100 мест\nСтавь пиксели, приглашай друзей и поднимайся выше.',
  b3: 'Обновляются каждый час\nТри уровня сложности: лёгкое, среднее и сложное.',
  b4: 'Участвуй прямо из приложения\nНовые конкурсы публикуются в нашем канале.'
};
const own_ = p => ({ id: 'a' + p.id, text: p.text, time: p.time, photo: p.photo ? '/photo/' + p.id : '', own: true });
const channel_ = n => ({ id: 'c' + n.id, url: n.url, text: n.text, time: n.time || 0, photo: n.photo || '' });
// правка админа поверх оригинала
function edited(item) {
  const e = edits[item.id];
  if (!e) return item;
  const out = { ...item };
  if (typeof e.text === 'string') out.text = e.text;
  if (e.photo !== undefined) out.photo = e.photo ? '/photo/' + e.photo : '';
  if (e.hidden) out.hidden = true;
  return out;
}
const allItems = () => [...posts.map(own_), ...news.map(channel_)].map(edited).sort((a, b) => b.time - a.time);
// свои новости и посты канала вместе, свежие сверху, скрытые не показываются
const feed = () => allItems().filter(n => !n.hidden).slice(0, NEWS_MAX);
// свободные таблички заполняются стандартными b1…b4 (кроме скрытых)
function base(items) {
  return Object.keys(BASE).filter(k => !(edits[k] && edits[k].hidden)).slice(0, NEWS_MAX - items.length)
    .map(k => { const e = edits[k] || {}; return { id: k, text: e.text, photo: e.photo ? '/photo/' + e.photo : '' }; });
}
const shown = items => [...items, ...base(items)].map(n => n.id);
const stat = key => stats[key] || (stats[key] = { likes: [], views: [] });
function newsFor(id, view) {
  const items = feed(), out = {};
  for (const key of shown(items)) {
    const s = stat(key);
    if (view && !s.views.includes(id)) { s.views.push(id); dirty = true; } // один человек = один просмотр
    out[key] = { likes: s.likes.length, views: s.views.length, liked: s.likes.includes(id) };
  }
  return { items, base: base(items), stats: out, owner: id === OWNER_ID };
}
function jpeg(photo) { // data URL → base64, либо null
  const m = typeof photo === 'string' && /^data:image\/jpeg;base64,([A-Za-z0-9+/]+=*)$/.exec(photo);
  return m && m[1].length <= PHOTO_MAX * 4 / 3 && m[1].startsWith('/9j/') ? m[1] : null;
}
const photoUsed = pid => posts.some(p => p.id === pid && p.photo) || Object.values(edits).some(e => e.photo === pid);
let lastPid = 0;
function newPid() {
  let pid = Math.max(Math.floor(Date.now() / 1000), lastPid + 1);
  while (stats['a' + pid] || posts.some(p => p.id === pid) || photoUsed(pid)) pid++;
  return (lastPid = pid);
}
const dropPhoto = pid => putPhoto(pid, '').catch(e => console.error('Фото:', e.message));
let adding = false;
async function addPost(b) {
  const text = typeof b.text === 'string' ? b.text.trim().slice(0, 600) : '';
  const b64 = b.photo ? jpeg(b.photo) : '';
  if (b64 === null) return [400, { error: 'bad photo' }];
  if (!text && !b64) return [400, { error: 'empty' }];
  if (posts.length >= POSTS_MAX) return [409, { error: 'full' }];
  if (adding) return [429, { error: 'busy' }];
  adding = true;
  try {
    const pid = newPid();
    if (b64) await putPhoto(pid, b64);
    posts.push({ id: pid, text, photo: !!b64, time: Date.now() }); dirty = true;
    await save();
    return [200, { ok: true }];
  } catch (e) { console.error('Новость не сохранена:', e.message); return [500, { error: 'save' }]; }
  finally { adding = false; }
}
async function deletePost(key) {
  const i = posts.findIndex(p => 'a' + p.id === key);
  if (i < 0) return [404, { error: 'no news' }];
  const [p] = posts.splice(i, 1), e = edits[key];
  delete edits[key]; delete stats[key]; dirty = true;
  if (p.photo) await dropPhoto(p.id);
  if (e && e.photo) await dropPhoto(e.photo);
  await save();
  return [200, { ok: true }];
}
const exists = key => allItems().some(n => n.id === key) || Object.hasOwn(BASE, key);
async function editNews(b) {
  const key = String(b.id);
  if (!exists(key)) return [404, { error: 'no news' }];
  const e = { ...edits[key] }, old = e.photo;
  if (typeof b.text === 'string') {
    const t = b.text.trim().slice(0, 600);
    if (t) e.text = t; else return [400, { error: 'empty' }];
  }
  if (typeof b.hidden === 'boolean') e.hidden = b.hidden;
  if (b.removePhoto === true) e.photo = 0;
  if (b.photo) {
    const b64 = jpeg(b.photo);
    if (!b64) return [400, { error: 'bad photo' }];
    const pid = newPid();
    await putPhoto(pid, b64); e.photo = pid;
  }
  edits[key] = e; dirty = true;
  if (old && old !== e.photo) await dropPhoto(old);
  await save();
  return [200, { ok: true }];
}
async function resetNews(key) { // вернуть оригинал
  const e = edits[key];
  if (!e) return [200, { ok: true }];
  delete edits[key]; dirty = true;
  if (e.photo) await dropPhoto(e.photo);
  await save();
  return [200, { ok: true }];
}
async function newsRoute(path, b, id) {
  if (path === '/news') return [200, newsFor(id, b.view === true)];
  if (path === '/news/like') {
    const key = String(b.id);
    if (!shown(feed()).includes(key)) return [404, { error: 'no news' }];
    const s = stat(key), i = s.likes.indexOf(id);
    if (i < 0) s.likes.push(id); else s.likes.splice(i, 1);
    dirty = true;
    return [200, { likes: s.likes.length, liked: i < 0 }];
  }
  if (id !== OWNER_ID) return [403, { error: 'owner only' }];
  if (path === '/news/add') return addPost(b);
  if (path === '/news/delete') return deletePost(String(b.id));
  return [404, { error: 'not found' }];
}

// ====== Админ-панель ======
// Пароль проверяется только здесь, в приложении его нет. Свой пароль можно задать в ADMIN_CODE
const sha = t => crypto.createHash('sha256').update(String(t).trim().toLowerCase()).digest();
const ADMIN_HASH = process.env.ADMIN_CODE ? sha(process.env.ADMIN_CODE) : Buffer.from('05afe4cb701b891aa2ce037052134f6581b2d261927e6ca781897413e8c09154', 'hex');
const SESSION = 12 * HOUR, LOCK = 15 * 60000, sessions = new Map(), fails = new Map();
let strangerFails = [];
function login(id, code) {
  const now = Date.now(), f = fails.get(id);
  strangerFails = strangerFails.filter(t => now - t < HOUR);
  if (f && f.n >= 5 && now - f.t < LOCK) return [429, { error: 'locked' }];
  if (id !== OWNER_ID && strangerFails.length >= 30) return [429, { error: 'locked' }]; // подбор с многих аккаунтов
  if (!crypto.timingSafeEqual(sha(code), ADMIN_HASH)) {
    fails.set(id, { n: f && now - f.t < LOCK ? f.n + 1 : 1, t: now });
    if (id !== OWNER_ID) strangerFails.push(now);
    return [403, { error: 'wrong code' }];
  }
  fails.delete(id);
  for (const [k, v] of sessions) if (v.until < now || v.id === id) sessions.delete(k);
  const token = crypto.randomBytes(24).toString('hex');
  sessions.set(token, { id, until: now + SESSION });
  return [200, { token }];
}
function playerList(q) {
  q = String(q || '').trim().toLowerCase().replace(/^@/, '');
  const all = Object.entries(users);
  const found = all.filter(([k, u]) => !q || k.includes(q) || (shownName(u) + ' ' + u.name + ' ' + (u.username || '')).toLowerCase().includes(q))
    .sort((a, b) => !!b[1].banned - !!a[1].banned || points(b[1]) - points(a[1]));
  return {
    total: all.length, banned: all.filter(x => x[1].banned).length, found: found.length,
    players: found.slice(0, 100).map(([k, u]) => ({ id: k, name: shownName(u), username: u.username || '', score: u.score, bonus: u.bonus || 0, invited: u.invited || 0, points: points(u), banned: !!u.banned, online: Date.now() - (seen.get(k) || 0) < 25000, owner: k === OWNER_ID }))
  };
}
async function editPlayer(b) {
  const pid = String(b.id);
  if (!Object.hasOwn(users, pid)) return [404, { error: 'no player' }];
  const u = users[pid];
  if (typeof b.banned === 'boolean') {
    if (b.banned && pid === OWNER_ID) return [400, { error: 'owner' }];
    if (b.banned) { u.banned = true; seen.delete(pid); } else delete u.banned;
  }
  for (const k of ['score', 'bonus'])
    if (b[k] !== undefined) {
      if (!Number.isInteger(b[k]) || b[k] < 0 || b[k] > 1e9) return [400, { error: 'bad number' }];
      u[k] = b[k];
    }
  if (typeof b.name === 'string') {
    const nick = b.name.trim().slice(0, 64);
    if (nick && nick !== u.name) u.nick = nick; else delete u.nick;
  }
  dirty = true; await save();
  return [200, { ok: true }];
}
async function adminRoute(path, b, id) {
  if (path === '/admin/login') return login(id, b.code);
  const ses = sessions.get(String(b.token));
  if (!ses || ses.id !== id || ses.until < Date.now()) return [401, { error: 'session' }];
  if (path === '/admin/players') return [200, playerList(b.q)];
  if (path === '/admin/player') return editPlayer(b);
  if (path === '/admin/game') {
    if (typeof b.on === 'boolean') settings.game = b.on;
    if (typeof b.note === 'string') settings.note = b.note.trim().slice(0, 200);
    dirty = true; await save();
    return [200, settings];
  }
  if (path === '/admin/state') return [200, settings];
  if (path === '/admin/news') {
    const list = [...allItems(), ...Object.keys(BASE).map(k => edited({ id: k, text: BASE[k], photo: '' }))];
    return [200, { items: list.map(n => ({ id: n.id, text: n.text, photo: n.photo, hidden: !!n.hidden, edited: !!edits[n.id] })) }];
  }
  if (path === '/admin/news/add') return addPost(b);
  if (path === '/admin/news/save') return editNews(b);
  if (path === '/admin/news/reset') return resetNews(String(b.id));
  if (path === '/admin/news/delete') return deletePost(String(b.id));
  if (path === '/admin/clear') { board.fill('0'); dirty = true; await save(); return [200, { ok: true }]; }
  return [404, { error: 'not found' }];
}

const app = http.createServer((req, res) => {
  const path = req.url.split('?')[0];
  if (req.method === 'OPTIONS') return send(res, 204, '');
  if (req.method === 'GET' && path === '/board') return send(res, 200, board.join(''));
  if (req.method === 'GET' && path === '/contest') return send(res, 200, { checked: checked || !!contest, url: contest && contest.url, text: contest && contest.text });
  if (req.method === 'GET' && path === '/news') { const items = feed(); return send(res, 200, { items, base: base(items) }); }
  const photo = req.method === 'GET' && /^\/photo\/(\d{1,10})$/.exec(path);
  if (photo) {
    const pid = Number(photo[1]);
    if (!photoUsed(pid)) return send(res, 404, { error: 'not found' });
    return getPhoto(pid).then(buf => {
      if (!buf) return send(res, 404, { error: 'not found' });
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=86400' });
      res.end(buf);
    }).catch(e => { console.error('Фото:', e.message); send(res, 500, { error: 'photo' }); });
  }
  if (req.method !== 'POST') return send(res, 404, { error: 'not found' });
  let raw = '';
  const limit = ['/news/add', '/admin/news/add', '/admin/news/save'].includes(path) ? 750000 : 10000; // с фото запрос больше
  req.on('data', c => { raw += c; if (raw.length > limit) req.destroy(); });
  req.on('end', () => {
    let b;
    try { b = JSON.parse(raw); } catch { return send(res, 400, { error: 'bad json' }); }
    const tg = b && verify(b.initData);
    if (!tg) return send(res, 401, { error: 'auth' });
    const id = String(tg.id), u = profile(tg), now = Date.now();
    // заблокированный игрок не может ничего
    if (u.banned && id !== OWNER_ID) return send(res, 403, { error: 'banned', banned: true });
    if (path.startsWith('/admin/'))
      return adminRoute(path, b, id).then(([code, body]) => send(res, code, body)).catch(e => { console.error('Админка:', e.message); send(res, 500, { error: 'admin' }); });

    if (path === '/online') {
      seen.set(id, now);
      for (const [k, t] of seen) if (now - t > 25000) seen.delete(k);
      return send(res, 200, { online: seen.size, game: settings.game, note: settings.note });
    }
    if (path === '/pixel') {
      if (!settings.game && id !== OWNER_ID) return send(res, 503, { error: 'game off', game: false, note: settings.note });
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
    if (path === '/news' || path.startsWith('/news/'))
      return newsRoute(path, b, id).then(([code, body]) => send(res, code, body)).catch(e => { console.error('News:', e.message); send(res, 500, { error: 'news' }); });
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
