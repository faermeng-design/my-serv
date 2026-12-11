// Сервер Telegyou: поле, пиксели, онлайн и рейтинг топ-100. Нужен только Node 18+.
// ADVENT_OFFSET (часовой пояс календаря, по умолчанию 4).
// Переменные окружения: BOT_TOKEN (обязательно), DATABASE_URL (или SUPABASE_URL и SUPABASE_KEY), SUPPORT_BOT, PORT, OWNER_ID, DATA_FILE, ADMIN_CODE (пароль админ-панели),
// GROUP_BOT=1 (бот в группах раздаёт бонусную валюту), BOT_ADMIN_CODE (пароль админ-панели в боте).
const http = require('http'), crypto = require('crypto'), fs = require('fs'), banner = require('./banner');

const SIZE = 500, MAX_CHARGES = 5, REGEN_MS = 60000, COLORS = 36, TOP = 200;
const TOKEN = process.env.BOT_TOKEN;
const OWNER_ID = process.env.OWNER_ID || '8512557198';
const DATA_FILE = process.env.DATA_FILE || 'data.json';
if (!TOKEN) { console.error('Задай переменную окружения BOT_TOKEN'); process.exit(1); }

let board = Array(SIZE * SIZE).fill('0'), users = {}, contest = null, closedAt = 0, support = { waiting: {}, replies: {} }, news = [], posts = [], stats = {};
let joins = {}; // заявки на вступление в чаты, где бот админ
let payouts = []; // заявки на вывод звёзд
let wallet = {}, groups = {}; // бонусная валюта и розыгрыши в группах
let settings = { game: true, note: '' }, edits = {}; // выключатель игры и правки новостей из админ-панели
// первый запуск: переносим рисунок со старого сервера
if (!fs.existsSync(DATA_FILE) && fs.existsSync(__dirname + '/board.txt')) {
  const seed = fs.readFileSync(__dirname + '/board.txt', 'utf8').trim();
  if (seed.length === SIZE * SIZE) board = seed.split('');
}
if (fs.existsSync(DATA_FILE)) {
  const d = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  board = d.board.split(''); users = d.users; payouts = d.payouts || []; contest = d.contest || null; closedAt = d.closedAt || 0; support = d.support || support; news = d.news || []; posts = d.posts || []; stats = d.stats || {}; settings = d.settings || settings; edits = d.edits || {}; wallet = d.wallet || {}; groups = d.groups || {}; joins = d.joins || {};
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
  board = d.board.split(''); users = d.users; payouts = d.payouts || []; contest = d.contest || null;
  closedAt = d.closedAt || 0; support = d.support || support; news = d.news || [];
  posts = d.posts || []; stats = d.stats || {}; settings = d.settings || settings; edits = d.edits || {}; wallet = d.wallet || {}; groups = d.groups || {}; joins = d.joins || {};
}
// если базу прочитать не удалось, сервер не запускается, чтобы не затереть данные
const SERVERLESS = !!process.env.VERCEL;
const ready = load().catch(e => { console.error('Не удалось загрузить данные:', e.message); if (!SERVERLESS) process.exit(1); throw e; });

let dirty = false, saving = null;
function save() {
  if (SERVERLESS) return Promise.resolve(); // на Vercel запись делает handle с проверкой версии
  if (saving) return saving;
  if (!dirty) return Promise.resolve();
  dirty = false;
  const data = { board: board.join(''), users, payouts, contest, closedAt, support, news, posts, stats, settings, edits, wallet, groups, joins };
  saving = (async () => {
    try {
      if (pool) await pool.query('insert into telegyou_state (id, data) values (1, $1) on conflict (id) do update set data = excluded.data, updated_at = now()', [JSON.stringify(data)]);
      else if (DB_URL) await db('?on_conflict=id', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify({ id: 1, data, updated_at: new Date().toISOString() }) });
      else { fs.writeFileSync(DATA_FILE + '.tmp', JSON.stringify(data)); fs.renameSync(DATA_FILE + '.tmp', DATA_FILE); }
    } catch (e) { dirty = true; console.error('Не удалось сохранить:', e.message); }
  })().finally(() => { saving = null; });
  return saving;
}
if (!SERVERLESS) ready.then(() => {
  setInterval(save, pool || DB_URL ? Number(process.env.SAVE_MS) || 10000 : 3000);
  if (DB_URL) setInterval(() => { dirty = true; }, 6 * 3600000); // чтобы бесплатная база не засыпала
});
if (!SERVERLESS) for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => ready.then(async () => { await saving; await save(); process.exit(0); }));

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
    u = users[id] = { score: 0, invited: 0, n: MAX_CHARGES, t: 0, joined: Date.now() };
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

// ====== Бот в группах: бонусная валюта за общение (включается GROUP_BOT=1) ======
// Бот работает только там, где он админ. Каждый участник получает за выигрыш PRIZE.
// DRAWS: не чаще раза в every минут выбрать people случайных участников из тех, кто общался
const GROUP_BOT = process.env.GROUP_BOT === '1', SUPPORT = process.env.SUPPORT_BOT === '1';
const PRIZE = 5, MINUTE = Number(process.env.GROUP_MINUTE_MS) || 60000;
const DRAWS = [{ every: 3, people: 1 }, { every: 10, people: 2 }, { every: 30, people: 5 }, { every: 60, people: 10 }];
const BOT_ID = Number(TOKEN.split(':')[0]), adminCache = new Map(), commandAt = new Map();
const html = t => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const mention = (id, w) => '<a href="tg://user?id=' + id + '">' + html(w.name) + '</a>';
function purse(f) { // кошелёк участника, имя обновляется из Telegram
  const w = wallet[f.id] || (wallet[f.id] = { coins: 0 });
  w.name = [f.first_name, f.last_name].filter(Boolean).join(' ').slice(0, 64) || 'Участник';
  w.username = f.username || '';
  return w;
}
const nick = w => w.username ? '@' + w.username : w.name;
const isBanned = id => String(id) !== OWNER_ID && !!((users[id] && users[id].banned) || (wallet[id] && wallet[id].banned));
// сообщение с баннером; если картинку отправить нельзя, уходит обычный текст
const sendBanner = (chat, names, amount, footer, text, extra) => sendPicture(chat, () => banner.render(names, amount, footer), text, extra);
async function sendPicture(chat, draw_, text, extra = {}) {
  let picture = null;
  try { picture = await draw_(); } catch (e) { console.error('Баннер:', e.message); }
  if (picture) {
    const form = new FormData();
    for (const [k, v] of Object.entries({ chat_id: chat, caption: text, parse_mode: 'HTML', ...extra })) form.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
    form.append('photo', new Blob([picture], { type: 'image/jpeg' }), 'telegyou.jpg');
    const r = await (await fetch(TG_API + 'sendPhoto', { method: 'POST', body: form, signal: AbortSignal.timeout(40000) })).json();
    if (r.ok) return r.result;
    if (!/not enough rights|PHOTO|photo/i.test(r.description)) throw new Error('sendPhoto: ' + r.description);
  }
  return say(chat, text, { parse_mode: 'HTML', ...extra });
}

// ------ личный чат с ботом: кнопки, ежечасный бонус, админ-панель ------
const BONUS = 10, BONUS_EVERY = 60 * MINUTE;
const sha_ = t => crypto.createHash('sha256').update(String(t).trim()).digest();
const BOT_ADMIN_HASH = process.env.BOT_ADMIN_CODE ? sha_(process.env.BOT_ADMIN_CODE) : Buffer.from('1f8b6d5a89242a0984816601b1a527ed239e16e213182481301d2706f4396703', 'hex');
const pending = new Map(), botAdmins = new Map(), botFails = new Map();
let botStrangers = [];
const btn = (text, data) => ({ text, callback_data: data });
const menu = () => ({ inline_keyboard: [
  [btn('🎁 Получить бонус', 'b:bonus'), btn('💸 Вывод', 'b:out')],
  [btn('🔐 Админ панель', 'b:admin')],
  ...(SUPPORT ? askButton.inline_keyboard : [])
] });
function subscribe(id) { const w = wallet[id]; if (!w.next) { w.next = Date.now() + BONUS_EVERY; dirty = true; } return w.next - Date.now(); }
function waitText(ms) {
  const min = Math.max(1, Math.ceil(ms / MINUTE));
  return 'Бонус начислится через ' + (min >= 60 ? 'час' : min + ' мин') + '.';
}
const adminOn = id => (botAdmins.get(id) || 0) > Date.now();
const adminMenu = () => ({ inline_keyboard: [
  [btn('📊 Статистика', 'b:a:stats'), btn('🏆 Топ балансов', 'b:a:top')],
  [btn('👤 Найти игрока', 'b:a:find'), btn('📥 Заявки в чаты', 'b:a:joins')],
  [btn('Бонус каждый час: ' + (settings.bonus === false ? 'выкл' : 'вкл'), 'b:a:bonus')],
  [btn('Розыгрыши в группах: ' + (settings.draws === false ? 'выкл' : 'вкл'), 'b:a:draws')],
  [btn('Выйти', 'b:a:exit')]
] });
const showAdmin = (chat, text = 'Админ-панель') => say(chat, text, { reply_markup: adminMenu() });
function showPlayer(chat, id, head = '') {
  const w = wallet[id];
  return say(chat, head + 'Ник: ' + nick(w) + '\nID: ' + id + '\nБаланс: ' + w.coins + (isBanned(id) ? '\nЗаблокирован ⛔' : ''), { reply_markup: { inline_keyboard: [
    [btn('+10', 'b:a:add:' + id), btn('−10', 'b:a:sub:' + id), btn('Задать баланс', 'b:a:set:' + id)],
    ...(id === OWNER_ID ? [] : [[isBanned(id) ? btn('Разбанить', 'b:a:unban:' + id) : btn('Заблокировать', 'b:a:ban:' + id)]]),
    [btn('← Меню', 'b:a:menu')]
  ] } });
}
// ------ заявки на вступление. Бот видит только заявки, пришедшие, пока он админ и запущен ------
const JOIN_BATCH = 50;
function room(c) {
  const key = String(c.id), r = joins[key] || (joins[key] = { auto: false, ids: {} });
  r.title = String(c.title || r.title || key).slice(0, 64);
  return r;
}
async function approve(chat, uid) { // 'ok' принята, 'gone' заявки уже нет, 'fail' не получилось
  try { await api('approveChatJoinRequest', { chat_id: chat, user_id: Number(uid) }); return 'ok'; }
  catch (e) {
    if (/HIDE_REQUESTER_MISSING|USER_ALREADY_PARTICIPANT|USER_CHANNELS_TOO_MUCH|deactivated/i.test(e.message)) return 'gone';
    console.error('Заявка в ' + chat + ':', e.message); return 'fail';
  }
}
async function onJoin(j) {
  const chat = String(j.chat.id), uid = String(j.from.id), r = room(j.chat);
  dirty = true;
  if (r.auto && (await approve(chat, uid)) !== 'fail') { delete r.ids[uid]; return; }
  if (Object.keys(r.ids).length < 5000) r.ids[uid] = 1;
}
// пароль не даёт власти над чужими чатами: нажимающий сам должен быть админом чата с правом приглашать
async function manages(chat, uid) {
  try {
    const m = await api('getChatMember', { chat_id: chat, user_id: Number(uid) });
    return m.status === 'creator' || (m.status === 'administrator' && m.can_invite_users === true);
  } catch { return false; }
}
async function showJoins(chat, head = '') {
  const lines = [], keys = [];
  for (const [id, r] of Object.entries(joins)) {
    if (keys.length >= 20 || !(await manages(id, chat))) continue;
    const n = Object.keys(r.ids).length;
    lines.push('💬 ' + r.title + ': заявок ' + n + (r.auto ? ' · автоприём включён' : ''));
    keys.push([btn('✅ Принять (' + n + ') ' + r.title.slice(0, 20), 'b:a:accept:' + id)], [btn((r.auto ? 'Выключить' : 'Включить') + ' автоприём ' + r.title.slice(0, 20), 'b:a:auto:' + id)]);
  }
  keys.push([btn('🔄 Обновить', 'b:a:joins'), btn('← Меню', 'b:a:menu')]);
  const text = lines.length ? lines.join('\n') : 'Чатов пока нет. Добавь бота в чат админом с правом приглашать участников. Ты тоже должен быть админом этого чата.';
  return say(chat, head + text, { reply_markup: { inline_keyboard: keys } });
}
const accepting = new Set();
async function joinAction(chat, action, target) {
  const r = Object.hasOwn(joins, target) ? joins[target] : null;
  if (!r || !(await manages(target, chat))) return showJoins(chat, 'Нет доступа к этому чату.\n\n');
  if (!(await isAdmin(target, true))) return showJoins(chat, 'Бот в этом чате не админ, принять нельзя.\n\n');
  if (action === 'auto') { r.auto = !r.auto; dirty = true; if (!r.auto) return showJoins(chat, 'Автоприём выключен.\n\n'); }
  if (accepting.has(target)) return say(chat, 'Заявки этого чата уже принимаются.');
  accepting.add(target);
  let ok = 0, failed = false;
  try {
    for (const uid of Object.keys(r.ids).slice(0, JOIN_BATCH)) {
      const res = await approve(target, uid);
      if (res === 'fail') { failed = true; break; }
      delete r.ids[uid]; dirty = true;
      if (res === 'ok') ok++;
    }
  } finally { accepting.delete(target); }
  const left = Object.keys(r.ids).length;
  return showJoins(chat, (action === 'auto' ? 'Автоприём включён. ' : '') + 'Принято: ' + ok + (left ? ', осталось: ' + left : '') + (failed ? '. Telegram отказал: проверь право бота приглашать участников.' : '') + '\n\n');
}

async function adminButton(chat, action, target) {
  if (!adminOn(chat)) { pending.set(chat, { mode: 'code' }); return say(chat, 'Введи пароль админ-панели одним сообщением.'); }
  pending.delete(chat);
  if (action === 'exit') { botAdmins.delete(chat); return say(chat, 'Вышел из админ-панели.'); }
  if (action === 'bonus' || action === 'draws') { settings[action] = settings[action] === false; dirty = true; return showAdmin(chat, 'Готово ✓'); }
  if (action === 'stats') {
    const all = Object.values(wallet);
    return showAdmin(chat, 'Участников: ' + all.length + '\nПолучают бонус каждый час: ' + all.filter(w => w.next).length + '\nЗаблокировано: ' + Object.keys(wallet).filter(isBanned).length + '\nГрупп с розыгрышами: ' + Object.keys(groups).length + '\nВсего валюты на балансах: ' + all.reduce((a, w) => a + w.coins, 0));
  }
  if (action === 'top') {
    const top = Object.entries(wallet).sort((a, b) => b[1].coins - a[1].coins).slice(0, 15);
    return showAdmin(chat, top.length ? top.map(([id, w], i) => (i + 1) + '. ' + nick(w) + ' (' + id + '): ' + w.coins).join('\n') : 'Пока никого нет.');
  }
  if (action === 'joins') return showJoins(chat);
  if (action === 'accept' || action === 'auto') return joinAction(chat, action, String(target));
  if (action === 'find') { pending.set(chat, { mode: 'find' }); return say(chat, 'Пришли ID или @ник игрока.'); }
  if (target) {
    if (!Object.hasOwn(wallet, target)) return showAdmin(chat, 'Игрок не найден.');
    const w = wallet[target];
    if (action === 'set') { pending.set(chat, { mode: 'set', target }); return say(chat, 'Пришли новый баланс числом.'); }
    if (action === 'add') w.coins += 10;
    if (action === 'sub') w.coins = Math.max(0, w.coins - 10);
    if (action === 'ban' && target !== OWNER_ID) w.banned = true;
    if (action === 'unban') { delete w.banned; if (users[target]) delete users[target].banned; }
    dirty = true;
    return showPlayer(chat, target, 'Готово ✓\n\n');
  }
  return showAdmin(chat);
}
async function adminText(m, chat, step) { // ответ на вопрос админ-панели
  const text = (m.text || '').trim(), now = Date.now();
  if (step.mode === 'code') {
    await api('deleteMessage', { chat_id: chat, message_id: m.message_id }).catch(() => {}); // пароль не остаётся в переписке
    const f = botFails.get(chat);
    botStrangers = botStrangers.filter(t => now - t < HOUR);
    if ((f && f.n >= 5 && now - f.t < LOCK) || (chat !== OWNER_ID && botStrangers.length >= 30)) { pending.delete(chat); return say(chat, 'Слишком много попыток. Подожди 15 минут.'); }
    if (!crypto.timingSafeEqual(sha_(text), BOT_ADMIN_HASH)) {
      botFails.set(chat, { n: f && now - f.t < LOCK ? f.n + 1 : 1, t: now });
      if (chat !== OWNER_ID) botStrangers.push(now);
      return say(chat, 'Неверный пароль. Попробуй ещё раз или нажми /start.');
    }
    botFails.delete(chat); pending.delete(chat); botAdmins.set(chat, now + HOUR);
    return showAdmin(chat, 'Пароль принят ✓');
  }
  if (!adminOn(chat)) { pending.delete(chat); return say(chat, 'Вход устарел. Нажми /start.'); }
  if (step.mode === 'find') {
    const q = text.replace(/^@/, '').toLowerCase();
    const id = Object.hasOwn(wallet, q) ? q : Object.keys(wallet).find(k => wallet[k].username.toLowerCase() === q);
    if (!id) return say(chat, 'Не нашёл. Игрок должен хотя бы раз написать боту или в группе. Пришли другой ID или /start.');
    pending.delete(chat); return showPlayer(chat, id);
  }
  if (!/^\d{1,9}$/.test(text)) return say(chat, 'Нужно целое число от 0.');
  pending.delete(chat); wallet[step.target].coins = Number(text); dirty = true;
  return showPlayer(chat, step.target, 'Готово ✓\n\n');
}
async function botButton(q) {
  await api('answerCallbackQuery', { callback_query_id: q.id }).catch(() => {});
  if (!q.message || q.message.chat.type !== 'private') return;
  const chat = String(q.from.id);
  purse(q.from); dirty = true;
  if (isBanned(chat)) return say(chat, 'Вы заблокированы ⛔');
  const [, a, action, target] = q.data.split(':');
  if (a === 'out') return say(chat, 'Вывод в разработке 🛠');
  if (a === 'bonus') return say(chat, waitText(subscribe(chat)) + ' За раз приходит ' + BONUS + ' очков бонусной валюты.');
  if (a === 'admin') return adminButton(chat, 'menu');
  if (a === 'a') return adminButton(chat, action, target);
}
async function botPrivate(m) { // true = сообщение обработано
  const chat = String(m.chat.id), text = m.text || '', step = pending.get(chat);
  purse(m.from); dirty = true;
  if (isBanned(chat)) { await say(chat, 'Вы заблокированы ⛔'); return true; }
  if (/^\/stop\b/.test(text)) { pending.delete(chat); delete wallet[chat].next; await say(chat, 'Рассылка бонуса отключена. Чтобы включить, нажми «Получить бонус».', { reply_markup: menu() }); return true; }
  const start = /^\/(start|balance|support)\b/.test(text);
  if (!start && step) { await adminText(m, chat, step); return true; }
  if (!start && SUPPORT && support.waiting[chat]) return false; // это обращение в поддержку
  pending.delete(chat);
  const left = subscribe(chat);
  const info = card(m.from) + '\n\n' + waitText(left) + '\n\nДобавь меня в группу и сделай админом: за общение участники получают бонусную валюту.';
  const w = wallet[chat];
  if (/^\/start\b/.test(text)) await sendPicture(chat, () => banner.welcome(nick(w), chat, w.coins), html(info), { reply_markup: menu() });
  else await say(chat, info, { reply_markup: menu() });
  return true;
}
let paying = false;
async function payBonus() {
  if (paying || settings.bonus === false) return;
  paying = true;
  try {
    const due = Object.keys(wallet).filter(id => wallet[id].next && wallet[id].next <= Date.now()).slice(0, 20); // не больше 20 за раз
    for (const id of due) {
      const w = wallet[id];
      w.next = Date.now() + BONUS_EVERY; dirty = true; // после простоя начисляется один бонус, а не все пропущенные
      if (isBanned(id)) continue;
      w.coins += BONUS;
      try { await sendBanner(id, [nick(w)], BONUS, 'ежечасный бонус', '🎁 Вам начислено ' + BONUS + ' очков бонусной валюты.\nБаланс: ' + w.coins, { reply_markup: menu() }); }
      catch (e) {
        if (/blocked|deactivated|chat not found/i.test(e.message)) { w.coins -= BONUS; delete w.next; } // бота заблокировали: больше не шлём
        console.error('Бонус для ' + id + ':', e.message);
      }
    }
  } finally { paying = false; }
}

function card(f) {
  const w = purse(f); dirty = true;
  return 'Ник: ' + (w.username ? '@' + w.username : w.name) + '\nID: ' + f.id + '\nБаланс: ' + w.coins + ' бонусной валюты';
}
async function isAdmin(chat, fresh) {
  const c = adminCache.get(chat);
  if (!fresh && c && Date.now() - c.t < 5 * 60000) return c.ok;
  let ok = false;
  try { ok = ['administrator', 'creator'].includes((await api('getChatMember', { chat_id: chat, user_id: BOT_ID })).status); }
  catch (e) { console.error('Группа ' + chat + ':', e.message); }
  adminCache.set(chat, { ok, t: Date.now() });
  return ok;
}
function myStatus(up) { // бота добавили, сделали админом или убрали
  const chat = String(up.chat.id), ok = ['administrator', 'creator'].includes(up.new_chat_member.status);
  adminCache.set(chat, { ok, t: Date.now() });
  if (ok) room(up.chat); else { delete groups[chat]; delete joins[chat]; }
  dirty = true;
}
async function onGroup(m) {
  const f = m.from, chat = String(m.chat.id), now = Date.now();
  // боты, анонимные админы и посты каналов не участвуют; старые сообщения после перезапуска тоже
  if (!f || f.is_bot || m.sender_chat || now / 1000 - m.date > 120) return;
  if (m.new_chat_members || m.left_chat_member || m.pinned_message) return; // служебные сообщения
  if (!(await isAdmin(chat))) return;
  room(m.chat);
  const command = /^\/(start|balance)(@(\w+))?(\s|$)/i.exec(m.text || '');
  if (command) {
    if (command[3] && botName && command[3].toLowerCase() !== botName.toLowerCase()) return;
    if (now - (commandAt.get(chat + ':' + f.id) || 0) < 15000) return;
    commandAt.set(chat + ':' + f.id, now);
    return say(chat, card(f), { reply_parameters: { message_id: m.message_id, allow_sending_without_reply: true } });
  }
  if (m.text && m.text.startsWith('/')) return;
  if (isBanned(f.id)) return;
  purse(f);
  const g = groups[chat] || (groups[chat] = { draws: [] });
  DRAWS.forEach((d, i) => {
    let w = g.draws[i];
    if (!w || now >= w.end) { // новое окно: розыгрыш в случайный момент его второй половины
      const len = d.every * MINUTE;
      w = g.draws[i] = { end: now + len, at: now + len * (0.5 + 0.45 * Math.random()), done: false, ids: {} };
    }
    if (!w.done) w.ids[f.id] = 1;
  });
  g.last = now; dirty = true;
}
function pick(list, n) {
  for (let i = list.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [list[i], list[j]] = [list[j], list[i]]; }
  return list.slice(0, n);
}
async function draw(chat, d, w) {
  const ids = Object.keys(w.ids).filter(id => wallet[id] && !isBanned(id));
  w.done = true; w.ids = {}; dirty = true; // сначала закрываем окно, чтобы не выдать дважды
  if (settings.draws === false || !ids.length || !(await isAdmin(chat))) return;
  const won = pick(ids, d.people);
  const text = won.length === 1
    ? '🎁 ' + mention(won[0], wallet[won[0]]) + ', спасибо за активность! Вам выпало ' + PRIZE + ' очков бонусной валюты.'
    : '🎁 Спасибо за активность! Вам выпало по ' + PRIZE + ' очков бонусной валюты:\n' + won.map(id => '• ' + mention(id, wallet[id])).join('\n');
  try { await sendBanner(chat, won.map(id => nick(wallet[id])), PRIZE, 'спасибо за активность', text); }
  catch (e) { adminCache.delete(chat); return console.error('Розыгрыш в ' + chat + ':', e.message); } // не сообщили = не начисляем
  for (const id of won) wallet[id].coins += PRIZE;
  dirty = true;
}
let drawing = false;
async function tick() {
  if (drawing) return;
  drawing = true;
  try {
    for (const [chat, g] of Object.entries(groups))
      for (let i = 0; i < DRAWS.length; i++) {
        const w = g.draws[i], now = Date.now();
        if (!w || w.done || now < w.at) continue;
        if (now >= w.end) { w.done = true; w.ids = {}; dirty = true; continue; } // сервер спал, разговор уже закончился
        if (now - (g.last || 0) > 5 * MINUTE) continue; // чат молчит: ждём, пока снова заговорят
        await draw(chat, DRAWS[i], w);
      }
  } finally { drawing = false; }
}
if (GROUP_BOT && !SERVERLESS) ready.then(() => setInterval(() => {
  tick().catch(e => console.error('Розыгрыш:', e.message));
  payBonus().catch(e => console.error('Бонус:', e.message));
}, Number(process.env.TICK_MS) || 5000));

async function onUpdate(up) {
  if (up.chat_join_request) return GROUP_BOT ? onJoin(up.chat_join_request) : undefined;
  if (up.my_chat_member) { if (GROUP_BOT && up.my_chat_member.chat.type !== 'private') myStatus(up.my_chat_member); return; }
  const q = up.callback_query;
  if (q) {
    if (GROUP_BOT && String(q.data).startsWith('b:')) return botButton(q);
    if (!SUPPORT || q.data !== 'support') return;
    if (GROUP_BOT) { if (isBanned(q.from.id)) return; pending.delete(String(q.from.id)); }
    await api('answerCallbackQuery', { callback_query_id: q.id });
    support.waiting[q.from.id] = true; dirty = true;
    return say(q.from.id, 'Напиши свой вопрос одним сообщением, и я передам его в поддержку.');
  }
  const m = up.message;
  if (!m) return;
  if (m.chat.type === 'group' || m.chat.type === 'supergroup') return GROUP_BOT ? onGroup(m) : undefined;
  if (m.chat.type !== 'private') return;
  const ownerReply = String(m.chat.id) === OWNER_ID && m.reply_to_message && support.replies[m.reply_to_message.message_id];
  if (GROUP_BOT && !(SUPPORT && ownerReply) && await botPrivate(m)) return;
  if (!SUPPORT) return;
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
      for (const up of await api('getUpdates', { offset, timeout: 25, allowed_updates: ['message', 'callback_query', 'my_chat_member', 'chat_join_request'] })) {
        offset = up.update_id + 1;
        await onUpdate(up).catch(e => console.error('Бот:', e.message));
      }
    } catch (e) {
      console.error('Бот: нет связи с Telegram:', e.message.startsWith('getUpdates') ? e.message : 'ошибка сети');
      await new Promise(ok => setTimeout(ok, 5000));
    }
  }
}
if ((SUPPORT || GROUP_BOT) && !SERVERLESS) ready.then(poll);

const shownName = u => u.nick || u.name; // ник, заданный админом, важнее имени из Telegram
function rating(id) {
  const list = Object.entries(users).map(([k, u]) => [k, u, points(u)]).filter(x => x[2] > 0 && !x[1].banned)
    .sort((a, b) => b[2] - a[2] || shownName(a[1]).localeCompare(shownName(b[1])));
  const rank = list.findIndex(([k]) => k === id) + 1, me = users[id];
  roll(me);
  return {
    bot: botName,
    top: list.slice(0, TOP).map(([k, u, pts]) => ({ id: k, banner: u.banner || null, badges: badgesOf(k, u), name: shownName(u), username: u.username, photo: u.photo, score: u.score, invited: u.invited || 0, points: pts, me: k === id })),
    me: { score: me.score, invited: me.invited || 0, points: points(me), rank: rank || null, banner: me.banner || null, badges: badgesOf(id, me) },
    resetIn: Math.ceil((HOUR - Date.now() % HOUR) / 1000),
    tasks: TASKS.map((t, i) => ({ title: t.title, bonus: t.bonus, level: t.level, goal: t.goal, have: Math.min(t.goal, me[t.key]), done: me.done.includes(i) }))
  };
}

// ====== Профиль игрока и анимированный баннер ======
const BADGES = ['dev', 'verified', 'star', 'vip', 'mod', 'champ', 'gift', 'fire'];
const badgesOf = (pid, u) => [...new Set([...(String(pid) === OWNER_ID ? ['dev'] : []), ...((u && u.badges) || []).filter(x => BADGES.includes(x))])];
const BANNERS = ['aurora', 'neon', 'fire', 'ocean', 'sunset', 'candy', 'galaxy', 'snow', 'pixels', 'matrix', 'gold', 'tg', 'xmas', 'synth', 'wave', 'cyber', 'royal', 'mint'];
function playerCard(pid, viewer) {
  const u = users[pid];
  if (!u) return null;
  const list = Object.entries(users).map(([k, x]) => [k, points(x)]).filter(x => x[1] > 0 && !users[x[0]].banned).sort((a, b) => b[1] - a[1]);
  const i = list.findIndex(x => x[0] === pid);
  return { id: pid, name: shownName(u), username: u.username || '', photo: u.photo || '', score: u.score, invited: u.invited || 0, points: points(u),
    rank: i >= 0 ? i + 1 : null, joined: u.joined || 0, banner: u.banner || null, badges: badgesOf(pid, u), friends: (u.friends || []).length, friend: !!(users[viewer] && (users[viewer].friends || []).includes(pid)), me: pid === viewer };
}
async function setFriend(id, b) {
  const pid = String(b.pid), u = users[id];
  if (!Object.hasOwn(users, pid) || pid === id) return [400, { error: 'bad player' }];
  const f = u.friends || (u.friends = []), i = f.indexOf(pid);
  if (b.on && i < 0) { if (f.length >= 500) return [400, { error: 'limit' }]; f.push(pid); } else if (!b.on && i >= 0) f.splice(i, 1);
  dirty = true; await save();
  return [200, playerCard(pid, id)];
}
async function setBanner(id, b) {
  const u = users[id];
  const text = typeof b.text === 'string' ? b.text.replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40) : '';
  if (b.banner === null || b.banner === '') { delete u.banner; delete u.bimg; }
  else if (b.banner === 'custom') {
    if (typeof b.image === 'string') {
      if (b.image.length > 330000 || !/^data:image\/(jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(b.image)) return [400, { error: 'bad image' }];
      u.bimg = b.image; u.banner = { id: 'custom', text, v: Date.now() };
    } else if (u.bimg && u.banner && u.banner.id === 'custom') u.banner = { ...u.banner, text };
    else return [400, { error: 'no image' }];
  } else if (BANNERS.includes(b.banner)) {
    delete u.bimg;
    u.banner = { id: b.banner, text };
  } else return [400, { error: 'bad banner' }];
  dirty = true; await save();
  return [200, playerCard(id, id)];
}

// ====== Звёзды (валюта мини-приложения) и адвент-календарь ======
// День меняется в полночь по Еревану (UTC+4). Другой пояс: ADVENT_OFFSET в часах
const ADVENT_OFFSET = Number(process.env.ADVENT_OFFSET || 4) * HOUR;
const REWARDS = Array.from({ length: 31 }, (_, i) => i === 30 ? 300 : i === 24 ? 100 : (i + 1) % 7 === 0 ? 50 : 10);
const DOOR_SPINS = { 7: 1, 14: 1, 21: 1, 25: 2, 28: 1, 31: 3 }; // супер-окошки: ещё и крутки рулетки
const MILESTONES = [[3, 0, 1], [7, 50, 0], [14, 100, 1], [21, 200, 2], [26, 300, 3]].map(([need, stars, spins]) => ({ need, stars, spins })); // за число открытых дней
const STREAK_STEP = 2, STREAK_MAX = 20; // прибавка за каждый день подряд
const adventSettings = () => ({ on: true, catchup: false, rewards: REWARDS, ...settings.advent });
function today() { // ADVENT_DATE=2026-12-06 только для проверки
  const d = process.env.ADVENT_DATE ? new Date(process.env.ADVENT_DATE + 'T12:00:00Z') : new Date(Date.now() + ADVENT_OFFSET);
  return { year: d.getUTCFullYear(), day: d.getUTCMonth() === 11 ? d.getUTCDate() : 0 };
}
const openedDays = (u, year) => u.adv && u.adv.year === year ? u.adv.days : [];
function runBefore(got, day) { let n = 0; while (got.includes(day - 1 - n)) n++; return n; } // сколько дней подряд перед этим
function advent(id) {
  const u = users[id], a = adventSettings(), t = today(), got = openedDays(u, t.year);
  const season = a.on && t.day > 0;
  const before = runBefore(got, t.day), openedToday = got.includes(t.day);
  return {
    season, off: !a.on, year: t.year, today: t.day, stars: u.stars || 0, opened: got.length, spins: u.spins || 0,
    streak: t.day ? before + (openedToday ? 1 : 0) : 0,
    streakBonus: season && !openedToday ? Math.min(before * STREAK_STEP, STREAK_MAX) : 0,
    milestones: MILESTONES.map(m => ({ ...m, done: got.length >= m.need })),
    nextIn: Math.ceil((86400000 - (Date.now() + ADVENT_OFFSET) % 86400000) / 1000),
    days: a.rewards.map((reward, i) => {
      const day = i + 1;
      const state = got.includes(day) ? 'opened' : !season || day > t.day ? 'locked' : day === t.day ? 'today' : a.catchup ? 'late' : 'missed';
      return { day, state, reward: state === 'locked' ? null : reward, spins: DOOR_SPINS[day] || 0 }; // будущие звёзды не видны заранее
    })
  };
}
async function openDay(id, day) {
  const state = advent(id), cell = Number.isInteger(day) && state.days[day - 1];
  if (!cell || !state.season) return [409, { error: 'closed' }];
  if (cell.state !== 'today' && cell.state !== 'late') return [409, { error: cell.state }];
  const u = users[id]; // между проверкой и начислением нет ожиданий: дважды один день не получить
  const bonus = cell.state === 'today' ? state.streakBonus : 0;
  u.adv = { year: state.year, days: [...openedDays(u, state.year), day] };
  const milestone = MILESTONES.find(m => m.need === u.adv.days.length) || null;
  const got = cell.reward + bonus + (milestone ? milestone.stars : 0), gotSpins = cell.spins + (milestone ? milestone.spins : 0);
  u.stars = (u.stars || 0) + got;
  if (gotSpins) u.spins = (u.spins || 0) + gotSpins;
  dirty = true; await save();
  return [200, { ...advent(id), got, base: cell.reward, bonus, milestone, gotSpins }];
}
async function editAdvent(b) {
  const a = { ...settings.advent };
  if (typeof b.on === 'boolean') a.on = b.on;
  if (typeof b.catchup === 'boolean') a.catchup = b.catchup;
  if (b.rewards !== undefined) {
    if (!Array.isArray(b.rewards) || b.rewards.length !== 31 || !b.rewards.every(n => Number.isInteger(n) && n >= 0 && n <= 1e6)) return [400, { error: 'bad rewards' }];
    a.rewards = b.rewards;
  }
  settings.advent = a; dirty = true; await save();
  return [200, adventSettings()];
}

// ====== Рулетка: крутят только внутренние звёзды, купить или вывести их нельзя ======
const PRIZES = [[5, 0, 220], [20, 0, 150], [0, 0, 240], [40, 0, 80], [10, 0, 200], [100, 0, 35], [0, 1, 70], [300, 0, 5]].map(([stars, spins, w]) => ({ stars, spins, w })); // шанс w из 1000
const MIN_COST = 16; // дешевле нельзя: в среднем крутка возвращает около 15 звёзд, и их можно было бы накручивать
const wheelSettings = () => ({ on: true, daily: true, cost: 20, ...settings.wheel });
const dayKey = () => process.env.ADVENT_DATE || new Date(Date.now() + ADVENT_OFFSET).toISOString().slice(0, 10);
function wheel(id) {
  const u = users[id], w = wheelSettings();
  return {
    on: w.on, cost: w.cost, daily: w.daily, free: w.daily && u.free !== dayKey(), spins: u.spins || 0, stars: u.stars || 0,
    nextIn: Math.ceil((86400000 - (Date.now() + ADVENT_OFFSET) % 86400000) / 1000),
    prizes: PRIZES.map(p => ({ stars: p.stars, spins: p.spins, chance: p.w / 10 }))
  };
}
async function spin(id, pay) {
  const u = users[id], w = wheel(id);
  if (!w.on) return [409, { error: 'off' }];
  let kind; // сначала бесплатная на сегодня, потом накопленные, и только по согласию за звёзды
  if (w.free) { u.free = dayKey(); kind = 'free'; }
  else if (w.spins > 0) { u.spins--; kind = 'bonus'; }
  else if (pay !== true) return [409, { error: 'pay' }];
  else if (w.stars < w.cost) return [409, { error: 'poor' }];
  else { u.stars -= w.cost; kind = 'paid'; }
  let roll = crypto.randomInt(1000), index = 0;
  while (roll >= PRIZES[index].w) roll -= PRIZES[index++].w;
  const prize = PRIZES[index]; // приз выбирает только сервер
  if (prize.stars) u.stars = (u.stars || 0) + prize.stars;
  if (prize.spins) u.spins = (u.spins || 0) + prize.spins;
  dirty = true; await save();
  return [200, { ...wheel(id), index, kind, prize: { stars: prize.stars, spins: prize.spins } }];
}
async function editWheel(b) {
  const w = { ...settings.wheel };
  if (typeof b.on === 'boolean') w.on = b.on;
  if (typeof b.daily === 'boolean') w.daily = b.daily;
  if (b.cost !== undefined) {
    if (!Number.isInteger(b.cost) || b.cost < MIN_COST || b.cost > 1e6) return [400, { error: 'bad cost' }];
    w.cost = b.cost;
  }
  settings.wheel = w; dirty = true; await save();
  return [200, wheelSettings()];
}
// ====== Мины: без ставок. Первая партия дня с призом, остальные для тренировки ======
const CELLS = 25, BOMBS = 5, STEPS = [2, 4, 6, 9, 12, 16, 20, 25, 30, 40]; // приз за 1…10 открытых клеток
const minesSettings = () => ({ on: true, prize: true, ...settings.mines });
function mines(id) {
  const u = users[id], m = minesSettings(), g = u.mines;
  return {
    on: m.on, prizeReady: m.prize && u.mday !== dayKey(), steps: STEPS, cells: CELLS, bombs: BOMBS, stars: u.stars || 0,
    nextIn: Math.ceil((86400000 - (Date.now() + ADVENT_OFFSET) % 86400000) / 1000),
    game: g ? { id: g.id, prize: g.prize, opened: g.opened, status: g.status, win: g.win, mines: g.status === 'play' ? null : g.bombs } : null // мины видны только после конца партии
  };
}
async function startMines(id) {
  const u = users[id], m = mines(id);
  if (!m.on) return [409, { error: 'off' }];
  if (u.mines && u.mines.status === 'play') return [200, m]; // начатую партию нельзя перебросить
  const bombs = new Set();
  while (bombs.size < BOMBS) bombs.add(crypto.randomInt(CELLS));
  const prize = m.prizeReady;
  if (prize) u.mday = dayKey();
  u.mines = { id: crypto.randomBytes(6).toString('hex'), prize, bombs: [...bombs], opened: [], status: 'play', win: 0 };
  dirty = true; if (prize) await save();
  return [200, mines(id)];
}
function finishMines(u, status) {
  const g = u.mines;
  g.status = status;
  g.win = status === 'won' && g.prize && g.opened.length ? STEPS[g.opened.length - 1] : 0;
  if (g.win) u.stars = (u.stars || 0) + g.win;
}
async function playMines(id, b, take) {
  const u = users[id], g = u.mines;
  if (!minesSettings().on) return [409, { error: 'off' }];
  if (!g || g.id !== b.game || g.status !== 'play') return [409, { error: 'no game' }];
  if (take) {
    if (!g.opened.length) return [409, { error: 'empty' }];
    finishMines(u, 'won');
  } else {
    if (!Number.isInteger(b.cell) || b.cell < 0 || b.cell >= CELLS || g.opened.includes(b.cell)) return [400, { error: 'bad cell' }];
    if (g.bombs.includes(b.cell)) { g.hit = b.cell; finishMines(u, 'boom'); }
    else { g.opened.push(b.cell); if (g.opened.length >= STEPS.length) finishMines(u, 'won'); } // все ступени пройдены
  }
  dirty = true; if (g.win) await save();
  return [200, { ...mines(id), hit: g.status === 'boom' ? b.cell : null }];
}
async function editMines(b) {
  for (const k of ['on', 'prize']) if (typeof b[k] === 'boolean') settings.mines = { ...settings.mines, [k]: b[k] };
  dirty = true; await save();
  return [200, minesSettings()];
}
const adminState = () => ({ ...settings, advent: adventSettings(), wheel: wheelSettings(), mines: minesSettings() });

// ====== Вывод звёзд в Telegram Stars: заявку проверяет и оплачивает владелец вручную ======
const WITHDRAW_MIN = 5000, PER_TG_STAR = 50; // 5000 звёзд = 100 Telegram Stars
const withdrawSettings = () => ({ on: true, dev: true, ...settings.withdraw }); // dev: игрок видит «в разработке», заявки копятся
const shortList = list => list.map(({ rid, amount, tg, username, status, time }) => ({ rid, amount, tg, username, status, time }));
function withdraw(id) {
  const mine = payouts.filter(r => r.id === id).reverse();
  return { on: withdrawSettings().on, dev: withdrawSettings().dev, min: WITHDRAW_MIN, rate: PER_TG_STAR, stars: users[id].stars || 0, pending: mine.some(r => r.status === 'new'), list: shortList(mine.slice(0, 10)) };
}
const tell = (chat, text) => say(chat, text).catch(e => console.error('Вывод, сообщение:', e.message)); // не дошло: заявка всё равно в админке
async function requestWithdraw(id, b) {
  const u = users[id], w = withdraw(id);
  if (!w.on) return [409, { error: 'off' }];
  if (!Number.isInteger(b.amount) || b.amount < WITHDRAW_MIN) return [400, { error: 'min' }];
  const name = typeof b.username === 'string' ? b.username.trim().replace(/^@/, '') : '';
  if (!/^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(name)) return [400, { error: 'username' }];
  if (w.pending) return [409, { error: 'pending' }];
  const tg = Math.floor(b.amount / PER_TG_STAR), amount = tg * PER_TG_STAR; // остаток меньше одной звезды не списываем
  if (amount > w.stars) return [409, { error: 'poor' }];
  u.stars -= amount; // списываем сразу, при отказе вернём
  const r = { rid: crypto.randomBytes(6).toString('hex'), id, name: shownName(u), own: u.username || '', username: name, amount, tg, status: 'new', time: Date.now() };
  payouts.push(r);
  while (payouts.length > 500) { const i = payouts.findIndex(x => x.status !== 'new'); if (i < 0) break; payouts.splice(i, 1); }
  dirty = true; await save();
  tell(OWNER_ID, '💸 Новая заявка на вывод\n' + r.name + ' (ID ' + id + ')\nОтправить: ' + tg + ' Telegram Stars на @' + name + '\nСписано: ' + amount + ' ★\nОткрой админ-панель → Выводы.');
  return [200, withdraw(id)];
}
async function adminPayouts(b) {
  for (const k of ['on', 'dev']) if (typeof b[k] === 'boolean') { settings.withdraw = { ...settings.withdraw, [k]: b[k] }; dirty = true; await save(); }
  if (b.rid !== undefined) {
    const r = payouts.find(x => x.rid === b.rid);
    if (!r || (b.action !== 'paid' && b.action !== 'reject')) return [404, { error: 'no request' }];
    if (r.status !== 'new') return [409, { error: 'done' }];
    r.status = b.action === 'paid' ? 'paid' : 'rejected';
    if (r.status === 'rejected' && users[r.id]) users[r.id].stars = (users[r.id].stars || 0) + r.amount;
    dirty = true; await save();
    tell(r.id, r.status === 'paid' ? '✅ Твоя заявка на вывод выполнена: ' + r.tg + ' Telegram Stars отправлены на @' + r.username + '.' : '❌ Заявка на вывод отклонена. ' + r.amount + ' ★ возвращены на баланс.');
  }
  const fresh = payouts.filter(r => r.status === 'new'), done = payouts.filter(r => r.status !== 'new').slice(-30).reverse();
  return [200, { ...withdrawSettings(), waiting: fresh.length, items: [...fresh, ...done].map(r => ({ ...r, stars: (users[r.id] || {}).stars || 0, banned: !!(users[r.id] || {}).banned })) }];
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
if (!SERVERLESS) ready.then(() => { checkContest(); setInterval(checkContest, Number(process.env.CHECK_MS) || 120000); });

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
  b2: 'Теперь 200 мест\nСтавь пиксели, приглашай друзей и поднимайся выше.',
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
    players: found.slice(0, 200).map(([k, u]) => ({ id: k, name: shownName(u), username: u.username || '', score: u.score, bonus: u.bonus || 0, invited: u.invited || 0, points: points(u), stars: u.stars || 0, spins: u.spins || 0, banned: !!u.banned, badges: badgesOf(k, u), online: Date.now() - (seen.get(k) || 0) < 25000, owner: k === OWNER_ID }))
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
  for (const k of ['score', 'bonus', 'stars', 'spins'])
    if (b[k] !== undefined) {
      if (!Number.isInteger(b[k]) || b[k] < 0 || b[k] > 1e9) return [400, { error: 'bad number' }];
      u[k] = b[k];
    }
  if (Array.isArray(b.badges)) {
    const bs = [...new Set(b.badges.filter(x => typeof x === 'string' && BADGES.includes(x) && x !== 'dev'))];
    if (bs.length) u.badges = bs; else delete u.badges;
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
    return [200, adminState()];
  }
  if (path === '/admin/state') return [200, adminState()];
  if (path === '/admin/advent') return editAdvent(b);
  if (path === '/admin/wheel') return editWheel(b);
  if (path === '/admin/payouts') return adminPayouts(b);
  if (path === '/admin/mines') return editMines(b);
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
  if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
    try { const page = fs.readFileSync(__dirname + '/index.html'); res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }); return res.end(page); } catch (e) { /* нет index.html — обычный ответ ниже */ }
  }
  if (req.method === 'GET' && path === '/board') return send(res, 200, board.join(''));
  if (req.method === 'GET' && path === '/contest') return send(res, 200, { checked: checked || !!contest, url: contest && contest.url, text: contest && contest.text });
  if (req.method === 'GET' && path === '/news') { const items = feed(); return send(res, 200, { items, base: base(items) }); }
  const bimg = req.method === 'GET' && /^\/bimg\/(\d{1,20})$/.exec(path);
  if (bimg) {
    const bu = users[bimg[1]], m = bu && bu.bimg && /^data:(image\/[a-z]+);base64,(.+)$/.exec(bu.bimg);
    if (!m) return send(res, 404, { error: 'not found' });
    res.writeHead(200, { 'Content-Type': m[1], 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=3600' });
    return res.end(Buffer.from(m[2], 'base64'));
  }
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
  const limit = ['/news/add', '/admin/news/add', '/admin/news/save'].includes(path) ? 750000 : path === '/profile/banner' ? 450000 : 10000; // с фото запрос больше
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
      return send(res, 200, { online: seen.size, game: settings.game, note: settings.note, stars: u.stars || 0 });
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
    if (path === '/advent') return send(res, 200, advent(id));
    if (path === '/advent/open')
      return openDay(id, b.day).then(([code, body]) => send(res, code, body)).catch(e => { console.error('Календарь:', e.message); send(res, 500, { error: 'advent' }); });
    if (path === '/wheel') return send(res, 200, wheel(id));
    if (path === '/wheel/spin')
      return spin(id, b.pay).then(([code, body]) => send(res, code, body)).catch(e => { console.error('Рулетка:', e.message); send(res, 500, { error: 'wheel' }); });
    if (path === '/mines') return send(res, 200, mines(id));
    if (path === '/mines/start' || path === '/mines/open' || path === '/mines/take')
      return (path === '/mines/start' ? startMines(id) : playMines(id, b, path === '/mines/take')).then(([code, body]) => send(res, code, body)).catch(e => { console.error('Мины:', e.message); send(res, 500, { error: 'mines' }); });
    if (path === '/withdraw') return send(res, 200, withdraw(id));
    if (path === '/withdraw/request')
      return requestWithdraw(id, b).then(([code, body]) => send(res, code, body)).catch(e => { console.error('Вывод:', e.message); send(res, 500, { error: 'withdraw' }); });
    if (path === '/profile') {
      const card = typeof b.pid === 'string' || typeof b.pid === 'number' ? playerCard(String(b.pid), id) : null;
      return card ? send(res, 200, card) : send(res, 404, { error: 'no player' });
    }
    if (path === '/friend')
      return setFriend(id, b).then(([code, body]) => send(res, code, body)).catch(e => { console.error('Друзья:', e.message); send(res, 500, { error: 'friend' }); });
    if (path === '/profile/banner')
      return setBanner(id, b).then(([code, body]) => send(res, code, body)).catch(e => { console.error('Баннер:', e.message); send(res, 500, { error: 'banner' }); });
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
if (!SERVERLESS) ready.then(() => app.listen(process.env.PORT || 3000, () => console.log('Telegyou server запущен')));
// Vercel: память между вызовами не живёт, поэтому каждый запрос читает состояние из базы и сохраняет его с проверкой версии.
// Если другой вызов успел записать раньше, запрос просто выполняется заново на свежих данных.
const { Readable } = require('stream');
let queue = Promise.resolve(), lastCheck = 0, ver = null, fresh = false;
async function loadVer() {
  fresh = false;
  const rows = await readRows();
  if (!rows.length) { fresh = true; ver = null; return; }
  const d = rows[0].data;
  if (typeof d.board !== 'string' || d.board.length !== SIZE * SIZE) throw new Error('в базе повреждённое поле');
  board = d.board.split(''); users = d.users; payouts = d.payouts || []; contest = d.contest || null;
  closedAt = d.closedAt || 0; support = d.support || support; news = d.news || [];
  posts = d.posts || []; stats = d.stats || {}; settings = d.settings || settings; edits = d.edits || {}; wallet = d.wallet || {}; groups = d.groups || {}; joins = d.joins || {};
  ver = d.ver == null ? null : d.ver;
}
async function saveVer() { // true, если запись прошла; false, если базу уже изменили
  const next = (ver || 0) + 1;
  const data = { board: board.join(''), users, payouts, contest, closedAt, support, news, posts, stats, settings, edits, wallet, groups, joins, ver: next };
  if (pool) {
    const r = await pool.query(fresh ? 'insert into telegyou_state (id, data) values (1, $1) on conflict (id) do nothing' : "update telegyou_state set data = $1, updated_at = now() where id = 1 and coalesce(data->>'ver','') = $2", fresh ? [JSON.stringify(data)] : [JSON.stringify(data), ver == null ? '' : String(ver)]);
    return r.rowCount === 1;
  }
  if (fresh) {
    const r = await db('?on_conflict=id&columns=id', { method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=representation' }, body: JSON.stringify({ id: 1, data, updated_at: new Date().toISOString() }) });
    return (await r.json()).length === 1;
  }
  const r = await db('?id=eq.1&data->>ver=' + (ver == null ? 'is.null' : 'eq.' + ver), { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify({ data, updated_at: new Date().toISOString() }) });
  return (await r.json()).length === 1;
}
function readBody(req) {
  return new Promise((ok, no) => {
    const parts = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > 800000) { req.destroy(); no(new Error('большой запрос')); } else parts.push(c); });
    req.on('end', () => ok(Buffer.concat(parts)));
    req.on('error', no);
  });
}
function handle(req, res) {
  const run = async () => {
    await ready;
    if (!pool && !DB_URL) throw new Error('нет базы: задай SUPABASE_URL и SUPABASE_KEY');
    const body = await readBody(req);
    for (let attempt = 0; attempt < 8; attempt++) {
      await loadVer();
      if (Date.now() - lastCheck > (Number(process.env.CHECK_MS) || 120000)) {
        lastCheck = Date.now();
        await Promise.race([checkContest(), new Promise(ok => setTimeout(ok, 5000))]);
      }
      const fake = Readable.from(body.length ? [body] : []);
      fake.method = req.method; fake.url = req.url; fake.headers = req.headers;
      const cap = { status: 200, headers: {}, chunks: [] };
      const out = new Promise(ok => {
        cap.writeHead = (c, h) => { cap.status = c; Object.assign(cap.headers, h || {}); return cap; };
        cap.setHeader = (k, v) => { cap.headers[k] = v; };
        cap.write = c => { cap.chunks.push(Buffer.from(c)); return true; };
        cap.end = c => { if (c) cap.chunks.push(Buffer.from(c)); ok(); };
        cap.on = () => cap; cap.once = () => cap; cap.removeListener = () => cap; cap.emit = () => false;
        Object.defineProperty(cap, 'headersSent', { get: () => false });
        cap.destroy = () => ok();
      });
      app.emit('request', fake, cap);
      await out;
      await new Promise(ok => setTimeout(ok, 30)); // обработчики успевают дописать состояние
      if (dirty) {
        dirty = false;
        if (!(await saveVer())) continue; // базу изменили раньше: повторяем на свежих данных
      }
      res.writeHead(cap.status, cap.headers); res.end(Buffer.concat(cap.chunks));
      return;
    }
    send(res, 503, { error: 'busy' });
  };
  const p = queue.then(run, run).catch(e => { console.error('Vercel:', e.message); if (!res.headersSent) send(res, 500, { error: 'server' }); });
  queue = p;
  return p;
}
module.exports = handle;
