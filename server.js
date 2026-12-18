// Сервер Telegyou: поле, пиксели, онлайн и рейтинг топ-100. Нужен только Node 18+.
// ADVENT_OFFSET (часовой пояс календаря, по умолчанию 4).
// Переменные окружения: BOT_TOKEN (обязательно), DATABASE_URL (или SUPABASE_URL и SUPABASE_KEY), SUPPORT_BOT, PORT, OWNER_ID, DATA_FILE, ADMIN_CODE (пароль админ-панели),
// GROUP_BOT=1 (бот в группах раздаёт бонусную валюту), BOT_ADMIN_CODE (пароль админ-панели в боте).
const http = require('http'), crypto = require('crypto'), zlib = require('zlib'), fs = require('fs'), banner = require('./banner');

const SIZE = 500, COLORS = 36, TOP = 400;
let MAX_CHARGES = 10, REGEN_MS = 60000; // меняются из админ-панели (Coder → Экономика)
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
  pool = new Pool({ connectionString: PG_URL, max: 2, connectionTimeoutMillis: 15000, query_timeout: 58000, ...(outside ? { ssl: true } : {}) });
  pool.on('error', e => console.error('База:', e.message));
}
const DB_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, ''), DB_KEY = process.env.SUPABASE_KEY || '';
const bigMs = str => Math.min(58000, 15000 + Math.round(String(str).length / 1e6 * 9000)); // большая запись — дольше ждём базу
async function db(query, options = {}) {
  const headers = { apikey: DB_KEY, 'Content-Type': 'application/json', ...options.headers };
  if (DB_KEY.startsWith('eyJ')) headers.Authorization = 'Bearer ' + DB_KEY; // старый формат ключа
  const r = await fetch(DB_URL + '/rest/v1/telegyou_state' + query, { ...options, headers, signal: AbortSignal.timeout(options.timeout || 15000) });
  if (!r.ok) throw new Error('Supabase ' + r.status + ': ' + (await r.text()).slice(0, 200));
  return r;
}
async function readRows() {
  if (!pool) return (await db('?id=eq.1&select=data')).json();
  // таблица создаётся сама, другие таблицы в базе сервер не трогает
  await pool.query('create table if not exists telegyou_state (id int primary key, data jsonb not null, updated_at timestamptz not null default now())');
  return (await pool.query('select data from telegyou_state where id = 1')).rows;
}
const BUILD = '2.0.' + (fs.existsSync(__dirname + '/index.html') ? Math.round(fs.statSync(__dirname + '/index.html').size / 97) : 0); // метка сборки (меняется с каждым новым index.html)
const LOADINFO = { from: 'none', at: 0, err: '' };
// какой ключ Supabase: нужен секретный (service_role / sb_secret). С публичным (anon / publishable) база отдаёт пустоту
const KEY_ROLE = (() => { if (!DB_KEY) return pool ? 'postgres' : 'нет ключа'; if (/^sb_secret_/.test(DB_KEY)) return 'service (верный)'; if (/^sb_publishable_/.test(DB_KEY)) return 'publishable (НЕ ТОТ — нужен secret)';
  try { const r = JSON.parse(Buffer.from(DB_KEY.split('.')[1], 'base64').toString()).role; return r === 'service_role' ? 'service_role (верный)' : r + ' (НЕ ТОТ — нужен service_role)'; } catch { return 'неизвестный'; } })();
if (/НЕ ТОТ/.test(KEY_ROLE)) console.error('ВНИМАНИЕ: SUPABASE_KEY — публичный ключ. С ним сервер не видит игроков. Поставь service_role / secret ключ.');
async function load() {
  if (!pool && !DB_URL) { LOADINFO.from = 'file'; return; }
  const rows = await readRows();
  LOADINFO.at = Date.now();
  if (!rows.length) { LOADINFO.from = 'empty'; dirty = true; return; } // пустая база: запишем то, что есть
  LOADINFO.from = 'base';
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
      // защита от обнуления: если при запуске база показалась пустой, перед первой записью проверяем ещё раз.
      // Если там уже есть игроки — не перезаписываем их пустыми данными
      if (LOADINFO.from === 'empty' && (pool || DB_URL)) {
        const again = await readRows().catch(() => null);
        if (!again || again.length) { dirty = true; console.error('СТОП: в базе есть данные, но при запуске их не удалось прочитать. Не записываю, чтобы не стереть игроков. Проверь SUPABASE_KEY (нужен service_role) и перезапусти сервер.'); return; }
        LOADINFO.from = 'new';
      }
      if (pool) await pool.query('insert into telegyou_state (id, data) values (1, $1) on conflict (id) do update set data = excluded.data, updated_at = now()', [JSON.stringify(data)]);
      else if (DB_URL) { const body = JSON.stringify({ id: 1, data, updated_at: new Date().toISOString() }); await db('?on_conflict=id', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body, timeout: bigMs(body) }); }
      else { fs.writeFileSync(DATA_FILE + '.tmp', JSON.stringify(data)); fs.renameSync(DATA_FILE + '.tmp', DATA_FILE); }
    } catch (e) { dirty = true; console.error('Не удалось сохранить:', e.message); }
  })().finally(() => { saving = null; });
  return saving;
}
if (!SERVERLESS) ready.then(() => {
  setTimeout(() => { if (settings.cast) castRun().catch(() => {}); }, 3000); // недоделанная рассылка продолжится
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

// ====== Уведомления в бота: обо всех важных событиях. Игрок может их выключить (/notify/settings) ======
const LOGIN_GAP = 30 * 60000; // «вход» — если игрока не было больше 30 минут
// Виды уведомлений, которые игрок может выключать по отдельности в профиле (Настройки → Уведомления)
const NOTE_CATS = ['login', 'game', 'market', 'club'];
const noteCat = text => /^👋/.test(text) ? 'login' : /клуб/i.test(text) ? 'club' : /^(🎁 Покупка|🗑 Подарок)/.test(text) ? 'market' : 'game';
function noteView(u) { const m = u.nmute || {}; return { notify: !u.notifyOff, quiet: !!u.nquiet, cats: Object.fromEntries(NOTE_CATS.map(c => [c, !m[c]])) }; }
// кнопка «Войти в игру» под сообщениями бота: открывает мини-апп прямо в чате
const appUrl = () => (process.env.APP_URL || settings.appUrl || '').replace(/\/+$/, '');
function playKb(urlOnly) {
  const u = appUrl();
  if (u && !urlOnly) return { inline_keyboard: [[{ text: '🎮 Войти в игру', web_app: { url: u + '/' } }]] };
  return botName ? { inline_keyboard: [[{ text: '🎮 Войти в игру', url: 'https://t.me/' + botName + '?startapp' }]] } : undefined;
}
async function sayPlay(id, text, opts) { // если Telegram не принял web_app-кнопку — шлём со ссылкой на мини-апп
  try { return await say(id, text, { ...opts, reply_markup: playKb() }); }
  catch (e) { if (/button|web_app|keyboard|markup/i.test(e.message || '')) return say(id, text, { ...opts, reply_markup: playKb(true) }); throw e; }
}
function notify(id, text, silent) {
  const u = users[id]; if (!u || u.notifyOff) return;
  if (u.nmute && u.nmute[noteCat(text)]) return;
  sayPlay(id, text, { parse_mode: 'HTML', disable_web_page_preview: true, disable_notification: !!silent || !!u.nquiet }).catch(() => {}); // если бот не запущен у игрока — молча пропускаем
}
// ===== Анимированный баннер в личку бота, когда игроку что-то выпало =====
// mp4 из папки anim/ загружается в Telegram один раз, дальше шлётся по file_id
const ANIM_DIR = __dirname + '/anim';
// на Vercel баннеры отправляются только после удачного сохранения (иначе при повторе запроса пришли бы дважды)
const ANIM_LATER = [];
async function winAnim(id, key, text, silent) {
  if (process.env.VERCEL && !winAnim.now) { ANIM_LATER.push([id, key, text, silent]); return; }
  const u = users[id]; if (!u || u.notifyOff) return;
  if (u.nmute && u.nmute[noteCat(text)]) return;
  const ids = settings.animIds || (settings.animIds = {}), file = ANIM_DIR + '/' + key + '.mp4';
  const extra = { caption: text, parse_mode: 'HTML', disable_notification: !!silent || !!u.nquiet };
  const kb = playKb(); if (kb) extra.reply_markup = kb;
  try {
    if (ids[key]) {
      const r = await (await fetch(TG_API + 'sendAnimation', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: id, animation: ids[key], ...extra }), signal: AbortSignal.timeout(20000) })).json();
      if (r.ok) return;
      if (/button|web_app|keyboard|markup/i.test(r.description || '') && appUrl()) { extra.reply_markup = playKb(true); const r2 = await (await fetch(TG_API + 'sendAnimation', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: id, animation: ids[key], ...extra }), signal: AbortSignal.timeout(20000) })).json(); if (r2.ok) return; }
      if (!/file|wrong|identifier/i.test(r.description || '')) throw new Error(r.description); delete ids[key];
    }
    if (!fs.existsSync(file)) throw new Error('нет файла ' + key);
    const form = new FormData();
    form.append('chat_id', id); for (const [k, v] of Object.entries(extra)) form.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
    form.append('animation', new Blob([fs.readFileSync(file)], { type: 'video/mp4' }), key + '.mp4');
    const r = await (await fetch(TG_API + 'sendAnimation', { method: 'POST', body: form, signal: AbortSignal.timeout(40000) })).json();
    if (!r.ok) throw new Error(r.description);
    const a = r.result.animation || r.result.document || r.result.video; if (a && a.file_id) { ids[key] = a.file_id; dirty = true; }
  } catch (e) { if (!/blocked|chat not found|deactivated/i.test(e.message || '')) console.error('Баннер-приз:', e.message); notify(id, text, silent); }
}
const BOX_ANIM = { '100 ★': 'box_100', '500 ★': 'box_500', '1 000 ★': 'box_1000', '5 000 ★': 'box_5000', '15 000 ★': 'box_15000', 'Коллекционный подарок': 'box_gift', '3 крутки': 'box_spins', '+50 пикселей': 'box_pixels', '+100 очков': 'box_points' };
function loginNote(id, u) {
  const time = new Date(Date.now() + ADVENT_OFFSET).toISOString().slice(11, 16);
  const tips = [];
  try { if (wheel(id).free) tips.push('🎰 бесплатная крутка рулетки'); } catch {}
  try { const a = advent(id); if (a.season && a.days.some(d => d.state === 'today')) tips.push('🎄 окошко адвента'); } catch {}
  winAnim(id, 'login', '👋 <b>' + html(shownName(u)) + '</b>, вход в Telegyou в ' + time + '.' + (tips.length ? '\nТебя ждут: ' + tips.join(', ') + '.' : '') + '\n\nЕсли это был не ты — напиши в поддержку.', true).catch(() => {});
}

// ====== Эмодзи на поле за звёзды: 10 наклеек, не чаще одной в минуту ======
// 10 мем-стикеров: [название, цена]. На поле одновременно не больше 10, каждый живёт час
const STICKERS = [['Кот в шоке', 15], ['Ржака', 20], ['Фейспалм', 25], ['Ору', 35], ['GG', 50], ['ЛОЛ', 15], ['Красавчик', 20], ['Хомяк грустит', 25], ['Лайк', 35], ['Огонь', 50]];
let STICKER_CD = 60000; const STICKER_MAX = 10, STICKER_TTL = 3600000;
const stickerList = () => {
  const l = settings.stickers || (settings.stickers = []), old = Date.now() - STICKER_TTL;
  if (l.some(s => s.t < old)) { settings.stickers = l.filter(s => s.t >= old); dirty = true; }
  return settings.stickers;
};
const stickersView = id => ({ list: stickerList(), max: STICKER_MAX, ttl: STICKER_TTL, prices: STICKERS.map(([e, p]) => ({ e, p })), next: Math.max(0, (users[id].stk || 0) + STICKER_CD - Date.now()), stars: users[id].stars || 0 });
async function placeSticker(id, b) {
  const u = users[id], now = Date.now(), i = Number(b.i), inside = v => Number.isInteger(v) && v >= 0 && v < SIZE;
  if (!settings.game && id !== OWNER_ID) return [503, { error: 'game off' }];
  if (!inside(b.x) || !inside(b.y) || !Number.isInteger(i) || i < 0 || i >= STICKERS.length) return [400, { error: 'bad sticker' }];
  if (now - (u.stk || 0) < STICKER_CD) return [429, { error: 'cooldown', next: (u.stk || 0) + STICKER_CD - now }];
  const price = STICKERS[i][1], list = stickerList();
  if (list.length >= STICKER_MAX) return [409, { error: 'full', free: Math.max(0, Math.min(...list.map(s => s.t)) + STICKER_TTL - now) }];
  if ((u.stars || 0) < price) return [409, { error: 'poor' }];
  u.stars -= price; u.stk = now;
  list.push({ x: b.x, y: b.y, i, by: id, t: now });
  dirty = true; await save();
  winAnim(id, 'sticker', '🖼 Стикер «' + html(STICKERS[i][0]) + '» на поле (' + b.x + ', ' + b.y + ') за ' + price + ' ★. Провисит час, следующий — через минуту.', true).catch(() => {});
  return [200, stickersView(id)];
}


// ===== Бэкапы данных игроков: 5 копий в той же таблице (номера -1…-5), копия «до восстановления» — номер -9 =====
const BK_SLOTS = 5, BK_AUTO = 24 * 3600000;
const bkList = () => settings.backups || (settings.backups = []);
function snapshot() { return { board: board.join(''), users, payouts, contest, closedAt, support, news, posts, stats, settings, edits, wallet, groups, joins }; }
async function putRow(id, data) {
  try { return await putRow1(id, data); } catch (e) { console.error('Бэкап, повтор:', e.message); await new Promise(r => setTimeout(r, 800)); return putRow1(id, data); }
}
async function putRow1(id, data) {
  if (pool) await pool.query('insert into telegyou_state (id, data) values ($1, $2) on conflict (id) do update set data = excluded.data, updated_at = now()', [id, JSON.stringify(data)]);
  else if (DB_URL) { const body = JSON.stringify({ id, data, updated_at: new Date().toISOString() }); await db('?on_conflict=id', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body, timeout: bigMs(body) }); }
  else fs.writeFileSync(DATA_FILE + '.backup' + id, JSON.stringify(data));
}
async function getRow(id) {
  if (pool) { const r = (await pool.query('select data from telegyou_state where id = $1', [id])).rows[0]; return r ? r.data : null; }
  if (DB_URL) { const r = (await (await db('?id=eq.' + id + '&select=data', { timeout: 58000 })).json())[0]; return r ? r.data : null; }
  const f = DATA_FILE + '.backup' + id; return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
}
function bkSummary() { const all = Object.values(users); return { users: all.length, stars: all.reduce((a, u) => a + (Number(u.stars) || 0), 0), gifts: all.reduce((a, u) => a + (u.gifts || []).length, 0) }; }
const bkView = () => ({ list: bkList().slice().sort((a, b) => b.at - a.at), slots: BK_SLOTS, auto: BK_AUTO, last: Math.max(0, ...bkList().map(b => b.at)) });
async function makeBackup(note, by) {
  const list = bkList(), used = new Set(list.map(b => b.slot));
  let slot = -1; for (let k = 1; k <= BK_SLOTS; k++) if (!used.has(-k)) { slot = -k; break; }
  if (used.size >= BK_SLOTS) { const old = list.filter(b => b.slot !== -9).sort((a, b) => a.at - b.at)[0]; slot = old.slot; list.splice(list.indexOf(old), 1); }
  const meta = { slot, at: Date.now(), note: String(note || '').slice(0, 80), by: by || 'auto', ...bkSummary() };
  list.push(meta); await putRow(slot, { ...snapshot(), backupMeta: meta }); dirty = true; await save();
  return meta;
}
async function restoreBackup(slot) {
  const d = await getRow(slot);
  if (!d || typeof d.board !== 'string' || d.board.length !== SIZE * SIZE || !d.users) return [404, { error: 'no backup' }];
  await applyBackup(d);
  return [200, { ok: true, restored: slot, ...bkView() }];
}
async function applyBackup(d) { // копия 🛟 текущих данных, затем замена
  const keep = bkList().filter(b => b.slot !== -9 && b.slot !== -8), safety = { slot: -9, at: Date.now(), note: 'Копия перед восстановлением', by: 'auto', ...bkSummary() };
  try { await putRow(-9, { ...snapshot(), backupMeta: safety }); }
  catch (e) { throw new Error('копия 🛟 не записалась (' + String(e.message).slice(0, 90) + ') — ничего не заменено'); }
  board = d.board.split(''); users = d.users; payouts = d.payouts || []; contest = d.contest || null; closedAt = d.closedAt || 0; support = d.support || support; news = d.news || [];
  posts = d.posts || []; stats = d.stats || {}; settings = d.settings || settings; edits = d.edits || {}; wallet = d.wallet || {}; groups = d.groups || {}; joins = d.joins || {};
  settings.backups = keep.concat([safety]); applyCfg(); dirty = true; await save();
}
// бэкап файлом владельцу в бота
async function sendBackupData(d, caption, name) {
  const form = new FormData();
  form.append('chat_id', OWNER_ID); form.append('caption', caption.slice(0, 1000));
  form.append('document', new Blob([Buffer.from(JSON.stringify(d), 'utf8')], { type: 'application/json' }), name);
  const r = await (await fetch(TG_API + 'sendDocument', { method: 'POST', body: form, signal: AbortSignal.timeout(90000) })).json();
  if (!r.ok) throw new Error('sendDocument: ' + r.description);
}
async function bkSend(slot) {
  const d = slot === 'now' ? snapshot() : await getRow(slot);
  if (!d) return [404, { error: 'no backup' }];
  const m = d.backupMeta || { at: Date.now(), note: 'Текущие данные', ...bkSummary() }, day = new Date(m.at + 5 * 3600000).toISOString().slice(0, 16).replace('T', ' ');
  await sendBackupData(d, '💾 Бэкап Telegyou · ' + day + (m.note ? ' · ' + m.note : '') + '\n👥 игроков: ' + Object.keys(d.users || {}).length + '\n\nЗагрузить обратно: Coder → Бэкапы → «Загрузить свой бэкап».', 'telegyou-backup-' + day.replace(/[ :]/g, '-') + '.json');
  return [200, { ok: true }];
}
// свой бэкап из файла: проверка, копия 🛟 текущих данных, затем замена (файл можно прислать сжатым gzip)
async function bkUpload(b) {
  if (b.confirm !== true) return [400, { error: 'confirm' }];
  let d = b.data;
  if (typeof b.gz === 'string') { try { d = JSON.parse(zlib.gunzipSync(Buffer.from(b.gz, 'base64')).toString('utf8')); } catch (e) { return [400, { error: 'bad file' }]; } }
  if (!d || typeof d !== 'object' || typeof d.board !== 'string' || d.board.length !== SIZE * SIZE || !/^[0-9a-z]+$/.test(d.board) || !d.users || typeof d.users !== 'object' || Array.isArray(d.users)) return [400, { error: 'bad file' }];
  const n = Object.keys(d.users).length;
  if (!n) return [400, { error: 'no users' }];
  const clean = {}; for (const k of ['board', 'users', 'payouts', 'contest', 'closedAt', 'support', 'news', 'posts', 'stats', 'settings', 'edits', 'wallet', 'groups', 'joins']) if (d[k] !== undefined) clean[k] = d[k];
  if (clean.settings && typeof clean.settings === 'object') { delete clean.settings.cast; }
  await applyBackup(clean);
  const saved = SERVERLESS ? true : !dirty;
  notify(OWNER_ID, '📥 Загружен бэкап из файла: ' + n + ' игроков. Прежние данные сохранены в копию 🛟.' + (saved ? '' : ' База пока не приняла запись — сервер повторит сам.'));
  return [200, { ok: true, users: n, saved, ...bkView() }];
}
// ===== Реф-ссылки владельца: кто пришёл по ссылке =====
const srcLinks = () => settings.srcLinks || (settings.srcLinks = []);
function refLink(param) { return botName ? 'https://t.me/' + botName + '?startapp=' + param : ''; }
function refPeople(match) {
  const day = Date.now() - 24 * 3600000, list = Object.entries(users).filter(([, u]) => match(u)).sort((a, b) => (b[1].joined || 0) - (a[1].joined || 0));
  return { total: list.length, today: list.filter(([, u]) => (u.joined || 0) > day).length, active: list.filter(([, u]) => (u.score || 0) > 0).length,
    list: list.slice(0, 200).map(([k, u]) => ({ id: k, name: shownName(u), username: u.username || '', joined: u.joined || 0, score: u.score || 0, stars: u.stars || 0, last: u.lastIn || 0, banned: !!u.banned })) };
}
function refsView(tag) {
  const own = refPeople(u => u.ref === OWNER_ID);
  const srcs = srcLinks().map(x => { const p = refPeople(u => u.src === x.tag); return { tag: x.tag, label: x.label, at: x.at, link: refLink('src_' + x.tag), total: p.total, today: p.today }; });
  const out = { bot: botName || '', link: refLink('ref_' + OWNER_ID), own: { total: own.total, today: own.today, active: own.active }, srcs, all: Object.keys(users).length };
  out.view = tag && tag !== 'own' ? { tag, ...refPeople(u => u.src === tag) } : { tag: 'own', ...own };
  return out;
}
async function refSrc(b) {
  const list = srcLinks();
  if (b.del) { const i = list.findIndex(x => x.tag === b.del); if (i >= 0) list.splice(i, 1); dirty = true; await save(); return [200, refsView()]; }
  const label = String(b.label || '').replace(/[<>]/g, '').trim().slice(0, 40); if (!label) return [400, { error: 'label' }];
  if (list.length >= 30) return [409, { error: 'too many' }];
  let tag = String(b.tag || label).toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 20);
  if (!tag) tag = 'l' + Date.now().toString(36); if (list.some(x => x.tag === tag)) tag = (tag + '_' + Date.now().toString(36)).slice(0, 24);
  list.push({ tag, label, at: Date.now() }); dirty = true; await save();
  return [200, refsView(tag)];
}

async function autoBackup() { if (Date.now() - (bkView().last || 0) > BK_AUTO) await makeBackup('Авто: раз в сутки', 'auto'); }

// ====== Тапалка «Хомик»: 🐹 — очки только для рейтинга, потратить их нельзя ======
const TAP = { per: 25, max: 2500, regen: 15, rate: 15 }; // за тап, макс. энергия, энергия в секунду, тапов в секунду максимум
function tapEnergy(u, now) { return Math.min(TAP.max, (u.en === undefined ? TAP.max : u.en) + ((now - (u.ent || now)) / 1000) * TAP.regen); }
function tapTop(id) {
  const list = Object.entries(users).filter(([, x]) => (x.ham || 0) > 0 && !x.banned).sort((a, b) => b[1].ham - a[1].ham);
  const rank = list.findIndex(([k]) => k === id) + 1;
  return { rank: rank || null, top: list.slice(0, 100).map(([k, x], i) => ({ id: k, place: i + 1, name: shownName(x), photo: photoOf(k, x), ham: x.ham, me: k === id })) };
}
function tapView(id) { const u = users[id], now = Date.now(); return { ham: u.ham || 0, energy: Math.floor(tapEnergy(u, now)), ...TAP, ...tapTop(id) }; }


// ===== Ивенты: запускаются в Coder → Ивенты, действуют на сервере, пока идут =====
const EVENTS = {
  px2: { t: 'Двойные пиксели', e: '⚡', d: 'Заряды восстанавливаются в 2 раза быстрее' },
  box: { t: 'Счастливый бокс', e: '🍀', d: 'Без «пусто», крупные призы — в 2 раза чаще' },
  ham2: { t: 'Хомик ×2', e: '🐹', d: 'За каждый тап в 2 раза больше хомков' },
  stk: { t: 'Эмодзи за полцены', e: '😺', d: 'Все эмодзи на поле со скидкой 50%' },
};
const evList = () => settings.events || (settings.events = []);
const evOn = type => { const now = Date.now(); return evList().some(e => e.type === type && e.start <= now && now < e.end); };
function eventsView() {
  const now = Date.now(), map = e => ({ id: e.id, type: e.type, ...EVENTS[e.type], start: e.start, end: e.end });
  return { now, active: evList().filter(e => e.start <= now && now < e.end && EVENTS[e.type]).map(map), soon: evList().filter(e => e.start > now && EVENTS[e.type]).sort((a, b) => a.start - b.start).slice(0, 5).map(map) };
}
async function eventStart(b) {
  const def = EVENTS[b.type], min = Number(b.minutes), after = Number(b.startIn || 0);
  if (!def) return [400, { error: 'type' }];
  if (!Number.isInteger(min) || min < 5 || min > 10080) return [400, { error: 'minutes' }];
  if (!Number.isInteger(after) || after < 0 || after > 10080) return [400, { error: 'startIn' }];
  const start = Date.now() + after * 60000, end = start + min * 60000, list = evList();
  if (list.some(e => e.type === b.type && e.start < end && start < e.end)) return [409, { error: 'overlap' }];
  list.push({ id: (settings.eventN = (settings.eventN || 0) + 1), type: b.type, start, end });
  const fresh = list.filter(e => e.end > Date.now() - 7 * 86400000); settings.events = fresh.slice(-50); dirty = true; await save(); applyCfg();
  if (b.announce === true) {
    const hm = t => new Date(t).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: process.env.TZ || 'Asia/Almaty' });
    const dur = min >= 60 ? (min % 60 ? Math.floor(min / 60) + ' ч ' + (min % 60) + ' мин' : (min / 60) + ' ч') : min + ' мин';
    const text = after ? `${def.e} Скоро ивент «${def.t}»!\n${def.d}.\nНачало в ${hm(start)}, продлится ${dur}. Не пропусти 🔥` : `${def.e} Ивент «${def.t}» начался!\n${def.d}.\nДлится ${dur} — заходи прямо сейчас 🔥`;
    broadcast({ text, confirm: true }).catch(() => {});
  }
  return [200, eventsView()];
}
async function eventStop(b) {
  const e = evList().find(x => x.id === Number(b.id)); if (!e) return [404, { error: 'not found' }];
  if (e.start > Date.now()) settings.events = evList().filter(x => x !== e); else e.end = Date.now();
  dirty = true; await save(); applyCfg(); return [200, eventsView()];
}

// ===== Техподдержка: игрок пишет обращение, оно попадает в админ-панель (Coder → Поддержка) =====
const SUP_TOPICS = ['Звёзды и покупки', 'Ошибка в игре', 'Подарки и рынок', 'Жалоба на игрока', 'Предложение', 'Другое'];
const SUP_STATUS = ['new', 'work', 'answered', 'closed'];
const tickets = () => settings.tickets || (settings.tickets = []);
const supText = v => String(v || '').replace(/\s+$/g, '').slice(0, 1000);
function supView(t, admin) {
  const u = users[t.uid] || {};
  return { id: t.id, topic: t.topic, status: t.status, t: t.t, upd: t.upd, msgs: t.msgs, via: t.via || '', unread: admin ? !!t.ua : !!t.uu,
    ...(admin ? { uid: t.uid, name: shownName(u), username: u.username || '', stars: u.stars || 0 } : {}) };
}
function supList(id) { return { topics: SUP_TOPICS, list: tickets().filter(t => t.uid === id).sort((a, b) => b.upd - a.upd).slice(0, 30).map(t => supView(t)) }; }
const supUnread = id => tickets().filter(t => t.uid === id && t.uu).length;
async function supNew(id, b) {
  const u = users[id], text = supText(b.text), now = Date.now();
  if (!SUP_TOPICS.includes(b.topic)) return [400, { error: 'topic' }];
  if (text.trim().length < 5) return [400, { error: 'short' }];
  if (now - (u.supT || 0) < 60000) return [429, { error: 'cooldown', next: (u.supT || 0) + 60000 - now }];
  if (tickets().filter(t => t.uid === id && t.status !== 'closed').length >= 3) return [409, { error: 'too many' }];
  const list = tickets(), tk = { id: (settings.ticketN = (settings.ticketN || 0) + 1), uid: id, topic: b.topic, status: 'new', t: now, upd: now, ua: true, msgs: [{ from: 'user', text, t: now }], ...(b.via === 'ai' ? { via: 'ai' } : {}) };
  list.push(tk); if (list.length > 2000) list.splice(0, list.length - 2000);
  u.supT = now; dirty = true; await save();
  say(OWNER_ID, `🛟 Новое обращение №${tk.id} · ${tk.topic}\nОт: ${shownName(u)}${u.username ? ' @' + u.username : ''} (ID ${id})\n\n${text.slice(0, 600)}\n\nОтветить: Coder → Поддержка`).catch(() => {});
  return [200, { ok: true, id: tk.id, ...supList(id) }];
}
async function supUser(id, b, act) {
  const tk = tickets().find(t => t.id === Number(b.id) && t.uid === id);
  if (!tk) return [404, { error: 'not found' }];
  if (act === 'read') { if (tk.uu) { tk.uu = false; dirty = true; } return [200, { ticket: supView(tk) }]; }
  if (act === 'close') { tk.status = 'closed'; tk.upd = Date.now(); tk.uu = false; dirty = true; await save(); return [200, { ticket: supView(tk), ...supList(id) }]; }
  const text = supText(b.text); if (text.trim().length < 1) return [400, { error: 'short' }];
  if (tk.msgs.length >= 60) return [409, { error: 'long thread' }];
  tk.msgs.push({ from: 'user', text, t: Date.now() }); tk.status = 'new'; tk.upd = Date.now(); tk.ua = true; dirty = true; await save();
  say(OWNER_ID, `🛟 Обращение №${tk.id}: игрок дописал\n\n${text.slice(0, 600)}`).catch(() => {});
  return [200, { ticket: supView(tk) }];
}
function supAdminList(b) {
  const f = b.filter || 'open', all = tickets();
  const list = all.filter(t => f === 'all' ? true : f === 'closed' ? t.status === 'closed' : t.status !== 'closed')
    .sort((a, b2) => (b2.ua - a.ua) || (b2.upd - a.upd)).slice(0, 100).map(t => supView(t, true));
  return { list, counts: { new: all.filter(t => t.status === 'new').length, work: all.filter(t => t.status === 'work').length, open: all.filter(t => t.status !== 'closed').length, all: all.length } };
}
async function supAdmin(b, act) {
  const tk = tickets().find(t => t.id === Number(b.id));
  if (!tk) return [404, { error: 'not found' }];
  if (act === 'open') { if (tk.ua) { tk.ua = false; dirty = true; } return [200, { ticket: supView(tk, true) }]; }
  if (act === 'status') { if (!SUP_STATUS.includes(b.status)) return [400, { error: 'status' }]; tk.status = b.status; tk.upd = Date.now(); dirty = true; await save();
    if (b.status === 'closed') notify(tk.uid, `🛟 Обращение №${tk.id} закрыто. Если вопрос остался — напиши в поддержку ещё раз.`, true);
    return [200, { ticket: supView(tk, true) }]; }
  const text = supText(b.text); if (text.trim().length < 1) return [400, { error: 'short' }];
  tk.msgs.push({ from: 'admin', text, t: Date.now() }); tk.status = 'answered'; tk.upd = Date.now(); tk.uu = true; tk.ua = false; dirty = true; await save();
  winAnim(tk.uid, 'support', `🛟 Поддержка ответила на обращение №${tk.id}:\n\n${html(text.slice(0, 800))}\n\nОткрой приложение → Поддержка, чтобы ответить.`).catch(() => {});
  return [200, { ticket: supView(tk, true) }];
}

// ===== Обмен хомков на звёзды =====
// Хомки приходят только из энергии: максимум TAP.regen в секунду (~54 000 в час непрерывного тапания).
// Курс 1 000 🐹 = 1 ★ и лимит 100 ★ в день дают приятный бонус, но не больше половины крутки рулетки в день.
const HAMX = { rate: 1000, day: 100 };
function hamxView(id) {
  const u = users[id], d = dayKey(), used = u.hx && u.hx.d === d ? u.hx.n : 0;
  return { ham: u.ham || 0, stars: u.stars || 0, rate: HAMX.rate, limit: HAMX.day, left: Math.max(0, HAMX.day - used), max: Math.max(0, Math.min(HAMX.day - used, Math.floor((u.ham || 0) / HAMX.rate))) };
}
async function hamExchange(id, b) {
  const u = users[id], n = b.stars;
  if (!Number.isInteger(n) || n < 1) return [400, { error: 'bad amount' }];
  const v = hamxView(id);
  if (n > v.left) return [409, { error: 'limit', ...v }];
  const cost = n * HAMX.rate;
  if ((u.ham || 0) < cost) return [409, { error: 'poor', need: cost, ...v }];
  const d = dayKey();
  u.ham -= cost; u.stars = (u.stars || 0) + n; u.hx = { d, n: (u.hx && u.hx.d === d ? u.hx.n : 0) + n }; dirty = true; await save();
  if (n >= 50) winAnim(id, 'ham_exchange', `🐹→⭐ <b>Обмен хомков</b>: −${cost} хомков, +${n} ★. Звёзды уже на балансе.`, true).catch(() => {});
  return [200, { ok: true, got: n, spent: cost, ...hamxView(id) }];
}
function doTap(id, b) {
  const u = users[id], now = Date.now(), want = Number(b.n);
  if (!Number.isInteger(want) || want < 1 || want > 200) return [400, { error: 'bad taps' }];
  const since = Math.max(0.2, (now - (u.tapT || now - 1000)) / 1000), allowed = Math.ceil(since * TAP.rate) + 12; // защита от автокликера (запас на быстрые тапы двумя пальцами)
  let e = tapEnergy(u, now), n = Math.min(want, allowed, Math.floor(e / TAP.per));
  const before = tapTop(id).rank;
  u.ham = (u.ham || 0) + n * TAP.per; u.en = e - n * TAP.per; u.ent = now; u.tapT = now; dirty = true;
  const v = tapView(id);
  if (n && v.rank && v.rank <= 20 && (!before || v.rank < before) && now - (u.tapNote || 0) > 10 * 60000) { u.tapNote = now; winAnim(id, 'ham_top', '🐹 Ты поднялся на <b>#' + v.rank + '</b> в топе тапперов Хомика!', true).catch(() => {}); }
  return [200, { ...v, got: n * TAP.per }];
}

function profile(tg) {
  const id = String(tg.id);
  let u = users[id];
  if (!u) {
    u = users[id] = { score: 0, invited: 0, n: MAX_CHARGES, t: 0, joined: Date.now() };
    // пригласивший запоминается только у нового пользователя
    const pr = settings.pendRef || {}, sp = tg.start_param || (pr[id] && Date.now() - pr[id].t < 30 * 86400000 ? pr[id].p : '');
    if (pr[id]) { delete pr[id]; dirty = true; }
    const m = /^ref_(\d+)$/.exec(sp);
    if (m && m[1] !== id && users[m[1]]) u.ref = m[1];
    const sm = /^src_([a-z0-9_]{1,24})$/i.exec(sp); if (sm) u.src = sm[1].toLowerCase(); // метка ссылки владельца
  }
  for (const k of ['stars', 'spins', 'score', 'bonus', 'ham', 'pxb']) if (u[k] != null && typeof u[k] !== 'number') u[k] = Number(u[k]) || 0; // старые данные могли храниться строкой: тогда «+» склеивал текст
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

let botName = (process.env.BOT_USERNAME || '').replace(/^@/, ''), botAsk = 0;
async function findBotName() {
  if (botName) return botName;
  if (typeof settings === 'object' && settings && settings.botName) { botName = settings.botName; return botName; }
  if (Date.now() - botAsk < 20000) return '';
  botAsk = Date.now();
  try {
    const r = await (await fetch('https://api.telegram.org/bot' + TOKEN + '/getMe', { signal: AbortSignal.timeout(8000) })).json();
    if (!r.ok) throw new Error(r.description || 'getMe');
    botName = r.result.username;
    if (settings && settings.botName !== botName) { settings.botName = botName; dirty = true; }
  } catch (e) { if (!SERVERLESS_BOT) setTimeout(findBotName, 60000); console.error('Не удалось узнать имя бота:', e.message); }
  return botName;
}
const SERVERLESS_BOT = !!process.env.VERCEL;
setTimeout(findBotName, 0);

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
const HOOK = crypto.createHash('sha256').update('hook:' + (TOKEN || '')).digest('hex').slice(0, 32), setupFails = [];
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
  // /start ref_123 или /start src_tiktok: запомним, кто пригласил, до первого входа в мини-апп
  { const pm = /^\/start\s+((?:ref|src)_[a-z0-9_]{1,30})/i.exec(m.text || ''), cid = String(m.chat.id);
    if (pm && !users[cid]) { const pr = settings.pendRef || (settings.pendRef = {}); pr[cid] = { p: pm[1], t: Date.now() }; const ks = Object.keys(pr); if (ks.length > 5000) delete pr[ks[0]]; dirty = true; await save(); } }
  const wm = /^\/world(@\w+)?(?:\s+([\s\S]+))?$/i.exec(m.text || '');
  if (wm && users[String(m.chat.id)]) {
    if (!wm[2]) { const last = ((settings.world || {}).m || []).slice(-10); return say(m.chat.id, last.length ? '🌍 Мировой чат:\n' + last.map(x => html(x.n) + ': ' + html(x.x)).join('\n') + '\n\nНаписать: /world текст' : 'В мировом чате пока тихо. Напиши: /world текст', { parse_mode: 'HTML' }); }
    const [code] = await worldSend(String(m.chat.id), wm[2]);
    return say(m.chat.id, code === 200 ? 'Отправлено в мировой чат ✓' : code === 429 ? 'Подожди пару секунд.' : 'Не получилось отправить.');
  }
  const froute = m.reply_to_message && m.text && fRoutes.get(m.reply_to_message.message_id);
  if (froute && froute.to === String(m.chat.id) && users[froute.to]) {
    const [code, body] = await sendChat(froute.to, { pid: froute.from, text: m.text });
    return say(m.chat.id, code === 200 ? 'Отправлено ✓' : code === 429 ? 'Слишком часто, подожди минуту.' : 'Не удалось отправить: ' + (body.error || code));
  }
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
  const list = Object.entries(users).map(([k, u]) => [k, u, points(u)]).filter(x => !x[1].banned && (x[2] > 0 || x[1].score > 0 || x[1].name || x[1].nick))
    .sort((a, b) => b[2] - a[2] || shownName(a[1]).localeCompare(shownName(b[1])));
  const rank = list.findIndex(([k]) => k === id) + 1, me = users[id];
  roll(me);
  return {
    bot: botName,
    top: list.slice(0, TOP).map(([k, u, pts]) => ({ id: k, banner: u.banner || null, badges: badgesOf(k, u), name: shownName(u), username: u.username, photo: photoOf(k, u), score: u.score, invited: u.invited || 0, points: pts, me: k === id })),
    me: { ava: me.ava || 0, score: me.score, invited: me.invited || 0, points: points(me), rank: rank || null, banner: me.banner || null, badges: badgesOf(id, me), show: showGift(me), shows: withEst(showsOf(me)), gifts: (me.gifts || []).length },
    resetIn: Math.ceil((HOUR - Date.now() % HOUR) / 1000),
    tasks: TASKS.map((t, i) => ({ title: t.title, bonus: t.bonus, level: t.level, goal: t.goal, have: Math.min(t.goal, me[t.key]), done: me.done.includes(i) }))
  };
}

// ====== Профиль игрока и анимированный баннер ======
// роли: админские (галочка + подсветка ника) и роли игроков, которые выдаются в админ-панели
const BADGES = ['owner', 'dev', 'developer', 'dev_m', 'dev_masanya', 'team', 'mod', 'legend', 'vip', 'veteran', 'verified', 'star', 'champ', 'gift', 'fire'];
const badgesOf = (pid, u) => [...new Set([...(String(pid) === OWNER_ID ? ['dev'] : []), ...((u && u.badges) || []).filter(x => BADGES.includes(x))])];
const BANNERS = ['lava', 'night', 'rain', 'sakura', 'deep', 'disco', 'storm', 'cosmos', 'hearts', 'starfall', 'aurora', 'neon', 'fire', 'ocean', 'sunset', 'candy', 'galaxy', 'snow', 'pixels', 'matrix', 'gold', 'tg', 'xmas', 'synth', 'wave', 'cyber', 'royal', 'mint',
  ...Array.from({ length: 24 }, (_, i) => 'meme' + (i + 1)), ...Array.from({ length: 12 }, (_, i) => 'scene' + (i + 1))]; // 24 мем-баннера и 12 анимированных сцен нового дизайна
function playerCard(pid, viewer) {
  const u = users[pid];
  if (!u) return null;
  const list = Object.entries(users).map(([k, x]) => [k, points(x)]).filter(x => x[1] > 0 && !users[x[0]].banned).sort((a, b) => b[1] - a[1]);
  const i = list.findIndex(x => x[0] === pid);
  return { id: pid, name: shownName(u), username: u.username || '', photo: photoOf(pid, u), score: u.score, invited: u.invited || 0, points: points(u),
    rank: i >= 0 ? i + 1 : null, joined: u.joined || 0, banner: u.banner || null, badges: badgesOf(pid, u), gifts: u.hideGifts && pid !== viewer ? [] : withEst((u.gifts || []).slice(-60)), show: u.hideGifts && pid !== viewer ? null : showGift(u), shows: u.hideGifts && pid !== viewer ? [] : withEst(showsOf(u)), giftsHidden: !!u.hideGifts && pid !== viewer, friends: (u.friends || []).length, friend: !!(users[viewer] && (users[viewer].friends || []).includes(pid)), me: pid === viewer };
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
  } else if (BANNERS.includes(b.banner) || /^d\d{1,2}$/.test(b.banner)) { // dN — баннеры нового дизайна
    delete u.bimg;
    u.banner = { id: b.banner, text };
  } else return [400, { error: 'bad banner' }];
  dirty = true; await save();
  return [200, playerCard(id, id)];
}


// ====== Клубы: до 100 игроков, лидер добавляет и удаляет участников ======
let CLUB_MAX = 200, CLUB_COST = Number(process.env.CLUB_COST) || 30000; const CLUB_NAME_MIN = 3, CLUB_NAME_MAX = 24, CLUB_REQ_MAX = 200;
const CLUB_MODES = ['open', 'request', 'invite']; // открытый, по заявкам, только по приглашению (ссылке)
const clubCode = () => crypto.randomBytes(5).toString('hex');
const clubMode = c => CLUB_MODES.includes(c.mode) ? c.mode : 'open';
function clubLink(c, withCode) { if (!botName) return ''; return 'https://t.me/' + botName + '?startapp=club_' + c.id.slice(1) + (withCode ? '_' + (c.code || (c.code = clubCode())) : ''); }
function dropRequests(pid) { for (const c of Object.values(clubStore().list)) if (c.req && c.req.some(r => r.id === pid)) c.req = c.req.filter(r => r.id !== pid); }
const clubStore = () => settings.clubs || (settings.clubs = { next: 1, list: {} });
const clubName = s => typeof s === 'string' ? s.replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, CLUB_NAME_MAX) : '';
const clubLabel = { stars: '★ звёзд', bonus: 'бонусных очков', score: 'пикселей', spins: 'круток' };
function notifyGrant(pid, grant) { // уведомление в бота: «ник, вам выдано …»
  const parts = Object.entries(grant).filter(([, v]) => v > 0).map(([k, v]) => '+' + v + ' ' + (clubLabel[k] || k));
  if (!parts.length || !users[pid]) return;
  winAnim(pid, 'admin_bonus', '💎 <b>' + html(shownName(users[pid])) + '</b>, бонус от команды Telegyou: ' + parts.join(', ') + '. Уже на твоём балансе.').catch(() => {});
}
function clubMembers(c) { return c.members.filter(m => users[m]); }
function clubBrief(c, viewer) {
  const ms = clubMembers(c), o = users[c.owner];
  return { id: c.id, name: c.name, icon: c.icon || 0, bg: c.bg || 0, img: c.img ? c.imgv || 1 : 0, count: ms.length, max: CLUB_MAX, mode: clubMode(c), frozen: !!c.frozen, owner: { id: c.owner, name: o ? shownName(o) : '?' }, mine: viewer ? (users[viewer] || {}).club === c.id : false };
}
function clubFull(c, viewer) {
  const ms = clubMembers(c);
  const black = c.owner === viewer ? (c.black || []).filter(m => users[m]).map(m => ({ id: m, name: shownName(users[m]), username: users[m].username || '' })) : undefined;
  const own = c.owner === viewer, member = c.members.includes(viewer);
  const requests = own ? (c.req || []).filter(r => users[r.id]).map(r => ({ id: r.id, name: shownName(users[r.id]), username: users[r.id].username || '', photo: photoOf(r.id, users[r.id]), score: users[r.id].score, t: r.t })) : undefined;
  return { ...clubBrief(c, viewer), requests, requested: !!(c.req || []).some(r => r.id === viewer), link: (member && clubMode(c) !== 'invite') || own ? clubLink(c, false) : '', invite: own ? clubLink(c, true) : '', isOwner: c.owner === viewer, black, members: ms.map(m => { const u = users[m]; return { id: m, name: shownName(u), username: u.username || '', photo: photoOf(m, u), score: u.score, owner: m === c.owner, badges: badgesOf(m, u) }; }) };
}
function clubsView(id) {
  const st = clubStore(), u = users[id], mine = u.club && st.list[u.club] ? st.list[u.club] : null;
  if (u.club && !mine) delete u.club;
  const list = Object.values(st.list).filter(c => clubMode(c) !== 'invite' || (mine && mine.id === c.id)).sort((a, b) => clubMembers(b).length - clubMembers(a).length || a.id.localeCompare(b.id)).slice(0, 100).map(c => clubBrief(c, id));
  return { list, mine: mine ? clubFull(mine, id) : null, max: CLUB_MAX, cost: CLUB_COST, stars: u.stars || 0 };
}
function findPlayer(q) {
  q = String(q || '').trim().replace(/^@/, '').toLowerCase(); if (!q) return null;
  if (Object.hasOwn(users, q)) return q;
  return Object.keys(users).find(k => (users[k].username || '').toLowerCase() === q) || null;
}
async function clubAct(id, path, b) {
  const st = clubStore(), u = users[id];
  if (path === '/clubs') return [200, clubsView(id)];
  if (path === '/club/view') { const c = st.list[String(b.id)]; return c ? [200, clubFull(c, id)] : [404, { error: 'no club' }]; }
  if (path === '/club/create') {
    if (u.club && st.list[u.club]) return [400, { error: 'in club' }];
    const name = clubName(b.name);
    if (name.length < CLUB_NAME_MIN) return [400, { error: 'bad name' }];
    if (Object.values(st.list).some(c => c.name.toLowerCase() === name.toLowerCase())) return [409, { error: 'name taken' }];
    if (id !== OWNER_ID && (u.stars || 0) < CLUB_COST) return [409, { error: 'poor', cost: CLUB_COST }];
    if (id !== OWNER_ID) u.stars -= CLUB_COST;
    const mode = CLUB_MODES.includes(b.mode) ? b.mode : 'open';
    const c = { id: 'c' + st.next++, name, owner: id, members: [id], created: Date.now(), mode, code: clubCode(), req: [] };
    st.list[c.id] = c; u.club = c.id; dropRequests(id); dirty = true; await save();
    notify(id, '🏰 Клуб «' + html(name) + '» создан' + (id !== OWNER_ID ? ' за ' + CLUB_COST + ' ★' : '') + '. Ты лидер: до ' + CLUB_MAX + ' участников.');
    return [200, clubsView(id)];
  }
  if (path === '/club/join') {
    const c = st.list[String(b.id)];
    if (!c) return [404, { error: 'no club' }];
    if (u.club && st.list[u.club]) return [400, { error: 'in club' }];
    if (c.frozen) return [403, { error: 'frozen' }];
    if ((c.black || []).includes(id)) return [403, { error: 'blocked' }];
    if (clubMembers(c).length >= CLUB_MAX) return [409, { error: 'full' }];
    const byLink = typeof b.code === 'string' && !!c.code && b.code === c.code, mode = clubMode(c);
    if (!byLink && mode === 'invite') return [403, { error: 'invite only' }];
    if (!byLink && mode === 'request') { // заявка: лидер принимает или отклоняет
      const req = c.req || (c.req = []);
      if (!req.some(r => r.id === id)) { if (req.length >= CLUB_REQ_MAX) return [409, { error: 'requests full' }]; req.push({ id, t: Date.now() }); dirty = true; await save();
        notify(c.owner, '📝 Заявка в клуб «' + html(c.name) + '» от ' + html(shownName(u)) + (u.username ? ' (@' + html(u.username) + ')' : '') + '. Прими или отклони её в клубе.'); }
      return [200, { ...clubsView(id), requested: c.id }];
    }
    c.members.push(id); u.club = c.id; dropRequests(id); dirty = true; await save();
    if (c.owner !== id) notify(c.owner, '🏰 В клуб «' + html(c.name) + '» вступил ' + html(shownName(u)) + (byLink ? ' по ссылке-приглашению' : '') + '.', true);
    return [200, clubsView(id)];
  }
  if (path === '/club/unrequest') { const x = st.list[String(b.id)]; if (x && x.req) { x.req = x.req.filter(r => r.id !== id); dirty = true; } return [200, clubsView(id)]; }
  const c = u.club && st.list[u.club];
  if (!c) return [400, { error: 'no club' }];
  if (path === '/club/link') return [200, { link: clubMode(c) !== 'invite' || c.owner === id ? clubLink(c, false) : '', invite: c.owner === id ? clubLink(c, true) : '' }];
  if (path === '/club/leave') {
    if (c.owner === id) return [400, { error: 'owner' }];
    c.members = c.members.filter(m => m !== id); delete u.club; dirty = true; await save();
    return [200, clubsView(id)];
  }
  if (c.owner !== id) return [403, { error: 'owner only' }];
  if (path === '/club/request') { // { pid, ok }
    const pid = String(b.pid), req = c.req || [];
    if (!req.some(r => r.id === pid)) return [404, { error: 'no request' }];
    c.req = req.filter(r => r.id !== pid);
    const t = users[pid];
    if (b.ok && t) {
      if (t.club && st.list[t.club]) { dirty = true; return [409, { error: 'in club' }]; }
      if ((c.black || []).includes(pid)) { dirty = true; return [409, { error: 'in black' }]; }
      if (clubMembers(c).length >= CLUB_MAX) return [409, { error: 'full' }];
      c.members.push(pid); t.club = c.id; dropRequests(pid);
      notify(pid, '✅ Твою заявку в клуб «' + html(c.name) + '» приняли. Добро пожаловать!');
    } else if (t) notify(pid, '❌ Заявку в клуб «' + html(c.name) + '» отклонили.', true);
    dirty = true; await save();
    return [200, clubsView(id)];
  }
  if (path === '/club/invite/reset') { c.code = clubCode(); dirty = true; await save(); return [200, { ...clubsView(id), invite: clubLink(c, true) }]; }
  if (path === '/club/add') {
    const pid = findPlayer(b.q);
    if (!pid) return [404, { error: 'no player' }];
    const t = users[pid];
    if (t.banned) return [400, { error: 'banned' }];
    if (t.club && st.list[t.club]) return [409, { error: 'in club' }];
    if ((c.black || []).includes(pid)) return [409, { error: 'in black' }];
    if (c.frozen) return [403, { error: 'frozen' }];
    if (clubMembers(c).length >= CLUB_MAX) return [409, { error: 'full' }];
    c.members.push(pid); t.club = c.id; dropRequests(pid); dirty = true; await save();
    say(pid, shownName(t) + ', тебя добавили в клуб «' + c.name + '»').catch(() => {});
    return [200, clubsView(id)];
  }
  if (path === '/club/kick') {
    const pid = String(b.pid);
    if (pid === id || !c.members.includes(pid)) return [400, { error: 'bad player' }];
    c.members = c.members.filter(m => m !== pid); if (users[pid]) delete users[pid].club; dirty = true; await save();
    notify(pid, '🚪 Тебя удалили из клуба «' + html(c.name) + '».', true);
    return [200, clubsView(id)];
  }
  if (path === '/club/settings') {
    if (b.icon !== undefined) { if (!Number.isInteger(b.icon) || b.icon < 0 || b.icon > 14) return [400, { error: 'bad icon' }]; c.icon = b.icon; }
    if (b.bg !== undefined) { if (!Number.isInteger(b.bg) || b.bg < 0 || b.bg > 11) return [400, { error: 'bad bg' }]; c.bg = b.bg; }
    if (b.mode !== undefined) { if (!CLUB_MODES.includes(b.mode)) return [400, { error: 'bad mode' }]; c.mode = b.mode; if (b.mode === 'open' && c.req && c.req.length) c.req = []; }
    if (b.image === null) { delete c.img; delete c.imgv; }
    else if (b.image !== undefined) {
      if (typeof b.image !== 'string' || b.image.length > 120000 || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(b.image)) return [400, { error: 'bad image' }];
      c.img = b.image; c.imgv = Date.now();
    }
    if (b.name !== undefined) {
      const name = clubName(b.name); if (name.length < CLUB_NAME_MIN) return [400, { error: 'bad name' }];
      if (Object.values(st.list).some(x => x.id !== c.id && x.name.toLowerCase() === name.toLowerCase())) return [409, { error: 'name taken' }];
      c.name = name;
    }
    dirty = true; await save();
    return [200, clubsView(id)];
  }
  if (path === '/club/ban' || path === '/club/unban') {
    const pid = String(b.pid), bl = c.black || (c.black = []);
    if (path === '/club/unban') { c.black = bl.filter(m => m !== pid); }
    else {
      if (pid === id || !Object.hasOwn(users, pid)) return [400, { error: 'bad player' }];
      c.members = c.members.filter(m => m !== pid); if (users[pid] && users[pid].club === c.id) delete users[pid].club;
      if (!bl.includes(pid)) bl.push(pid);
      if (c.req) c.req = c.req.filter(r => r.id !== pid);
      notify(pid, '⛔ Ты в чёрном списке клуба «' + html(c.name) + '»: вступить в него нельзя.', true);
    }
    dirty = true; await save();
    return [200, clubsView(id)];
  }
  if (path === '/club/delete') {
    for (const m of c.members) if (users[m]) delete users[m].club;
    delete st.list[c.id]; dirty = true; await save();
    return [200, clubsView(id)];
  }
  return [404, { error: 'not found' }];
}
function adminClubs(q) {
  q = String(q || '').trim().toLowerCase();
  const list = Object.values(clubStore().list).filter(c => !q || (c.name + ' ' + c.id).toLowerCase().includes(q)).map(c => clubBrief(c));
  return { total: Object.keys(clubStore().list).length, list: list.slice(0, 200) };
}
async function adminClub(b) {
  const st = clubStore(), c = st.list[String(b.id)];
  if (!c) return [404, { error: 'no club' }];
  if (b.action === 'delete') { for (const m of c.members) if (users[m]) delete users[m].club; delete st.list[c.id]; }
  else if (b.action === 'freeze') c.frozen = true;
  else if (b.action === 'unfreeze') delete c.frozen;
  else if (b.bonus && typeof b.bonus === 'object') {
    const g = {};
    for (const k of ['stars', 'bonus', 'score', 'spins']) if (b.bonus[k] !== undefined) {
      const v = b.bonus[k]; if (!Number.isInteger(v) || v < 0 || v > 1e7) return [400, { error: 'bad number' }]; if (v) g[k] = v;
    }
    if (!Object.keys(g).length) return [400, { error: 'empty' }];
    for (const m of clubMembers(c)) { for (const k of Object.keys(g)) users[m][k] = (users[m][k] || 0) + g[k]; notifyGrant(m, g); }
  } else return [400, { error: 'bad action' }];
  dirty = true; await save();
  return [200, adminClubs('')];
}

// ====== Чат с друзьями и огонёк: сообщения идут и в мини-аппе, и в боте ======
const chatStore = () => settings.chats || (settings.chats = {});
const pairKey = (a, b) => [String(a), String(b)].sort().join('_');
const dayStr = (off = 0) => new Date(Date.now() + off * 864e5).toISOString().slice(0, 10);
const STREAK_RW = { 3: 500, 7: 2000, 30: 10000 };
const chatRate = new Map(), fRoutes = new Map();
const streakNow = c => c && c.d && (c.d === dayStr() || c.d === dayStr(-1)) ? c.n || 0 : 0;
const areFriends = (a, b) => ((users[a] || {}).friends || []).includes(b) || ((users[b] || {}).friends || []).includes(a);
const peerBrief = (pid) => { const u = users[pid]; return { pid, name: shownName(u), username: u.username || '', photo: photoOf(pid, u), badges: badgesOf(pid, u) }; };
const dayEnd = off => Date.parse(dayStr(off + 1)); // конец суток (UTC)
// Огонёк как в TikTok: lit — горит, risk — сегодня ещё не продлён (⏳), lost — погас недавно (серый), new — ещё не зажигали
function flameOf(c, id, pid) {
  const t = dayStr(), n = streakNow(c), today = { me: !!(c && c.s && c.s[id] === t), friend: !!(c && c.s && c.s[pid] === t) };
  if (n) { const done = c.d === t; return { n, state: done ? 'lit' : 'risk', left: Math.max(0, (done ? dayEnd(1) : dayEnd(0)) - Date.now()), today }; }
  if (c && c.n && c.d && c.d >= dayStr(-4)) return { n: 0, state: 'lost', lost: c.n, today };
  return { n: 0, state: 'new', today };
}
// За 4 часа до конца суток напоминаем в бота тем, кто ещё не продлил огонёк
function flameRemind() {
  const left = dayEnd(0) - Date.now(); if (left > 4 * 3600000) return;
  const t = dayStr(), y = dayStr(-1);
  for (const [k, c] of Object.entries(chatStore())) {
    if (c.d !== y || !c.n || c.wr === t) continue;
    c.wr = t; dirty = true;
    const [a, b] = k.split('_');
    for (const [x, o] of [[a, b], [b, a]]) {
      if (!users[x] || !users[o] || (c.s && c.s[x] === t)) continue;
      notify(x, '⏳ Огонёк 🔥' + c.n + ' с <b>' + html(shownName(users[o])) + '</b> погаснет через ' + Math.ceil(left / 3600000) + ' ч. Напиши другу, чтобы его сохранить!');
    }
  }
}
if (!SERVERLESS) ready.then(() => setInterval(() => { try { flameRemind(); } catch (e) { console.error('Огонёк:', e.message); } }, 15 * 60000));
function chatView(id, pid) {
  const c = chatStore()[pairKey(id, pid)] || { m: [] }, t = dayStr();
  return { ...peerBrief(pid), streak: streakNow(c), flame: flameOf(c, id, pid), today: { me: !!(c.s && c.s[id] === t), friend: !!(c.s && c.s[pid] === t) }, msgs: c.m.slice(-60).map(x => ({ me: x.f === id, t: x.t, x: x.x })) };
}
function chatList(id) {
  const u = users[id], set = new Set(u.friends || []);
  for (const [k, c] of Object.entries(chatStore())) { const [a, b] = k.split('_'); if (a === id) set.add(b); else if (b === id) set.add(a); }
  const out = [];
  for (const pid of set) {
    if (!users[pid] || pid === id) continue;
    const c = chatStore()[pairKey(id, pid)], last = c && c.m.length ? c.m[c.m.length - 1] : null, seen = c && c.r && c.r[id] || 0;
    out.push({ ...peerBrief(pid), streak: streakNow(c), flame: flameOf(c, id, pid), last: last ? { x: last.x.slice(0, 60), t: last.t, me: last.f === id } : null, unread: c ? c.m.filter(x => x.f !== id && x.t > seen).length : 0 });
  }
  return out.sort((a, b) => (b.last ? b.last.t : 0) - (a.last ? a.last.t : 0) || b.streak - a.streak).slice(0, 200);
}
async function sendChat(id, b) {
  const pid = String(b.pid), text = typeof b.text === 'string' ? b.text.replace(/[\u0000-\u0008\u000b-\u001f]/g, '').trim().slice(0, 500) : '';
  if (!text) return [400, { error: 'empty' }];
  if (!Object.hasOwn(users, pid) || pid === id || users[pid].banned) return [400, { error: 'bad player' }];
  if (!areFriends(id, pid)) return [403, { error: 'not friends' }];
  dqAdd(users[id], 'c');
  const now = Date.now(), rr = (chatRate.get(id) || []).filter(t => now - t < 60000);
  if (rr.length >= 15) return [429, { error: 'rate' }];
  rr.push(now); chatRate.set(id, rr);
  const st = chatStore(), key = pairKey(id, pid), c = st[key] || (st[key] = { m: [], n: 0 }), today = dayStr();
  c.m.push({ f: id, t: now, x: text }); if (c.m.length > 100) c.m.splice(0, c.m.length - 100);
  (c.s || (c.s = {}))[id] = today; (c.r || (c.r = {}))[id] = now;
  let up = false;
  if (c.s[id] === today && c.s[pid] === today && c.d !== today) { c.n = c.d === dayStr(-1) ? (c.n || 0) + 1 : 1; c.d = today; up = true; }
  let rw = 0;
  if (up && STREAK_RW[c.n] && !(c.rw || (c.rw = [])).includes(c.n)) {
    rw = STREAK_RW[c.n]; c.rw.push(c.n);
    for (const x of [id, pid]) users[x].stars = (users[x].stars || 0) + rw;
  }
  for (const x of [id, pid]) { const t = ust(users[x]); if ((c.n || 0) > t.best) t.best = c.n; }
  dirty = true; await save();
  const n = streakNow(c), me = users[id];
  say(pid, '💬 ' + html(shownName(me)) + (n ? ' 🔥' + n : '') + ':\n' + html(text) + '\n\n' + (up ? (n === 1 ? '🔥 Огонёк зажёгся! Пишите друг другу каждый день\n' : '🔥 Огонёк продлён: ' + n + '\n') : '') + (rw ? '🎁 Награда за огонёк: +' + rw + ' ★ каждому!\n' : '') + 'Ответь на это сообщение, и ответ уйдёт другу.', { parse_mode: 'HTML' })
    .then(m => { if (m && m.message_id) { fRoutes.set(m.message_id, { from: id, to: pid }); if (fRoutes.size > 3000) fRoutes.delete(fRoutes.keys().next().value); } }).catch(() => {});
  if (rw) winAnim(id, 'flame', '🔥 <b>Огонёк</b> с ' + html(shownName(users[pid])) + ' ' + n + ' дн.: +' + rw + ' ★!').catch(() => {});
  return [200, { ...chatView(id, pid), reward: rw, lit: up ? n : 0 }];
}
async function chatAct(id, path, b) {
  if (path === '/chat/list') return [200, { list: chatList(id) }];
  const pid = String(b.pid);
  if (!Object.hasOwn(users, pid) || pid === id) return [400, { error: 'bad player' }];
  if (path === '/chat/open') {
    const c = chatStore()[pairKey(id, pid)]; if (c) { (c.r || (c.r = {}))[id] = Date.now(); dirty = true; }
    return [200, chatView(id, pid)];
  }
  if (path === '/chat/send') return sendChat(id, b);
  return [404, { error: 'not found' }];
}

// ====== Мировой чат: общий для всех игроков, пишут и в приложении, и в боте (/world текст) ======
const worldRate = new Map();
const worldView = id => ({ me: id, msgs: ((settings.world || {}).m || []).slice(-60).map(x => ({ n: x.n, pid: x.f, t: x.t, x: x.x, b: x.b || [], me: x.f === id })) });
async function worldSend(id, text) {
  text = typeof text === 'string' ? text.replace(/[\u0000-\u0008\u000b-\u001f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 200) : '';
  const u = users[id]; if (!u || u.banned) return [403, { error: 'banned' }];
  if (u.mute && u.mute > Date.now()) return [403, { error: 'muted', until: u.mute }];
  if (!text) return [400, { error: 'empty' }];
  if (LINK_RE.test(text)) return [400, { error: 'link' }];
  if (BAD_RE.test(text)) return [400, { error: 'bad' }];
  const now = Date.now(), last = worldRate.get(id) || 0;
  if (now - last < 3000) return [429, { error: 'rate' }];
  worldRate.set(id, now);
  const w = settings.world || (settings.world = { m: [] });
  w.m.push({ f: id, n: shownName(u), b: badgesOf(id, u), t: now, x: text }); if (w.m.length > 150) w.m.splice(0, w.m.length - 150);
  dirty = true; await save();
  return [200, worldView(id)];
}

// ====== Рейтинг клубов, обмен подарками, аукцион, модерация, статистика, напоминания ======
const clubPts = c => clubMembers(c).reduce((a, m) => a + (users[m] ? points(users[m]) : 0), 0);
function clubTop(viewer) {
  const st = (settings.clubs || { list: {} }), list = Object.values(st.list).filter(c => !c.frozen).map(c => ({ ...clubBrief(c, viewer), pts: clubPts(c) })).sort((a, b) => b.pts - a.pts || a.id - b.id).slice(0, 30);
  list.forEach((c, i) => { c.rank = i + 1; });
  const wk = Math.floor((Date.now() + 5 * 3600000) / (7 * 864e5));
  return { top: list, reward: CLUB_WEEK_RW, leftMs: ((wk + 1) * 7 * 864e5) - (Date.now() + 5 * 3600000), last: settings.clubLast || null };
}
const CLUB_WEEK_RW = 2000;
async function clubWeekly() {
  const wk = Math.floor((Date.now() + 5 * 3600000) / (7 * 864e5));
  if (settings.clubWeek === undefined) { settings.clubWeek = wk; dirty = true; return; }
  if (settings.clubWeek === wk) return;
  settings.clubWeek = wk;
  const t = clubTop('').top[0];
  if (t && t.pts > 0) {
    const c = settings.clubs.list[t.id];
    for (const m of clubMembers(c)) { const u = users[m]; if (!u) continue; u.stars = (u.stars || 0) + CLUB_WEEK_RW; say(m, '🏆 Твой клуб «' + html(c.name) + '» занял 1 место недели! Награда: +' + CLUB_WEEK_RW + ' ★.', { parse_mode: 'HTML' }).catch(() => {}); }
    settings.clubLast = { name: c.name, pts: t.pts };
  }
  dirty = true; await save();
}
// --- обмен подарками
const tradeStore = () => settings.trades || (settings.trades = { next: 1, list: {} });
const TRADE_TTL = 3 * 864e5;
const giftOf = (pid, gid) => ((users[pid] || {}).gifts || []).find(g => g.id === gid);
function tradeView(id) {
  const st = tradeStore(), now = Date.now(), inc = [], out = [];
  for (const t of Object.values(st.list)) {
    if (now - t.created > TRADE_TTL) { delete st.list[t.id]; continue; }
    const give = giftOf(t.from, t.give), want = giftOf(t.to, t.want);
    if (!give || !want) { delete st.list[t.id]; continue; }
    const o = { id: t.id, give, want, from: peerBrief(t.from), to: peerBrief(t.to), left: TRADE_TTL - (now - t.created) };
    if (t.to === id) inc.push(o); else if (t.from === id) out.push(o);
  }
  return { incoming: inc, outgoing: out };
}
async function tradeAct(id, path, b) {
  const st = tradeStore(), me = users[id];
  if (path === '/trade/list') return [200, tradeView(id)];
  if (path === '/trade/gifts') { const pid = String(b.pid), u = users[pid]; if (!u || pid === id) return [404, { error: 'no player' }]; return [200, { gifts: u.hideGifts ? [] : (u.gifts || []).filter(g => !g.sale), player: peerBrief(pid) }]; }
  if (path === '/trade/offer') {
    const to = String(b.to), u = users[to];
    if (!u || to === id || u.banned) return [400, { error: 'bad player' }];
    const give = giftOf(id, b.give), want = giftOf(to, b.want);
    if (!give || !want) return [404, { error: 'no gift' }];
    if (give.sale || want.sale) return [409, { error: 'on sale' }];
    const mine = Object.values(st.list).filter(t => t.from === id);
    if (mine.length >= 5) return [429, { error: 'many' }];
    if (mine.some(t => t.give === give.id && t.want === want.id)) return [409, { error: 'dup' }];
    const tid = 't' + st.next++;
    st.list[tid] = { id: tid, from: id, to, give: give.id, want: want.id, created: Date.now() };
    dirty = true; await save();
    say(to, '🔁 ' + html(shownName(me)) + ' предлагает обмен: твой подарок №' + want.no + ' на свой №' + give.no + '. Ответ в приложении: Профиль → Обмены.', { parse_mode: 'HTML' }).catch(() => {});
    return [200, tradeView(id)];
  }
  const t = st.list[String(b.id)];
  if (!t || (t.to !== id && t.from !== id)) return [404, { error: 'no trade' }];
  if (path === '/trade/decline') {
    delete st.list[t.id]; dirty = true; await save();
    if (t.to === id) say(t.from, '🔁 ' + html(shownName(me)) + ' отклонил обмен.', { parse_mode: 'HTML' }).catch(() => {});
    return [200, tradeView(id)];
  }
  if (path === '/trade/accept') {
    if (t.to !== id) return [403, { error: 'not yours' }];
    const A = users[t.from], gi = A && (A.gifts || []).findIndex(g => g.id === t.give), wi = (me.gifts || []).findIndex(g => g.id === t.want);
    if (!A || gi < 0 || wi < 0) { delete st.list[t.id]; dirty = true; return [404, { error: 'no gift' }]; }
    if (A.gifts[gi].sale || me.gifts[wi].sale) return [409, { error: 'on sale' }];
    const [x] = A.gifts.splice(gi, 1), [y] = me.gifts.splice(wi, 1);
    A.gifts.push({ ...y, got: Date.now() }); me.gifts.push({ ...x, got: Date.now() });
    if (A.show === x.id) delete A.show; if (me.show === y.id) delete me.show;
    if (!A.show) A.show = y.id; if (!me.show) me.show = x.id;
    for (const o of Object.values(st.list)) if (o.give === x.id || o.want === x.id || o.give === y.id || o.want === y.id) delete st.list[o.id];
    dirty = true; await save();
    say(t.from, '🔁 ' + html(shownName(me)) + ' принял обмен! Ты получил подарок №' + y.no + '.', { parse_mode: 'HTML' }).catch(() => {});
    return [200, tradeView(id)];
  }
  return [404, { error: 'not found' }];
}
// --- аукцион на последние лимитки
async function auctionBid(id, b) {
  const m = market(), u = users[id], k = Number(b.k);
  if (!Number.isInteger(k) || k < 0 || k >= LTDS.length || !inAuction(m, k)) return [404, { error: 'no auction' }];
  const amount = Number(b.amount), a = (m.auc || (m.auc = {}))[k], min = aucMin(m, k);
  if (!Number.isInteger(amount) || amount < min || amount > 1e9) return [400, { error: 'low', min }];
  if (a && a.by === id) return [409, { error: 'own bid' }];
  if ((u.stars || 0) < amount) return [409, { error: 'poor' }];
  const now = Date.now();
  u.stars -= amount;
  if (a) { const pv = users[a.by]; if (pv) { pv.stars = (pv.stars || 0) + a.bid; winAnim(a.by, 'auction_outbid', '⚡ Твою ставку ' + a.bid + ' ★ на «' + html(LTDS[k].name) + '» перебили. Звёзды возвращены.').catch(() => {}); } }
  m.auc[k] = { bid: amount, by: id, end: a ? Math.max(a.end, now + AUC_EXT) : now + AUC_MS };
  dirty = true; await save();
  return [200, marketView(id)];
}
async function auctionSettle() {
  const m = settings.market; if (!m || !m.auc) return;
  const now = Date.now();
  for (const k of Object.keys(m.auc)) {
    const a = m.auc[k]; if (a.end > now) continue;
    const L = LTDS[Number(k)], u = users[a.by]; delete m.auc[k];
    if (!L || !u) continue;
    if ((u.gifts || []).length >= GIFT_LIMIT) { u.stars = (u.stars || 0) + a.bid; continue; }
    let no; if (Number(k) === 0) no = ++m.ltd.sold; else { (m.ltd.s || (m.ltd.s = {})); no = m.ltd.s[k] = (m.ltd.s[k] || 0) + 1; }
    const g = { id: Number(k) === 0 ? 'L' + no : 'L' + k + '_' + no, no, ltd: 1, l: Number(k), m: L.m, b: L.b, p: L.p, t: 5 };
    (u.gifts || (u.gifts = [])).push({ ...g, got: now, paid: a.bid }); statBuy(u, a.bid);
    if (!u.show) u.show = g.id;
    winAnim(a.by, 'auction_win', '🏆 Ты выиграл аукцион: «' + html(L.name) + '» № ' + no + ' за ' + a.bid + ' ★! Подарок уже в профиле.').catch(() => {});
    dirty = true;
  }
  if (dirty) await save();
}
// --- модерация мирового чата
const BAD_RE = /(хуй|хуе|хуя|пизд|(^|[^а-яё])еб[ауё]|ебан|бля[дт]|(^|[^а-яё])суч?ка|(^|[^а-яё])сучк|мудак|пидор|fuck|shit|bitch)/i;
const LINK_RE = /(https?:\/\/|www\.|t\.me|@\w{4,}|\b[\w-]+\.(com|ru|org|net|io|me|am|xyz|top|tk|ly)\b)/i;
// --- напоминания об огоньке
async function streakRemind() {
  const loc = new Date(Date.now() + 5 * 3600000), today = dayStr();
  if (loc.getUTCHours() < 18) return;
  let any = false;
  for (const [k, c] of Object.entries(chatStore())) {
    if (c.w === today || !c.d || c.d !== dayStr(-1) || !(c.n >= 1)) continue;
    const [a, b] = k.split('_'), sa = c.s && c.s[a] === today, sb = c.s && c.s[b] === today;
    if (sa && sb) continue;
    c.w = today; any = true;
    for (const [x, y, done] of [[a, b, sa], [b, a, sb]]) if (!done && users[x] && users[y]) say(x, '🔥 Огонёк ' + c.n + ' дн. с ' + html(shownName(users[y])) + ' погаснет сегодня! Напиши другу в приложении.', { parse_mode: 'HTML' }).catch(() => {});
  }
  if (any) { dirty = true; await save(); }
}
// Клубы удалены полностью: один раз стираем все клубы, участников и заявки (прежние данные остаются в бэкапах)
function wipeClubs() {
  if (settings.clubsGone) return false;
  delete settings.clubs; for (const u of Object.values(users)) { delete u.club; delete u.clubReq; delete u.clubReqs; }
  settings.clubsGone = Date.now(); dirty = true; return true;
}
async function ticks() { if (wipeClubs()) await save(); try { onlTick(); } catch (e) {} await autoBackup().catch(e => console.error('Бэкап:', e.message)); await auctionSettle(); await streakRemind(); await sendBackup(false).catch(e => console.error('Копия:', e.message)); }
if (!SERVERLESS) ready.then(() => setInterval(() => ticks().catch(e => console.error('Тик:', e.message)), 60000));
function userStats(id) {
  const u = users[id], t = ust(u), gl = u.gifts || [];
  let best = t.best || 0;
  for (const [k, c] of Object.entries(chatStore())) if (k.split('_').includes(id) && (c.n || 0) > best) best = c.n;
  const top = gl.slice().sort((a, b) => (b.paid || 0) - (a.paid || 0))[0] || null;
  return { gifts: gl.length, bought: t.bought, sold: t.sold, maxPaid: t.maxPaid, spent: gl.reduce((a, g) => a + (g.paid || 0), 0), best, top, club: u.club && settings.clubs && settings.clubs.list[u.club] ? settings.clubs.list[u.club].name : '', since: u.joined };
}

// ====== Ежедневные задания и резервная копия ======
const DQ = [
  { key: 'p', title: 'Поставь 10 пикселей', goal: 10, stars: 300 },
  { key: 'c', title: 'Напиши другу в чат', goal: 1, stars: 200 },
  { key: 'm', title: 'Загляни на рынок', goal: 1, stars: 100 }];
const DQ_ALL = 1000, DQ_STREAK_STEP = 100, DQ_STREAK_MAX = 7;
const dqDay = (off = 0) => new Date(Date.now() + 5 * 3600000 + off * 864e5).toISOString().slice(0, 10);
function dq(u) { const d = dqDay(); if (!u.dq || u.dq.d !== d) u.dq = { d, p: 0, c: 0, m: 0, got: [] }; return u.dq; }
const dqAdd = (u, k) => { if (!u) return; const q = dq(u); if (q[k] < 1000) { q[k]++; dirty = true; } };
function dqView(id) {
  const u = users[id], q = dq(u), all = DQ.every(t => q[t.key] >= t.goal);
  return {
    day: q.d, leftMs: Date.now() + 5 * 3600000 > 0 ? (Math.floor((Date.now() + 5 * 3600000) / 864e5) + 1) * 864e5 - (Date.now() + 5 * 3600000) : 0,
    quests: DQ.map((t, i) => ({ i, title: t.title, goal: t.goal, have: Math.min(t.goal, q[t.key]), stars: t.stars, done: q[t.key] >= t.goal, got: q.got.includes(i) })),
    all: { stars: DQ_ALL, ready: all, got: q.got.includes(3) }, streak: u.dqd === dqDay() || u.dqd === dqDay(-1) ? u.dqs || 0 : 0, step: DQ_STREAK_STEP, max: DQ_STREAK_MAX
  };
}
async function dqClaim(id, b) {
  const u = users[id], q = dq(u), i = Number(b.i);
  if (!Number.isInteger(i) || i < 0 || i > 3) return [400, { error: 'bad' }];
  if (q.got.includes(i)) return [409, { error: 'got' }];
  let add = 0;
  if (i < 3) { if (q[DQ[i].key] < DQ[i].goal) return [409, { error: 'not done' }]; add = DQ[i].stars; }
  else {
    if (!DQ.every(t => q[t.key] >= t.goal)) return [409, { error: 'not done' }];
    u.dqs = u.dqd === dqDay(-1) ? (u.dqs || 0) + 1 : 1; u.dqd = dqDay();
    add = DQ_ALL + Math.min(u.dqs, DQ_STREAK_MAX) * DQ_STREAK_STEP;
  }
  q.got.push(i); u.stars = (u.stars || 0) + add; dirty = true; await save();
  winAnim(id, 'daily', '✅ <b>Задания дня</b>: +' + add + ' ★ зачислено.', true).catch(() => {});
  return [200, { ...dqView(id), added: add, stars: u.stars }];
}
const backupJson = () => JSON.stringify({ saved: Date.now(), board: board.join(''), users, payouts, contest, closedAt, support, news, posts, stats, settings, edits, wallet, groups, joins });
let backupTry = 0;
async function sendBackup(force) {
  const day = dqDay();
  if (!force) { if (settings.backupDay === day || Date.now() - backupTry < 3600000 || new Date(Date.now() + 5 * 3600000).getUTCHours() < 4) return false; }
  backupTry = Date.now();
  const buf = Buffer.from(backupJson(), 'utf8'), form = new FormData();
  form.append('chat_id', OWNER_ID); form.append('caption', 'Резервная копия Telegyou ' + day + ' · игроков: ' + Object.keys(users).length);
  form.append('document', new Blob([buf], { type: 'application/json' }), 'telegyou-backup-' + day + '.json');
  const r = await (await fetch(TG_API + 'sendDocument', { method: 'POST', body: form, signal: AbortSignal.timeout(90000) })).json();
  if (!r.ok) throw new Error('sendDocument: ' + r.description);
  settings.backupDay = day; dirty = true; await save();
  return true;
}

// ====== Жалобы ======
const REPORT_REASONS = { spam: 'Спам или реклама', abuse: 'Оскорбления', banner: 'Неприемлемый баннер или аватар', nick: 'Неприемлемый ник', bots: 'Накрутка, боты', scam: 'Мошенничество при обмене', cheat: 'Обман или читы', other: 'Другое' };
const reportStore = () => settings.reports || (settings.reports = { next: 1, list: {} });
function refView(id) {
  const u = users[id], list = Object.entries(users).filter(([k, x]) => x.ref === id && x.counted).sort((a, b) => b[1].joined - a[1].joined).slice(0, 30).map(([k, x]) => ({ name: shownName(x), joined: x.joined, buys: ust(x).bought }));
  const cnt = u.invited || 0, next = Object.keys(REF_MILES).map(Number).find(m => m > cnt) || null;
  const pending = Object.values(users).filter(x => x.ref === id && !x.counted).length;
  return { invited: cnt, pending, earned: u.refEarn || 0, per: REF_STARS, welcome: REF_WELCOME, pct: Math.round(REF_PCT * 100), miles: Object.entries(REF_MILES).map(([m, r]) => ({ m: Number(m), stars: r, got: (u.refMiles || []).includes(Number(m)) })), next, list };
}
async function sendReport(id, b) {
  const pid = String(b.pid), reason = REPORT_REASONS[b.reason] ? b.reason : '';
  if (!reason || !Object.hasOwn(users, pid) || pid === id || pid === OWNER_ID) return [400, { error: 'bad' }];
  const st = reportStore(), day = dqDay();
  const mine = Object.values(st.list).filter(r => r.from === id && dqDay(0) === new Date(r.created + 5 * 3600000).toISOString().slice(0, 10));
  if (mine.length >= 10) return [429, { error: 'many' }];
  if (Object.values(st.list).some(r => r.from === id && r.pid === pid && r.status === 'open')) return [409, { error: 'dup' }];
  let text = '';
  if (b.kind === 'world') { const m = ((settings.world || {}).m || []).find(x => x.f === pid && x.t === Number(b.t)); text = m ? m.x : ''; }
  const rid = 'r' + st.next++;
  st.list[rid] = { id: rid, from: id, pid, kind: b.kind === 'world' ? 'world' : 'player', reason, text: text.slice(0, 200), created: Date.now(), status: 'open' };
  const keys = Object.keys(st.list); if (keys.length > 500) for (const k of keys) if (st.list[k].status !== 'open') { delete st.list[k]; if (Object.keys(st.list).length <= 500) break; }
  const against = Object.values(st.list).filter(r => r.pid === pid && r.status === 'open').length;
  if (against === 3) say(OWNER_ID, '🚩 На игрока ' + html(shownName(users[pid])) + ' (' + pid + ') уже 3 жалобы. Смотри админку → Жалобы.', { parse_mode: 'HTML' }).catch(() => {});
  dirty = true; await save();
  return [200, { ok: 1 }];
}
function adminReports() {
  const st = reportStore(), open = Object.values(st.list).filter(r => r.status === 'open');
  const cnt = {}; for (const r of open) cnt[r.pid] = (cnt[r.pid] || 0) + 1;
  return { reports: open.sort((a, b) => cnt[b.pid] - cnt[a.pid] || b.created - a.created).slice(0, 100).map(r => ({ id: r.id, pid: r.pid, name: users[r.pid] ? shownName(users[r.pid]) : r.pid, from: users[r.from] ? shownName(users[r.from]) : r.from, reason: REPORT_REASONS[r.reason], kind: r.kind, text: r.text, created: r.created, count: cnt[r.pid], banned: !!(users[r.pid] && users[r.pid].banned), muted: !!(users[r.pid] && users[r.pid].mute > Date.now()) })) };
}
async function adminReport(b) {
  const st = reportStore(), r = st.list[String(b.id)]; if (!r) return [404, { error: 'no report' }];
  const u = users[r.pid];
  if (b.action === 'ban' && u) { u.banned = true; seen.delete(r.pid); }
  else if (b.action === 'mute' && u) { u.mute = Date.now() + 60 * 60000; say(r.pid, '🔇 Тебе ограничили мировой чат на 60 мин из-за жалоб.').catch(() => {}); }
  else if (b.action !== 'dismiss' && b.action !== 'resolve') return [400, { error: 'bad action' }];
  for (const x of Object.values(st.list)) if (x.pid === r.pid && x.status === 'open' && b.action !== 'dismiss') x.status = 'done'; 
  r.status = 'done'; dirty = true; await save();
  return [200, adminReports()];
}

// ====== Промокоды: звёзды, очки, крутки и подарки (NFT) ======
const promoStore = () => settings.promos || (settings.promos = {});
const promoKey = c => typeof c === 'string' ? c.trim().toUpperCase().replace(/[^A-Z0-9А-ЯЁ_-]/g, '').slice(0, 24) : '';
function promoStats(p) {
  const t = { stars: 0, bonus: 0, spins: 0, gifts: 0 };
  for (const x of p.uses) for (const k of Object.keys(t)) t[k] += x[k] || 0;
  return { code: p.code, stars: p.stars || 0, bonus: p.bonus || 0, spins: p.spins || 0, gift: p.gift || 0, max: p.max || 0, off: !!p.off, created: p.created, count: p.uses.length, total: t, last: p.uses.slice(-15).reverse().map(x => ({ id: x.id, name: x.name, t: x.t })) };
}
async function usePromo(id, b) {
  const u = users[id], p = promoStore()[promoKey(b.code)];
  if (!p) return [404, { error: 'no code' }];
  if (p.off) return [403, { error: 'off' }];
  if (p.uses.some(x => x.id === id)) return [409, { error: 'used' }];
  if (p.max && p.uses.length >= p.max) return [409, { error: 'over' }];
  const got = { stars: p.stars || 0, bonus: p.bonus || 0, spins: p.spins || 0, gifts: [] };
  if ((p.gift || 0) > 0) {
    market();
    if ((u.gifts || []).length + p.gift > GIFT_LIMIT) return [400, { error: 'limit' }];
    for (let i = 0; i < p.gift; i++) { const g = mintGift(); (u.gifts || (u.gifts = [])).push({ ...g, got: Date.now(), paid: 0 }); got.gifts.push(g); if (!u.show) u.show = g.id; }
  }
  for (const k of ['stars', 'bonus', 'spins']) if (got[k]) u[k] = (u[k] || 0) + got[k];
  p.uses.push({ id, name: shownName(u), t: Date.now(), stars: got.stars, bonus: got.bonus, spins: got.spins, gifts: got.gifts.length });
  dirty = true; await save();
  winAnim(id, 'promo', '🎟 <b>Промокод ' + html(p.code) + '</b> активирован: ' + [got.stars ? '+' + got.stars + ' ★' : '', got.bonus ? '+' + got.bonus + ' очков' : '', got.spins ? '+' + got.spins + ' круток' : '', got.gifts.length ? '🎁 подарок' : ''].filter(Boolean).join(', ') + '. Уже у тебя.').catch(() => {});
  return [200, { ok: true, got, stars: u.stars || 0 }];
}
function adminPromos() { return { list: Object.values(promoStore()).sort((a, b) => b.created - a.created).map(promoStats) }; }
async function adminPromo(b) {
  const st = promoStore();
  if (b.action === 'create') {
    const code = promoKey(b.code); if (code.length < 3) return [400, { error: 'bad code' }];
    if (st[code]) return [409, { error: 'exists' }];
    const p = { code, uses: [], created: Date.now() };
    for (const k of ['stars', 'bonus', 'spins']) { const v = b[k] === undefined ? 0 : b[k]; if (!Number.isInteger(v) || v < 0 || v > 1e7) return [400, { error: 'bad number' }]; if (v) p[k] = v; }
    if (b.gift !== undefined && b.gift !== 0) { if (!Number.isInteger(b.gift) || b.gift < 0 || b.gift > 5) return [400, { error: 'bad gift' }]; p.gift = b.gift; }
    if (b.max !== undefined && b.max !== 0) { if (!Number.isInteger(b.max) || b.max < 0 || b.max > 1e6) return [400, { error: 'bad max' }]; p.max = b.max; }
    if (!p.stars && !p.bonus && !p.spins && !p.gift) return [400, { error: 'empty' }];
    st[code] = p;
  } else {
    const p = st[promoKey(b.code)]; if (!p) return [404, { error: 'no code' }];
    if (b.action === 'toggle') { if (p.off) delete p.off; else p.off = true; }
    else if (b.action === 'delete') delete st[p.code];
    else return [400, { error: 'bad action' }];
  }
  dirty = true; await save();
  return [200, adminPromos()];
}

// ====== Рынок подарков: фон, узор и редкость, как у подарков в Telegram ======
const MARKET_PRICE = 15000, MARKET_SLOTS = 12, GIFT_LIMIT = 300;
const GMODELS = [['tree', '🍾', 'Шампанское'], ['star', '🪙', 'Монета'], ['gift', '🗝️', 'Ключ'], ['flake', '💍', 'Перстень'], ['deer', '🎖️', 'Орден'], ['bell', '🥂', 'Бокалы'], ['bear', '🥇', 'Медаль'], ['rocket', '🏎️', 'Болид'], ['crown', '👑', 'Корона'], ['gem', '💎', 'Бриллиант'], ['dragon', '🐉', 'Дракон'], ['fire', '🖋️', 'Перо'],
  ['watch', '⌚', 'Мужские часы'], ['cup', '🏆', 'Кубок']]; // последняя модель только у подарка №1, в случайные не попадает
const GTIERS = [['common', 'Обычный', 50], ['rare', 'Редкий', 28], ['epic', 'Эпический', 14], ['legend', 'Легендарный', 7], ['myth', 'Мифический', 1], ['ltd', 'Лимитированный', 0]]; // последний столбец — шанс в процентах
const GBGS = [['Серый лёд', '#a9b6c8', '#566277'], ['Мята', '#86e0c0', '#2c8c75'], ['Небо', '#93c9ff', '#3a72c2'],
  ['Малина', '#ff82ad', '#ad2559'], ['Лайм', '#bdea5c', '#4a8c1d'], ['Янтарь', '#ffc860', '#c0601b'],
  ['Фиолет', '#bb92ff', '#5528b3'], ['Океан', '#55d6ea', '#0a5799'], ['Рубин', '#ff6060', '#8a0e2c'],
  ['Закат', '#ffb84d', '#d1316b'], ['Сияние', '#62ffcc', '#6838e6'], ['Ночь', '#7886ff', '#121850'],
  ['Золото', '#fff3ae', '#cf9500'], ['Космос', '#e684ff', '#190a47'], ['Алмазный', '#d2fcff', '#2aa3ff'],
  ['Чёрный оникс', '#3b3b42', '#000000'], ['Королевский', '#6a3df0', '#08041c'],
  ['Сапфир', '#6fa8ff', '#0b2a8a'], ['Изумруд', '#6bf0a0', '#065c3a'], ['Аметист', '#d49bff', '#4a1587'], ['Розовый кварц', '#ffc2dd', '#c0407a'], ['Лава', '#ffd24a', '#b01800'],
  ['Полярная ночь', '#7dfff0', '#06203a'], ['Рассвет', '#fff0a0', '#ff5e7a'], ['Неон', '#ff4de1', '#1a0a5c'], ['Бронза', '#f0b27a', '#6b3412'], ['Платина', '#f4f7ff', '#7d8aa3'], ['Новогодний', '#ffffff', '#1b7a4a']]; // чёрный фон только у подарка №1 // по три фона на каждую редкость
const GPATS = ['❄', '✦', '♥', '☘', '✿', '☾', '♪', '⚡', '♦', '★', '♠', '✈'];
const RANDOM_MODELS = 12, RANDOM_PATS = 10;
const LTDS = [ // лимитированные кубки: [название, цена, тираж, фон, узор]
  ['Кубок поддержки', 100000, 100, 16, 11], ['Сапфировый кубок', 120000, 100, 17, 1], ['Изумрудный кубок', 130000, 90, 18, 4],
  ['Аметистовый кубок', 140000, 80, 19, 5], ['Кубок из розового кварца', 150000, 70, 20, 2], ['Лавовый кубок', 170000, 60, 21, 7],
  ['Кубок полярной ночи', 190000, 50, 22, 0], ['Кубок рассвета', 220000, 40, 23, 9], ['Неоновый кубок', 260000, 30, 24, 6],
  ['Бронзовый кубок', 300000, 20, 25, 8], ['Платиновый кубок', 500000, 10, 26, 3], ['Новогодний кубок', 31000, 31, 27, 0, '12-31'],
  // Black Edition: 5 лимиток на чёрном фоне (модель своя, не кубок)
  ['Часы Noir', 25000, 100, 15, 1, '', 12], ['Перстень Noir', 18000, 150, 15, 7, '', 3], ['Корона Noir', 15000, 200, 15, 9, '', 8], ['Бриллиант Noir', 12000, 250, 15, 8, '', 9], ['Монета Noir', 9000, 300, 15, 11, '', 1],
  // Frost: зимняя серия на алмазном фоне
  ['Дракон Frost', 45000, 50, 14, 0, '', 10], ['Болид Frost', 30000, 80, 14, 7, '', 7], ['Перо Frost', 12000, 200, 14, 1, '', 11],
  ['Бокалы Frost', 8000, 300, 14, 0, '', 5], ['Медаль Frost', 6000, 400, 14, 9, '', 6], ['Шампанское Frost', 5000, 500, 14, 1, '', 0],
  // Cosmos: космическая серия
  ['Корона Cosmos', 60000, 40, 13, 5, '', 8], ['Бриллиант Cosmos', 50000, 60, 13, 1, '', 9], ['Орден Cosmos', 20000, 120, 13, 9, '', 4], ['Ключ Cosmos', 14000, 180, 13, 6, '', 2],
  // Gold: золотая серия
  ['Часы Gold', 40000, 70, 12, 9, '', 12], ['Перстень Gold', 22000, 120, 12, 8, '', 3], ['Монета Gold', 7000, 400, 12, 9, '', 1]
].map(a => ({ name: a[0], price: a[1], supply: a[2], b: a[3], p: a[4], only: a[5] || '', m: a[6] === undefined ? 13 : a[6] }));
const LTD = LTDS[0];
const ltdSold = (m, k) => k === 0 ? m.ltd.sold : (m.ltd.s || {})[k] || 0;
const AUC_LEFT = 5, AUC_STEP = 1.05, AUC_MS = 24 * 3600000, AUC_EXT = 10 * 60000;
const localMD = () => new Date(Date.now() + 5 * 3600000).toISOString().slice(5, 10);
const ltdOpen = L => !L.only || localMD() === L.only;
const inAuction = (m, k) => { const left = LTDS[k].supply - ltdSold(m, k); return left > 0 && left <= AUC_LEFT && ltdOpen(LTDS[k]) && LTDS[k].supply > AUC_LEFT; };
const aucMin = (m, k) => { const a = (m.auc || {})[k]; return a ? Math.ceil(a.bid * AUC_STEP) : LTDS[k].price; };
const ltdView = (m, viewer) => LTDS.map((L, k) => {
  const left = Math.max(0, L.supply - ltdSold(m, k)), o = { k, name: L.name, price: L.price, supply: L.supply, b: L.b, p: L.p, m: L.m, left, no: ltdSold(m, k) + 1, open: ltdOpen(L), only: L.only };
  if (inAuction(m, k)) { const a = (m.auc || {})[k]; o.auction = true; o.min = aucMin(m, k); if (a) { o.bid = a.bid; o.end = a.end; o.by = users[a.by] ? shownName(users[a.by]) : ''; o.mineBid = a.by === viewer; } }
  return o;
});
const ust = u => u.st || (u.st = { bought: 0, sold: 0, best: 0, maxPaid: 0 });
const REF_STARS = 500, REF_WELCOME = 200, REF_PCT = 0.03, REF_MILES = { 5: 2000, 10: 5000, 25: 15000 };
function refReward(rid, newId) {
  const r = users[rid], n = users[newId]; if (!r || !n) return;
  r.stars = (r.stars || 0) + REF_STARS; r.refEarn = (r.refEarn || 0) + REF_STARS;
  n.stars = (n.stars || 0) + REF_WELCOME;
  let extra = 0; const cnt = r.invited || 0;
  if (REF_MILES[cnt] && !(r.refMiles || (r.refMiles = [])).includes(cnt)) { r.refMiles.push(cnt); extra = REF_MILES[cnt]; r.stars += extra; r.refEarn += extra; }
  dirty = true;
  winAnim(rid, 'ref_friend', '🤝 По твоей ссылке пришёл <b>' + html(shownName(n)) + '</b>! +' + REF_STARS + ' ★' + (extra ? ' и бонус за ' + cnt + ' друзей: +' + extra + ' ★' : '') + '. Ты получаешь ещё ' + Math.round(REF_PCT * 100) + '% от его покупок подарков.').catch(() => {});
  winAnim(newId, 'welcome', '🎉 <b>Добро пожаловать в Telegyou!</b> Тебе начислено +' + REF_WELCOME + ' ★ за вход по приглашению.').catch(() => {});
}
const refCut = (u, price) => { const r = u.ref && u.counted && users[u.ref]; if (!r) return; const cut = Math.floor(price * REF_PCT); if (cut > 0) { r.stars = (r.stars || 0) + cut; r.refEarn = (r.refEarn || 0) + cut; } };
const statBuy = (u, price) => { refCut(u, price); const t = ust(u); t.bought++; if (price > t.maxPaid) t.maxPaid = price; }; // лимитированный «Кубок поддержки»: 100 штук, цена 100 000 ★
const FIRST_GIFT = { id: 'g1', no: 1, m: 12, b: 15, p: 10, t: 4 }; // единственный: чёрный фон, мужские часы, мифический
const GIFT_CATALOG = { models: GMODELS.map(m => ({ e: m[1], n: m[2] })), tiers: GTIERS.map(t => ({ id: t[0], n: t[1], chance: t[2] })), bgs: GBGS.map(b => ({ n: b[0], c1: b[1], c2: b[2] })), pats: GPATS };
const rnd = n => Math.floor(Math.random() * n);
const SELL_MIN = 100, SELL_MAX = 10000000, SELL_FEE = 0.05; // игроки продают друг другу, 5% комиссии забирает рынок
function listings(viewer) { // подарки игроков, выставленные на продажу
  const out = [];
  for (const [pid, u] of Object.entries(users)) {
    if (u.banned) continue;
    for (const g of u.gifts || []) if (g.sale) out.push({ ...g, price: g.sale, seller: pid, sname: shownName(u), suser: u.username || '', own: pid === viewer });
  }
  return out.sort((a, b) => a.price - b.price || a.no - b.no).slice(0, 200);
}
function market() {
  if (!settings.market) settings.market = { on: true, price: MARKET_PRICE, next: 1, list: [] };
  const m = settings.market;
  if (!m.first) { // подарок №1 стоит на рынке первым, пока его не купят
    m.first = 'listed'; m.list = m.list.filter(g => g.no !== 1); if (m.next < 2) m.next = 2;
    m.list.unshift({ ...FIRST_GIFT }); dirty = true;
  }
  if (!m.ltd) { m.ltd = { sold: 0 }; dirty = true; }
  while (m.list.length < MARKET_SLOTS) { m.list.push(mintGift()); dirty = true; }
  return m;
}
function mintGift() {
  const m = settings.market;
  let r = Math.random() * 100, t = 0;
  for (; t < 4; t++) { r -= GTIERS[t][2]; if (r < 0) break; }
  const no = m.next++;
  return { id: 'g' + no, no, m: rnd(RANDOM_MODELS), b: t * 3 + rnd(3), p: rnd(RANDOM_PATS), t };
}
const photoOf = (pid, u) => u.ava ? '/aimg/' + pid + '?v=' + u.ava : (u.photo || '');
const showGift = u => (u.gifts || []).find(g => g.id === u.show) || null;
let EST = { t: 0, m: {} };
const TIER_MUL = [1, 1.6, 2.6, 5, 12];
function estTable() { // средняя цена сделок и лотов по модели и редкости
  if (Date.now() - EST.t < 15000) return EST.m;
  const acc = {}, add = (g, p) => { p = Number(p); if (!(p > 0)) return; const k = (g.ltd ? 'L' + (g.l || 0) : g.m + '_' + g.t); (acc[k] || (acc[k] = [])).push(p); };
  for (const u of Object.values(users)) for (const g of u.gifts || []) { if (g.sale) add(g, g.sale); if (g.paid) add(g, g.paid); }
  const m = settings.market; if (m) for (const g of m.list || []) add(g, g.price || m.price);
  const out = {}; for (const [k, a] of Object.entries(acc)) { a.sort((x, y) => x - y); out[k] = a[a.length >> 1]; }
  EST = { t: Date.now(), m: out }; return out;
}
function giftEst(g) {
  if (!g) return 0;
  const T = estTable();
  if (g.ltd) { const L = LTDS[g.l || 0]; return Math.max(L ? L.price : 0, T['L' + (g.l || 0)] || 0); }
  if (T[g.m + '_' + g.t]) return T[g.m + '_' + g.t];
  return Math.round(((settings.market && settings.market.price) || MARKET_PRICE) * (TIER_MUL[g.t] || 1) / 100) * 100;
}
const withEst = L => (L || []).map(g => ({ ...g, est: giftEst(g) }));
function marketView(id) {
  const m = market(), u = users[id]; dqAdd(u, 'm');
  return { on: m.on, price: m.price, fee: SELL_FEE, min: SELL_MIN, max: SELL_MAX, stars: u.stars || 0, list: m.list, p2p: listings(id), mine: withEst(u.gifts), show: u.show || null, hide: !!u.hideGifts, ltds: ltdView(m, id), ltd: { price: LTD.price, supply: LTD.supply, left: Math.max(0, LTD.supply - m.ltd.sold), no: m.ltd.sold + 1 }, catalog: GIFT_CATALOG };
}
async function buyGift(id, b) {
  const m = market(), u = users[id];
  if (!m.on) return [403, { error: 'off' }];
  const lk = b.id === 'ltd' ? 0 : /^ltd(\d+)$/.test(b.id) ? Number(RegExp.$1) : -1;
  if (lk >= 0 && lk < LTDS.length) {
    const L = LTDS[lk];
    if (!ltdOpen(L)) return [403, { error: 'closed' }];
    if (inAuction(m, lk)) return [409, { error: 'auction' }];
    if (ltdSold(m, lk) >= L.supply) return [404, { error: 'gone', ...marketView(id) }];
    if ((u.gifts || []).length >= GIFT_LIMIT) return [400, { error: 'limit' }];
    if ((u.stars || 0) < L.price) return [409, { error: 'poor' }];
    let no;
    if (lk === 0) no = ++m.ltd.sold; else { (m.ltd.s || (m.ltd.s = {})); no = m.ltd.s[lk] = (m.ltd.s[lk] || 0) + 1; }
    const g = { id: lk === 0 ? 'L' + no : 'L' + lk + '_' + no, no, ltd: 1, l: lk, m: L.m, b: L.b, p: L.p, t: 5 };
    u.stars -= L.price; statBuy(u, L.price);
    (u.gifts || (u.gifts = [])).push({ ...g, got: Date.now(), paid: L.price });
    if (!u.show) u.show = g.id;
    dirty = true; await save();
    winAnim(id, 'gift_bought', '🎁 Покупка: лимитированный подарок №' + no + ' за ' + L.price + ' ★. Он уже в твоём профиле.').catch(() => {});
    return [200, { ...marketView(id), bought: g.id }];
  }
  const i = m.list.findIndex(g => g.id === b.id);
  if (i < 0) return buyFromPlayer(id, b, m);

  if ((u.gifts || []).length >= GIFT_LIMIT) return [400, { error: 'limit' }];
  const g = m.list[i], price = g.price || m.price;
  if ((u.stars || 0) < price) return [409, { error: 'poor' }];
  u.stars -= price; statBuy(u, price);
  const { price: _pr, admin: _ad, ...gg } = g;
  (u.gifts || (u.gifts = [])).push({ ...gg, got: Date.now(), paid: price });
  if (!u.show) u.show = g.id;
  if (g.no === 1) m.first = 'sold';
  if (g.admin) m.list.splice(i, 1); else m.list.splice(i, 1, mintGift());
  dirty = true; await save();
  winAnim(id, 'gift_bought', '🎁 Покупка: подарок №' + g.no + ' за ' + price + ' ★. Он уже в твоём профиле.').catch(() => {});
  return [200, { ...marketView(id), bought: g.id }];
}
async function buyFromPlayer(id, b, m) {
  const u = users[id];
  let seller = null, k = -1;
  for (const [pid, x] of Object.entries(users)) { const j = (x.gifts || []).findIndex(g => g.id === b.id && g.sale); if (j >= 0) { seller = pid; k = j; break; } }
  if (!seller) return [404, { error: 'gone', ...marketView(id) }];
  if (seller === id) return [400, { error: 'own' }];
  const su = users[seller], price = su.gifts[k].sale;
  if ((u.gifts || []).length >= GIFT_LIMIT) return [400, { error: 'limit' }];
  if ((u.stars || 0) < price) return [409, { error: 'poor' }];
  const [g] = su.gifts.splice(k, 1); delete g.sale;
  u.stars -= price; su.stars = (su.stars || 0) + Math.floor(price * (1 - SELL_FEE)); statBuy(u, price); ust(su).sold++;
  winAnim(seller, 'gift_sold', '🤝 <b>' + html(shownName(u)) + '</b> купил твой подарок №' + g.no + ' за ' + price + ' ★. Тебе начислено ' + Math.floor(price * (1 - SELL_FEE)) + ' ★.').catch(() => {});
  (u.gifts || (u.gifts = [])).push({ ...g, got: Date.now(), paid: price });
  if (!u.show) u.show = g.id;
  dirty = true; await save();
  return [200, { ...marketView(id), bought: g.id }];
}
async function sellGift(id, b, on) {
  const u = users[id], g = (u.gifts || []).find(x => x.id === b.id);
  if (!g) return [404, { error: 'no gift' }];
  if (on) {
    if (!Number.isInteger(b.price) || b.price < SELL_MIN || b.price > SELL_MAX) return [400, { error: 'bad price' }];
    g.sale = b.price; if (u.show === g.id) delete u.show;
  } else delete g.sale;
  dirty = true; await save();
  return [200, marketView(id)];
}
async function hideGifts(id, b) {
  const u = users[id];
  if (b.on) u.hideGifts = true; else delete u.hideGifts;
  dirty = true; await save();
  return [200, marketView(id)];
}
async function burnGift(id, b) { // удалить подарок навсегда (нужно подтверждение confirm: true)
  const u = users[id], i = (u.gifts || []).findIndex(g => g.id === b.id);
  if (i < 0) return [404, { error: 'no gift' }];
  const g = u.gifts[i];
  if (g.sale) return [400, { error: 'on sale' }];
  if (b.confirm !== true) return [400, { error: 'confirm' }];
  u.gifts.splice(i, 1);
  if (u.show === g.id) delete u.show;
  if (u.shows) u.shows = u.shows.filter(x => x !== g.id);
  const tr = tradeStore(); for (const o of Object.values(tr.list)) if (o.give === g.id || o.want === g.id) delete tr.list[o.id]; // обмены с этим подарком отменяются
  dirty = true; await save();
  notify(id, '🗑 Подарок №' + g.no + ' удалён навсегда.', true);
  return [200, marketView(id)];
}
// ====== Бокс: один бокс с разными призами, приз выбирает только сервер, лента «кто что выбил» ======
let BOX_COST = Number(process.env.BOX_COST) || 1000;
// [название, звёзды, крутки, подарок, шанс из 1000, редкость 0..5, пиксели, очки рейтинга]
// шансы: 15 000 ★ — 10 %, пусто — 35 %. Средний выигрыш выше цены бокса — цену можно поднять через BOX_COST
const BOX_PRIZES = [['100 ★', 100, 0, 0, 150, 0, 0, 0], ['+50 пикселей', 0, 0, 0, 100, 0, 50, 0], ['+100 очков', 0, 0, 0, 80, 1, 0, 100], ['500 ★', 500, 0, 0, 80, 1, 0, 0], ['3 крутки', 0, 3, 0, 60, 1, 0, 0],
  ['1 000 ★', 1000, 0, 0, 40, 2, 0, 0], ['5 000 ★', 5000, 0, 0, 20, 3, 0, 0], ['Коллекционный подарок', 0, 0, 1, 20, 4, 0, 0], ['15 000 ★', 15000, 0, 0, 50, 5, 0, 0], ['Пусто', 0, 0, 0, 400, 0, 0, 0]];
const boxFeed = () => settings.boxFeed || (settings.boxFeed = []);
// ===== Coder: настройки мини-аппа из админ-панели =====
// [ключ, раздел, подпись, мин, макс, по умолчанию]. Значения хранятся в settings.cfg, по умолчанию берутся из кода
const CFG_DEF = [
  ['charges', 'Пиксели', 'Зарядов пикселей', 1, 100, MAX_CHARGES],
  ['regen', 'Пиксели', 'Секунд на один заряд', 5, 3600, REGEN_MS / 1000],
  ['stickerCd', 'Эмодзи', 'Пауза между эмодзи, сек', 0, 3600, STICKER_CD / 1000],
  ...STICKERS.map(([e, p], i) => ['st' + i, 'Стикеры', 'Цена «' + e + '», ★', 1, 100000, p]),
  ['tapPer', 'Хомик', 'Хомков за тап', 1, 100000, TAP.per],
  ['tapMax', 'Хомик', 'Максимум энергии', 10, 1000000, TAP.max],
  ['tapRegen', 'Хомик', 'Энергии в секунду', 1, 100000, TAP.regen],
  ['tapRate', 'Хомик', 'Тапов в секунду (защита)', 1, 60, TAP.rate],
  ['hamRate', 'Хомик', 'Хомков за 1 ★ при обмене', 10, 10000000, HAMX.rate],
  ['hamDay', 'Хомик', 'Лимит обмена, ★ в день', 0, 100000, HAMX.day],
  ['clubCost', 'Клубы', 'Цена создания клуба, ★', 0, 10000000, CLUB_COST],
  ['clubMax', 'Клубы', 'Мест в клубе', 2, 1000, CLUB_MAX],
  ['boxCost', 'Бокс', 'Цена бокса, ★', 1, 10000000, BOX_COST],
  ...BOX_PRIZES.map((p, i) => ['bw' + i, 'Бокс', 'Вес «' + p[0] + '» (из суммы всех весов)', 0, 100000, p[4]]),
];
const cfgVal = k => { const d = CFG_DEF.find(x => x[0] === k), v = (settings.cfg || {})[k]; return Number.isInteger(v) && v >= d[3] && v <= d[4] ? v : d[5]; };
function applyCfg() {
  MAX_CHARGES = cfgVal('charges'); REGEN_MS = cfgVal('regen') * 1000; STICKER_CD = cfgVal('stickerCd') * 1000;
  STICKERS.forEach((s, i) => { s[1] = cfgVal('st' + i); });
  HAMX.rate = cfgVal('hamRate'); HAMX.day = cfgVal('hamDay'); TAP.per = cfgVal('tapPer'); TAP.max = cfgVal('tapMax'); TAP.regen = cfgVal('tapRegen'); TAP.rate = cfgVal('tapRate');
  CLUB_COST = cfgVal('clubCost'); CLUB_MAX = cfgVal('clubMax'); BOX_COST = cfgVal('boxCost');
  BOX_PRIZES.forEach((p, i) => { p[4] = cfgVal('bw' + i); });
  // ивенты поверх настроек
  if (evOn('px2')) REGEN_MS = Math.round(REGEN_MS / 2);
  if (evOn('ham2')) TAP.per *= 2;
  if (evOn('stk')) STICKERS.forEach(s => { s[1] = Math.max(1, Math.ceil(s[1] / 2)); });
  if (evOn('box')) BOX_PRIZES.forEach(p => { if (p[0] === 'Пусто') p[4] = 0; else if (p[5] >= 3 && p[5] < 5) p[4] *= 2; }); // 15 000 ★ не трогаем — экономика
  // 15 000 ★ — всегда ровно BOX_JACK_PCT% (и в ивенты тоже), самый редкий приз
  const J = BOX_PRIZES.find(p => p[1] === 15000);
  if (J) { const rest = BOX_PRIZES.reduce((a, p) => a + (p === J ? 0 : p[4]), 0); J[4] = rest > 0 ? Math.max(1, Math.round(rest * BOX_JACK_PCT / (100 - BOX_JACK_PCT))) : 0; }
}
const BOX_JACK_PCT = 5;
const cfgView = () => ({ items: CFG_DEF.filter(([k]) => !/^club/.test(k) && k !== 'bw' + BOX_PRIZES.findIndex(p => p[1] === 15000)).map(([k, sec, label, min, max, def]) => ({ k, sec, label, min, max, def, val: cfgVal(k) })), jackPct: BOX_JACK_PCT, boxChances: BOX_PRIZES.map(p => ({ name: p[0], chance: Math.round(p[4] / boxTotal() * 1000) / 10 })) });
async function editCfg(b) {
  if (b.reset === true) { delete settings.cfg; applyCfg(); dirty = true; await save(); return [200, cfgView()]; }
  const set = b.set && typeof b.set === 'object' ? b.set : {}, next = { ...(settings.cfg || {}) };
  for (const [k, v] of Object.entries(set)) {
    const d = CFG_DEF.find(x => x[0] === k);
    if (!d) return [400, { error: 'bad key', k }];
    if (!Number.isInteger(v) || v < d[3] || v > d[4]) return [400, { error: 'bad number', k, min: d[3], max: d[4] }];
    if (v === d[5]) delete next[k]; else next[k] = v;
  }
  const old = settings.cfg; settings.cfg = next;
  if (BOX_PRIZES.every((p, i) => cfgVal('bw' + i) === 0)) { settings.cfg = old; return [400, { error: 'box empty' }]; }
  applyCfg(); dirty = true; await save();
  return [200, cfgView()];
}
function adminStats() {
  const all = Object.values(users), day = Date.now() - 24 * HOUR, sum = k => all.reduce((a, u) => a + (Number(u[k]) || 0), 0);
  return {
    users: all.length, online: [...seen.values()].filter(t => Date.now() - t < 30000).length, banned: all.filter(u => u.banned).length,
    newDay: all.filter(u => (u.joined || 0) > day).length, activeDay: all.filter(u => (u.lastIn || 0) > day).length,
    support: tickets().filter(t => t.status !== 'closed').length, supportNew: tickets().filter(t => t.ua).length,
    stars: sum('stars'), spins: sum('spins'), ham: sum('ham'), gifts: all.reduce((a, u) => a + (u.gifts || []).length, 0),
    boxOpens: boxFeed().length, game: settings.game !== false,
    lastCast: settings.lastCast || null, onl: (settings.onl || []).slice(-144), feed: adminFeed(),
  };
}
// онлайн за сутки: точка раз в 10 минут
function onlTick() {
  const o = settings.onl || (settings.onl = []), now = Date.now(), n = [...seen.values()].filter(t => now - t < 60000).length;
  if (!o.length || now - o[o.length - 1][0] >= 10 * 60000) { o.push([now, n]); while (o.length > 144) o.shift(); dirty = true; }
}
// последние события: бокс, новые игроки, поддержка, жалобы, промокоды
function adminFeed() {
  const ev = [], nm = pid => users[pid] ? shownName(users[pid]) : String(pid);
  for (const x of boxFeed().slice(-15)) ev.push({ t: x.t, e: '🎁', title: x.name + ' выбил «' + x.prize + '»', sub: 'Бокс' });
  for (const [k, u] of Object.entries(users)) if (u.joined && Date.now() - u.joined < 7 * 86400000) ev.push({ t: u.joined, e: '👋', title: shownName(u) + (u.username ? ' @' + u.username : '') + ' — новый игрок', sub: u.src ? 'по ссылке «' + u.src + '»' : u.ref ? 'по приглашению' : 'Новые игроки' });
  for (const t of tickets()) ev.push({ t: t.t || t.upd || 0, e: '🛟', title: 'Обращение №' + t.id + ' · ' + t.topic, sub: 'Поддержка · ' + nm(t.uid) });
  for (const r of Object.values(reportStore().list)) if (r.status === 'open') ev.push({ t: r.created, e: '🚩', title: 'Жалоба на ' + nm(r.pid), sub: 'Жалобы · от ' + nm(r.from) });
  for (const p of Object.values(promoStore())) for (const x of p.uses.slice(-5)) ev.push({ t: x.t, e: '🎟', title: x.name + ' ввёл ' + p.code, sub: 'Промокоды' });
  return ev.filter(x => x.t).sort((a, b) => b.t - a.t).slice(0, 15);
}
let castBusy = false;
async function castSay(k, text) { // сначала с разметкой (<b>, ссылки), при ошибке разметки — простым текстом
  try { await sayPlay(k, text, { parse_mode: 'HTML', disable_web_page_preview: true }); }
  catch (e) { if (/parse|entities|tag/i.test(e.message)) await sayPlay(k, text.replace(/<[^>]*>/g, ''), {}); else throw e; }
}
async function broadcast(b) { // рассылка всем игрокам через бота
  const text = String(b.text || '').trim().slice(0, 3500);
  if (!text) return [400, { error: 'empty' }];
  if (b.confirm !== true) return [400, { error: 'confirm' }];
  const c = settings.cast;
  if (c && c.i < c.ids.length && Date.now() - c.t < 3 * 3600000) return [409, { error: 'busy', left: c.ids.length - c.i }];
  const ids = Object.keys(users).filter(k => !users[k].banned && (b.all === true || !users[k].notifyOff));
  settings.cast = { text, ids, i: 0, ok: 0, t: Date.now() };
  settings.lastCast = { t: Date.now(), n: ids.length, text: text.slice(0, 120), ok: 0 };
  plog(OWNER_ID, '📣', 'Рассылка: ' + text.slice(0, 60), 'admin');
  dirty = true; await save();
  if (!SERVERLESS) setTimeout(() => castRun(0).catch(() => {}), 50);
  return [200, { queued: ids.length }];
}
function castDone() { const c = settings.cast; if (c && c.i >= c.ids.length) { if (settings.lastCast) { settings.lastCast.ok = c.ok; settings.lastCast.done = Date.now(); } delete settings.cast; } }
async function castRun() { // Render: шлём всё по очереди, прогресс сохраняется (после перезапуска продолжит)
  if (castBusy) return; castBusy = true;
  try {
    while (settings.cast && settings.cast.i < settings.cast.ids.length) {
      const c = settings.cast, k = c.ids[c.i++];
      try { await castSay(k, c.text); c.ok++; } catch (e) {}
      if (settings.lastCast) settings.lastCast.ok = c.ok;
      dirty = true; await new Promise(r => setTimeout(r, 40));
    }
    castDone(); dirty = true;
  } finally { castBusy = false; }
  save().catch(() => {});
}
async function castChunk() { // Vercel: после ответа отправляем кусок рассылки; номера забираем заранее, чтобы никому не прислать дважды
  const c = settings.cast; if (!c || c.i >= c.ids.length || castBusy) return;
  castBusy = true;
  try {
    const from = c.i, to = Math.min(c.ids.length, from + 60); c.i = to; dirty = false;
    if (!(await saveVer().catch(() => false))) return;
    let ok = 0; const t0 = Date.now();
    for (let j = from; j < to; j++) { if (Date.now() - t0 > 9000) break; try { await castSay(c.ids[j], c.text); ok++; } catch (e) {} await new Promise(r => setTimeout(r, 35)); }
    for (let a = 0; a < 4; a++) {
      await loadVer();
      if (settings.cast) settings.cast.ok = (settings.cast.ok || 0) + ok;
      if (settings.lastCast) settings.lastCast.ok = (settings.lastCast.ok || 0) + ok;
      castDone(); dirty = false;
      if (await saveVer().catch(() => false)) break;
    }
  } finally { castBusy = false; }
}

const boxTotal = () => BOX_PRIZES.reduce((a, p) => a + p[4], 0) || 1;
const boxView = id => ({ cost: BOX_COST, stars: users[id].stars || 0, prizes: BOX_PRIZES.map((p, i) => ({ i, name: p[0], chance: Math.round(p[4] / boxTotal() * 1000) / 10, rare: p[5] })), feed: boxFeed().slice(-20).reverse() });
async function openBox(id) {
  const u = users[id]; u.stars = Number(u.stars) || 0;
  if (u.stars < BOX_COST) return [409, { error: 'poor', cost: BOX_COST }];
  u.stars -= BOX_COST;
  let roll = crypto.randomInt(boxTotal()), i = 0;
  while (roll >= BOX_PRIZES[i][4]) roll -= BOX_PRIZES[i++][4];
  const P = BOX_PRIZES[i]; let gift = null;
  if (P[1]) u.stars += P[1];
  if (P[2]) u.spins = (u.spins || 0) + P[2];
  if (P[6]) u.pxb = (u.pxb || 0) + P[6]; // бонусные пиксели: ставятся на поле, когда закончились обычные заряды
  if (P[7]) u.bonus = (u.bonus || 0) + P[7];
  if (P[3]) { if ((u.gifts || []).length < GIFT_LIMIT) { market(); gift = mintGift(); (u.gifts || (u.gifts = [])).push({ ...gift, got: Date.now(), paid: 0 }); if (!u.show) u.show = gift.id; } else u.stars += 5000; }
  const feed = boxFeed(); feed.push({ name: shownName(u), prize: P[0], rare: P[5], t: Date.now() }); if (feed.length > 50) feed.splice(0, feed.length - 50);
  dirty = true; await save();
  if (P[0] !== 'Пусто' && BOX_ANIM[P[0]]) winAnim(id, BOX_ANIM[P[0]], (P[1] >= 15000 ? '👑 <b>ДЖЕКПОТ!</b> ' : '🎁 ') + '<b>' + html(shownName(u)) + '</b>, бокс: ты выбил <b>' + html(P[0]) + '</b>!' + (P[1] ? '\nЗвёзды уже на балансе.' : P[3] ? '\nПодарок уже в твоём профиле.' : ''), P[5] < 2).catch(() => {});
  return [200, { ...boxView(id), win: i, prize: P[0], gift, pxb: u.pxb || 0 }];
}
const PIN_MAX = 3;
const showsOf = u => (u.shows || []).map(id => (u.gifts || []).find(g => g.id === id && !g.sale)).filter(Boolean).slice(0, PIN_MAX);
async function pinGift(id, b) { // до трёх подарков крутятся вокруг аватара и дают фон профилю
  const u = users[id], g = (u.gifts || []).find(x => x.id === b.id);
  if (!g) return [404, { error: 'no gift' }];
  let list = showsOf(u).map(x => x.id).filter(x => x !== b.id);
  if (b.on) { if (g.sale) return [400, { error: 'on sale' }]; if (list.length >= PIN_MAX) return [409, { error: 'max', max: PIN_MAX }]; list.push(b.id); }
  u.shows = list; dirty = true; await save();
  return [200, { ...marketView(id), shows: withEst(showsOf(u)) }];
}
async function showGiftSet(id, b) {
  const u = users[id];
  if (b.id === null || b.id === '') delete u.show;
  else if ((u.gifts || []).some(g => g.id === b.id && g.sale)) return [400, { error: 'on sale' }];
  else if ((u.gifts || []).some(g => g.id === b.id)) u.show = b.id;
  else return [404, { error: 'no gift' }];
  dirty = true; await save();
  return [200, marketView(id)];
}

// ====== Админка: подарки от имени бота и изъятие подарков ======
function adminGifts(pid) {
  const u = users[pid]; if (!u) return null;
  return { gifts: withEst(u.gifts) };
}
async function adminGiftTake(b) {
  const u = users[String(b.pid)]; if (!u) return [404, { error: 'no player' }];
  const i = (u.gifts || []).findIndex(g => g.id === b.id);
  if (i < 0) return [404, { error: 'no gift' }];
  u.gifts.splice(i, 1); if (u.show === b.id) delete u.show; dirty = true; await save();
  return [200, adminGifts(String(b.pid))];
}
function adminMarketView() { const m = market(); return { price: m.price, list: m.list, catalog: GIFT_CATALOG, ltd: m.ltd.sold }; }
async function adminMarketItem(b) {
  const m = market();
  if (b.action === 'add') {
    const ok = (v, n) => Number.isInteger(v) && v >= 0 && v < n;
    if (!ok(b.m, GMODELS.length) || !ok(b.b, GBGS.length) || !ok(b.p, GPATS.length)) return [400, { error: 'bad gift' }];
    if (!Number.isInteger(b.price) || b.price < 1 || b.price > 1e7) return [400, { error: 'bad price' }];
    const t = b.b < 15 ? Math.floor(b.b / 3) : b.b === 15 ? 4 : 5, no = m.next++;
    m.list.unshift({ id: 'g' + no, no, m: b.m, b: b.b, p: b.p, t, price: b.price, admin: 1 });
  } else {
    const i = m.list.findIndex(g => g.id === b.id); if (i < 0) return [404, { error: 'no gift' }];
    if (b.action === 'price') { if (!Number.isInteger(b.price) || b.price < 1 || b.price > 1e7) return [400, { error: 'bad price' }]; m.list[i].price = b.price; }
    else if (b.action === 'remove') { m.list.splice(i, 1); }
    else return [400, { error: 'bad action' }];
  }
  market(); dirty = true; await save();
  return [200, adminMarketView()];
}
async function editMarket(b) {
  const m = market();
  if (typeof b.on === 'boolean') m.on = b.on;
  if (b.price !== undefined) { if (!Number.isInteger(b.price) || b.price < 1 || b.price > 1e7) return [400, { error: 'bad price' }]; m.price = b.price; }
  if (b.refill) m.list = m.first === 'sold' ? [] : [m.list.find(g => g.no === 1)].filter(Boolean);
  if (b.give) {
    const pid = String(b.give.pid);
    if (!Object.hasOwn(users, pid)) return [404, { error: 'no player' }];
    const u = users[pid], g = mintGift();
    (u.gifts || (u.gifts = [])).push({ ...g, got: Date.now(), paid: 0 });
    if (!u.show) u.show = g.id;
    const gm = GIFT_CATALOG.models[g.m] || { n: 'Подарок', e: '🎁' };
    winAnim(pid, 'admin_gift', '🎁 <b>' + html(shownName(u)) + '</b>, тебе подарок от команды Telegyou: <b>' + html(gm.e + ' ' + gm.n) + ' №' + g.no + '</b>. Он уже в твоём профиле.').catch(() => {});
  }
  market(); dirty = true; await save();
  return [200, { on: m.on, price: m.price, left: m.list.length }];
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
  winAnim(id, 'advent', '🎄 <b>Адвент, ' + day + ' декабря</b>: +' + got + ' ★' + (gotSpins ? ' и ' + gotSpins + ' круток' : '') + (milestone ? ' (бонус за серию!)' : '') + '. Звёзды уже на балансе.').catch(() => {});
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
const PRIZES = [[5, 0, 220], [20, 0, 150], [0, 0, 240], [40, 0, 80], [10, 0, 200], [100, 0, 35], [0, 3, 70], [300, 0, 5]].map(([stars, spins, w]) => ({ stars, spins, w })); // шанс w из 1000
const MIN_COST = 20; // дешевле нельзя: в среднем крутка возвращает около 15 звёзд, и их можно было бы накручивать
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
  if (prize.stars || prize.spins) winAnim(id, prize.spins ? 'wheel_spins' : 'wheel_' + prize.stars, '🎰 <b>' + html(shownName(u)) + '</b>, рулетка: ' + [prize.stars ? '<b>+' + prize.stars + ' ★</b>' : '', prize.spins ? '<b>+' + prize.spins + ' крутки</b>' : ''].filter(Boolean).join(' и ') + '. Уже на балансе.', prize.stars < 100).catch(() => {});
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
const ADMIN_HASH = process.env.ADMIN_CODE ? sha(process.env.ADMIN_CODE) : Buffer.from('dbee6d2717d4a28b237c86658918f0be8b169d8ea393ee37915991e6b310953a', 'hex');
// Токен админа подписан ключом сервера — работает и на Vercel, где память между вызовами не хранится
const SES_KEY = crypto.createHash('sha256').update('ses:' + (TOKEN || '') + ':' + ADMIN_HASH.toString('hex')).digest();
function sesOf(t) { const m = /^(\d{1,20})\.(\d{10,16})\.([0-9a-f]{64})$/.exec(String(t || '')); if (!m) return null; const sig = crypto.createHmac('sha256', SES_KEY).update(m[1] + '.' + m[2]).digest(); return crypto.timingSafeEqual(sig, Buffer.from(m[3], 'hex')) ? { id: m[1], until: +m[2] } : null; }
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
  const until = now + SESSION, body = id + '.' + until;
  return [200, { token: body + '.' + crypto.createHmac('sha256', SES_KEY).update(body).digest('hex') }];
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
  const grant = {};
  for (const k of ['score', 'bonus', 'stars', 'spins'])
    if (b[k] !== undefined) {
      if (!Number.isInteger(b[k]) || b[k] < 0 || b[k] > 1e9) return [400, { error: 'bad number' }];
      if (b[k] > (u[k] || 0)) grant[k] = b[k] - (u[k] || 0);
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
  notifyGrant(pid, grant);
  return [200, { ok: true }];
}

// ====== Журнал действий игроков и счётчики для Coder ======
const PLOG_MAX = 700;
function plog(id, e, x, k) {
  try {
    const L = settings.plog || (settings.plog = []);
    L.push({ t: Date.now(), id: String(id), e, x: String(x).slice(0, 140), k: k || 'game' });
    if (L.length > PLOG_MAX) L.splice(0, L.length - PLOG_MAX);
    dirty = true;
  } catch (e2) {}
}
function pcnt(id, key, n) { const u = users[id]; if (!u) return; const c = u.cnt || (u.cnt = {}); c[key] = (c[key] || 0) + (n || 1); }
const fmtN = n => String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
function wrapLog(name, fn, on) { // оборачиваем обработчик: если ответ 200 — пишем в журнал
  return async function (...a) { const r = await fn(...a); try { if (r && r[0] === 200) { on(r[1] || {}, ...a); dirty = true; if (!SERVERLESS) save().catch(() => {}); } } catch (e) { console.error('Журнал ' + name + ':', e.message); } return r; };
}
const gName = g => { if (!g) return 'подарок'; if (g.ltd) return (LTDS[g.l || 0] || {}).name || 'Лимитка'; return ((GMODELS[g.m] || [])[2] || 'Подарок') + ' #' + g.no; };
openBox = wrapLog('box', openBox, (r, id) => { pcnt(id, 'box'); plog(id, '📦', 'Бокс: ' + r.prize, 'game'); });
spin = wrapLog('spin', spin, (r, id) => { pcnt(id, 'wheel'); const p = r.prize || {}; plog(id, '🎡', 'Рулетка (' + ({ free: 'бесплатно', bonus: 'крутка', paid: 'за ★' }[r.kind] || r.kind) + '): ' + (p.stars ? '+' + p.stars + ' ★' : p.spins ? '+' + p.spins + ' крутки' : 'пусто'), 'game'); });
buyGift = wrapLog('buy', buyGift, (r, id) => { pcnt(id, 'buy'); const g = (users[id].gifts || []).find(x => x.id === r.bought); plog(id, '🛒', 'Купил ' + gName(g) + (g && g.paid ? ' за ' + fmtN(g.paid) + ' ★' : ''), 'market'); });
sellGift = wrapLog('sell', sellGift, (r, id, b, on) => { pcnt(id, on ? 'sell' : 'unsell'); const g = (users[id].gifts || []).find(x => x.id === b.id); plog(id, on ? '💰' : '↩️', (on ? 'Выставил ' : 'Снял с продажи ') + gName(g) + (on && g && g.sale ? ' за ' + fmtN(g.sale) + ' ★' : ''), 'market'); });
burnGift = wrapLog('burn', burnGift, (r, id) => { pcnt(id, 'burn'); plog(id, '🗑', 'Удалил подарок навсегда', 'market'); });
usePromo = wrapLog('promo', usePromo, (r, id, b) => { pcnt(id, 'promo'); plog(id, '🎟', 'Промокод ' + String(b.code || '').toUpperCase().slice(0, 24), 'game'); });
openDay = wrapLog('advent', openDay, (r, id, day) => { pcnt(id, 'adv'); plog(id, '🎄', 'Адвент: день ' + day + (r.got ? ' · +' + fmtN(r.got) + ' ★' : ''), 'game'); });
sendReport = wrapLog('report', sendReport, (r, id, b) => { pcnt(id, 'rep'); pcnt(String(b.pid), 'reported'); plog(id, '🚩', 'Жалоба на ' + (users[b.pid] ? shownName(users[b.pid]) : b.pid), 'social'); });
hamExchange = wrapLog('ham', hamExchange, (r, id) => { pcnt(id, 'hamx'); plog(id, '🐹', 'Обмен хомков: +' + r.got + ' ★', 'game'); });
setBanner = wrapLog('banner', setBanner, (r, id) => { pcnt(id, 'banner'); plog(id, '🖼', 'Сменил баннер профиля', 'social'); });
placeSticker = wrapLog('sticker', placeSticker, (r, id) => { pcnt(id, 'sticker'); plog(id, '😂', 'Поставил стикер на поле', 'game'); });
requestWithdraw = wrapLog('withdraw', requestWithdraw, (r, id) => { plog(id, '💸', 'Заявка на вывод', 'market'); });
worldSend = wrapLog('world', worldSend, (r, id, text) => { pcnt(id, 'world'); plog(id, '🌍', 'Мировой чат: ' + String(text || '').slice(0, 60), 'social'); });
setFriend = wrapLog('friend', setFriend, (r, id, b) => { if (b.on) { pcnt(id, 'friend'); plog(id, '🤝', 'Добавил в друзья ' + (users[b.pid] ? shownName(users[b.pid]) : ''), 'social'); } });
auctionBid = wrapLog('auction', auctionBid, (r, id, b) => { pcnt(id, 'bid'); plog(id, '🔨', 'Ставка на аукционе' + (b.amount ? ': ' + fmtN(b.amount) + ' ★' : ''), 'market'); });
editPlayer = wrapLog('admin player', editPlayer, (r, b) => { const pid = String(b.id), ch = []; if (typeof b.banned === 'boolean') ch.push(b.banned ? 'бан' : 'разбан'); for (const k of ['stars', 'spins', 'score', 'bonus']) if (b[k] !== undefined) ch.push({ stars: '★', spins: 'крутки', score: 'пиксели', bonus: 'бонус' }[k] + ' = ' + fmtN(b[k])); if (Array.isArray(b.badges)) ch.push('роли'); if (typeof b.name === 'string') ch.push('ник'); plog(pid, '🛠', 'Coder изменил: ' + (ch.join(', ') || 'профиль'), 'admin'); });
adminReport = wrapLog('admin report', adminReport, (r, b) => { const st = reportStore(), x = st.list[String(b.id)]; if (x && b.action !== 'dismiss' && b.action !== 'resolve') plog(x.pid, b.action === 'ban' ? '⛔' : '🔇', 'Coder по жалобе: ' + (b.action === 'ban' ? 'бан' : 'мут на час'), 'admin'); });
const loginNote0 = loginNote;
loginNote = function (id, u) { try { pcnt(id, 'login'); const isNew = Date.now() - (u.joined || 0) < 10 * 60000 && !(u.cnt && u.cnt.login > 1); plog(id, isNew ? '🆕' : '👋', isNew ? 'Новый игрок' + (u.src ? ' по ссылке «' + u.src + '»' : u.ref ? ' по приглашению' : '') : 'Зашёл в игру', 'in'); } catch (e) {} return loginNote0(id, u); };

function adminLog(b) {
  const q = String(b.q || '').trim().toLowerCase().replace(/^@/, ''), k = String(b.k || ''), pid = b.id ? String(b.id) : '';
  let L = (settings.plog || []).slice().reverse();
  if (pid) L = L.filter(x => x.id === pid);
  if (k) L = L.filter(x => x.k === k);
  const nm = id => users[id] ? shownName(users[id]) : id, un = id => users[id] && users[id].username || '';
  if (q) L = L.filter(x => x.id.includes(q) || (nm(x.id) + ' ' + un(x.id) + ' ' + x.x).toLowerCase().includes(q));
  const total = L.length;
  return { total, all: (settings.plog || []).length, list: L.slice(0, Number(b.n) > 0 ? Math.min(400, Number(b.n)) : 150).map(x => ({ ...x, name: nm(x.id), un: un(x.id) })) };
}
function adminPlayerStats(b) {
  const pid = String(b.id), u = users[pid]; if (!u) return [404, { error: 'no player' }];
  const pts = Object.entries(users).filter(([, x]) => !x.banned).map(([k2, x]) => [k2, points(x)]).sort((a, c) => c[1] - a[1]);
  const rank = pts.findIndex(x => x[0] === pid) + 1;
  const hamList = Object.entries(users).filter(([, x]) => (x.ham || 0) > 0 && !x.banned).sort((a, c) => c[1].ham - a[1].ham);
  const gl = u.gifts || [], t = ust(u), c = u.cnt || {};
  const rep = Object.values(reportStore().list).filter(r => r.pid === pid);
  const adv = u.adv && Array.isArray(u.adv.days) ? u.adv.days.length : 0;
  return [200, {
    id: pid, name: shownName(u), username: u.username || '', joined: u.joined || 0, last: Math.max(seen.get(pid) || 0, u.lastIn || 0), online: Date.now() - (seen.get(pid) || 0) < 30000,
    banned: !!u.banned, muted: (u.mute || 0) > Date.now(), badges: badgesOf(pid, u), ref: u.ref || '', src: u.src || '',
    stars: Number(u.stars) || 0, spins: u.spins || 0, score: u.score || 0, bonus: u.bonus || 0, points: points(u), rank: rank || null, players: pts.length,
    invited: u.invited || 0, pxb: u.pxb || 0, ham: u.ham || 0, hamRank: (hamList.findIndex(x => x[0] === pid) + 1) || null,
    gifts: gl.length, giftsValue: gl.reduce((a, g) => a + giftEst(g), 0), onSale: gl.filter(g => g.sale).length, ltd: gl.filter(g => g.ltd).length,
    bought: t.bought || 0, sold: t.sold || 0, maxPaid: t.maxPaid || 0, spent: gl.reduce((a, g) => a + (g.paid || 0), 0),
    friends: (u.friends || []).length, banner: !!u.banner, adv, reportsOn: rep.length, reportsOpen: rep.filter(r => r.status === 'open').length,
    cnt: c, log: adminLog({ id: pid, n: 60 }).list
  }];
}

async function adminRoute(path, b, id) {
  if (path === '/admin/log') return [200, adminLog(b)];
  if (path === '/admin/player/stats') return adminPlayerStats(b);
  if (path === '/admin/login') return login(id, b.code);
  const ses = sesOf(b.token);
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
  if (path === '/admin/config') return b.set || b.reset ? editCfg(b) : [200, cfgView()];
  if (path === '/admin/stats') return [200, adminStats()];
  if (path === '/admin/support') return [200, supAdminList(b)];
  if (path === '/admin/events') return [200, { ...eventsView(), defs: EVENTS, all: evList().slice(-20).reverse().map(e => ({ ...e, ...EVENTS[e.type] })) }];
  if (path === '/admin/events/start') return eventStart(b);
  if (path === '/admin/events/stop') return eventStop(b);
  if (path === '/admin/refs') { await findBotName(); return [200, refsView(typeof b.tag === 'string' ? b.tag : '')]; }
  if (path === '/admin/refs/src') { await findBotName(); return refSrc(b); }
  if (path === '/admin/backup') return [200, bkView()];
  if (path === '/admin/backup/make') return makeBackup(b.note, 'admin').then(m => [200, { made: m, ...bkView() }]);
  if (path === '/admin/backup/restore') { if (b.confirm !== true || !Number.isInteger(b.slot)) return [400, { error: 'confirm' }]; return restoreBackup(b.slot); }
  if (path === '/admin/backup/send') return bkSend(b.slot === 'now' ? 'now' : Number(b.slot));
  if (path === '/admin/backup/upload') return bkUpload(b);
  if (path === '/admin/backup/download') { if (!Number.isInteger(b.slot)) return [400, { error: 'slot' }]; return getRow(b.slot).then(d => d ? [200, d] : [404, { error: 'no backup' }]); }
  if (path === '/admin/support/open') return supAdmin(b, 'open');
  if (path === '/admin/support/reply') return supAdmin(b, 'reply');
  if (path === '/admin/support/status') return supAdmin(b, 'status');
  if (path === '/admin/broadcast') return broadcast(b);
  if (path === '/admin/advent') return editAdvent(b);
  if (path === '/admin/wheel') return editWheel(b);
  if (path === '/admin/payouts') return adminPayouts(b);
  if (path === '/admin/mines') return editMines(b);
  if (path === '/admin/market') return editMarket(b);
  if (path === '/admin/reports') return [200, adminReports()];
  if (path === '/admin/report') return adminReport(b);
  if (path === '/admin/backup') { try { await sendBackup(true); return [200, { ok: 1, users: Object.keys(users).length }]; } catch (e) { return [502, { error: String(e.message).slice(0, 120) }]; } }
  if (path === '/admin/world') return [200, { msgs: ((settings.world || {}).m || []).slice(-100).reverse().map(x => ({ f: x.f, n: x.n, t: x.t, x: x.x, muted: !!(users[x.f] && users[x.f].mute > Date.now()) })) }];
  if (path === '/admin/world/del') { const w = settings.world; if (w) { w.m = w.m.filter(x => !(x.t === b.t && x.f === String(b.f))); dirty = true; await save(); } return [200, { ok: 1 }]; }
  if (path === '/admin/mute') {
    const u = users[String(b.pid)]; if (!u) return [404, { error: 'no player' }];
    const mins = Math.max(0, Math.min(43200, Number(b.minutes) || 0));
    if (mins) { u.mute = Date.now() + mins * 60000; say(String(b.pid), '🔇 Тебе ограничили мировой чат на ' + mins + ' мин.').catch(() => {}); } else delete u.mute;
    dirty = true; await save(); return [200, { ok: 1, until: u.mute || 0 }];
  }
  if (path === '/admin/gifts') { const r = adminGifts(String(b.pid)); return r ? [200, r] : [404, { error: 'no player' }]; }
  if (path === '/admin/gift/take') return adminGiftTake(b);
  if (path === '/admin/market/view') return [200, adminMarketView()];
  if (path === '/admin/market/item') return adminMarketItem(b);
  if (path === '/admin/promos') return [200, adminPromos()];
  if (path === '/admin/promo') return adminPromo(b);
  if (path === '/admin/clubs' || path === '/admin/club') return [410, { error: 'removed' }];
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
  applyCfg();
  const path = req.url.split('?')[0];
  // адрес мини-аппа для кнопки «Войти в игру» узнаём из запросов самого приложения
  if (req.method === 'POST' && !process.env.APP_URL && settings && !settings.appUrl) { const o = String(req.headers.origin || ''); if (/^https:\/\/[a-z0-9.-]+$/i.test(o) && !/telegram\.org|t\.me|localhost|127\.0\./i.test(o)) { settings.appUrl = o; dirty = true; } }
  if (req.method === 'OPTIONS') return send(res, 204, '');
  // Бот через webhook (нужно на Vercel): адрес /tg/<секрет>. Включить: открыть /setup?code=ПАРОЛЬ_АДМИНКИ
  if (req.method === 'POST' && path === '/tg/' + HOOK) {
    let raw = ''; req.on('data', c => { raw += c; if (raw.length > 300000) req.destroy(); });
    req.on('end', () => { let up; try { up = JSON.parse(raw); } catch { return send(res, 200, { ok: true }); }
      onUpdate(up).catch(e => console.error('Бот:', e.message)).finally(() => send(res, 200, { ok: true })); });
    return;
  }
  if (req.method === 'GET' && path === '/setup') {
    const q = new URLSearchParams(req.url.split('?')[1] || ''), now = Date.now();
    if (setupFails.filter(t => now - t < HOUR).length >= 10) return send(res, 429, { error: 'locked' });
    if (!crypto.timingSafeEqual(sha(q.get('code') || ''), ADMIN_HASH)) { setupFails.push(now); return send(res, 403, { error: 'wrong code' }); }
    const host = req.headers['x-forwarded-host'] || req.headers.host, url = 'https://' + host + '/tg/' + HOOK;
    const call = q.get('off') ? api('deleteWebhook', {}) : api('setWebhook', { url, allowed_updates: ['message', 'callback_query', 'my_chat_member', 'chat_join_request'] });
    return call.then(() => send(res, 200, { ok: true, webhook: q.get('off') ? 'выключен' : 'https://' + host + '/tg/…', note: q.get('off') ? 'бот снова может работать через Render' : 'бот теперь получает сообщения через этот сервер' }))
      .catch(e => send(res, 500, { error: e.message }));
  }
  // кнопка «Играть» в боте → на этот адрес (новая версия) + метка сборки, чтобы Telegram не показывал старую из кэша
  if (req.method === 'GET' && path === '/setmenu') {
    const q = new URLSearchParams(req.url.split('?')[1] || ''), now = Date.now();
    if (setupFails.filter(t => now - t < HOUR).length >= 10) return send(res, 429, { error: 'locked' });
    if (!crypto.timingSafeEqual(sha(q.get('code') || ''), ADMIN_HASH)) { setupFails.push(now); return send(res, 403, { error: 'wrong code' }); }
    const host = req.headers['x-forwarded-host'] || req.headers.host, url = 'https://' + host + '/?v=' + BUILD;
    settings.appUrl = 'https://' + host; dirty = true; save();
    return api('setChatMenuButton', { menu_button: { type: 'web_app', text: q.get('text') || 'Играть', web_app: { url } } })
      .then(() => send(res, 200, { ok: true, menu: url, note: 'Кнопка бота теперь открывает эту версию. Закрой и снова открой бота в Telegram.' }))
      .catch(e => send(res, 500, { error: e.message }));
  }
  // рассылка: следующий кусок (на Vercel сервер вызывает это сам)
  if (req.method === 'GET' && path === '/cast/tick') { const c = settings.cast; return send(res, 200, { left: c ? c.ids.length - c.i : 0 }); }
  // проверка после обновления: откуда сервер взял данные и сколько игроков (без секретов)
  if (req.method === 'GET' && path === '/status') {
    const all = Object.values(users || {});
    return send(res, 200, { ok: true, version: '2.0', build: BUILD, host: SERVERLESS ? 'vercel' : 'render', db: pool ? 'postgres' : DB_URL ? 'supabase ' + DB_URL.replace(/^https?:\/\//, '').split('.')[0] : 'файл (БАЗА НЕ ПОДКЛЮЧЕНА)',
      key: KEY_ROLE, loaded: LOADINFO.from, players: all.length, stars: all.reduce((a, u) => a + (Number(u.stars) || 0), 0), pixels: board.filter(c => c !== '0').length, bot: botName || '', owner: OWNER_ID });
  }
  if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
    try { const page = fs.readFileSync(__dirname + '/index.html', 'utf8').replace('<head>', '<head><script>window.API_SAME=1</script>'); res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store, max-age=0' }); return res.end(page); } catch (e) { /* нет index.html — обычный ответ ниже */ }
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
  const aimg = req.method === 'GET' && /^\/aimg\/(\d{1,20})$/.exec(path);
  if (aimg) {
    const au = users[aimg[1]], m = au && au.aimg && /^data:(image\/[a-z]+);base64,(.+)$/.exec(au.aimg);
    if (!m) return send(res, 404, { error: 'not found' });
    res.writeHead(200, { 'Content-Type': m[1], 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=3600' });
    return res.end(Buffer.from(m[2], 'base64'));
  }
  const cimg = req.method === 'GET' && /^\/cimg\/(c\d{1,9})$/.exec(path);
  if (cimg) {
    const cc = clubStore().list[cimg[1]], m = cc && cc.img && /^data:(image\/[a-z]+);base64,(.+)$/.exec(cc.img);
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
  const limit = path === '/admin/backup/upload' ? 25000000 : ['/news/add', '/admin/news/add', '/admin/news/save'].includes(path) ? 750000 : path === '/profile/banner' ? 450000 : 10000; // с фото запрос больше, свой бэкап — до 25 МБ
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
      return adminRoute(path, b, id).then(([code, body]) => send(res, code, body)).catch(e => { console.error('Админка:', path, e.message); send(res, 500, { error: 'admin', detail: String(e.message || e).slice(0, 180) }); });

    if (path === '/online') {
      seen.set(id, now);
      const fresh = now - (u.lastIn || 0) > LOGIN_GAP; u.lastIn = now;
      if (fresh) { dirty = true; loginNote(id, u); }
      for (const [k, t] of seen) if (now - t > 25000) seen.delete(k);
      return send(res, 200, { online: seen.size, game: settings.game, note: settings.note, stars: u.stars || 0, ham: u.ham || 0, notify: !u.notifyOff, login: fresh, support: supUnread(id), events: eventsView(), cfg: { charges: MAX_CHARGES, regen: REGEN_MS }, pxb: u.pxb || 0 });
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
        if (u.n < 1 && now - u.t < REGEN_MS - 3000) {
          if (!(u.pxb > 0)) return send(res, 429, { error: 'no charges', pxb: 0 });
          u.pxb--; // бонусный пиксель из бокса
        } else {
          if (u.n < 1) { u.n = MAX_CHARGES; u.t = now; }
          u.n--;
        }
        u.score++; progress(u, 'hp'); dqAdd(u, 'p');
        if (u.ref && !u.counted && users[u.ref]) { users[u.ref].invited = (users[u.ref].invited || 0) + 1; progress(users[u.ref], 'hf'); u.counted = true; refReward(u.ref, id); }
      }
      board[y * SIZE + x] = c.toString(36); dirty = true;
      return send(res, 200, { ok: true, pxb: u.pxb || 0 });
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
    if (path === '/profile/avatar') {
      const u = users[id];
      if (b.image === null) { delete u.aimg; delete u.ava; }
      else if (process.env.AVATAR_UPLOAD === '1' && typeof b.image === 'string' && b.image.length <= 120000 && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(b.image)) { u.aimg = b.image; u.ava = Date.now(); } // своя ава отключена: AVATAR_UPLOAD=1 включает обратно
      else if (typeof b.image === 'string') return send(res, 403, { error: 'off' });
      else return send(res, 400, { error: 'bad image' });
      dirty = true; return save().then(() => send(res, 200, { ava: u.ava || 0 }));
    }
    if (path === '/ref') return (botName ? Promise.resolve() : findBotName()).then(() => send(res, 200, { ...refView(id), bot: botName || '' }));
    if (path === '/report') return sendReport(id, b).then(([code, body]) => send(res, code, body)).catch(() => send(res, 500, { error: 'report' }));
    if (path === '/daily') return send(res, 200, dqView(id));
    if (path === '/daily/claim') return dqClaim(id, b).then(([code, body]) => send(res, code, body)).catch(() => send(res, 500, { error: 'daily' }));
    if (path === '/clubs/top' || path === '/clubs' || path.startsWith('/club/')) return send(res, 410, { error: 'removed' }); // клубы удалены
    if (path === '/stats') return send(res, 200, userStats(id));
    if (path === '/auction/bid') return auctionBid(id, b).then(([code, body]) => send(res, code, body)).catch(() => send(res, 500, { error: 'auction' }));
    if (path.startsWith('/trade/')) return tradeAct(id, path, b).then(([code, body]) => send(res, code, body)).catch(() => send(res, 500, { error: 'trade' }));
    if (path === '/world') return send(res, 200, worldView(id));
    if (path === '/world/send') return worldSend(id, b.text).then(([code, body]) => send(res, code, body)).catch(() => send(res, 500, { error: 'world' }));
    if (path.startsWith('/chat/'))
      return chatAct(id, path, b).then(([code, body]) => send(res, code, body)).catch(e => { console.error('Чат:', e.message); send(res, 500, { error: 'chat' }); });
    if (path === '/promo')
      return usePromo(id, b).then(([code, body]) => send(res, code, body)).catch(e => { console.error('Промокод:', e.message); send(res, 500, { error: 'promo' }); });
    if (path === '/market') return send(res, 200, marketView(id));
    if (path === '/box') return send(res, 200, boxView(id));
    if (path === '/box/open') return openBox(id).then(([code, body]) => send(res, code, body)).catch(e => { console.error('Бокс:', e.message); send(res, 500, { error: 'box' }); });
    if (path === '/market/burn') return burnGift(id, b).then(([code, body]) => send(res, code, body)).catch(() => send(res, 500, { error: 'burn' }));
    if (path === '/market/pin') return pinGift(id, b).then(([code, body]) => send(res, code, body)).catch(() => send(res, 500, { error: 'pin' }));
    if (path === '/market/buy' || path === '/market/show' || path === '/market/sell' || path === '/market/unsell' || path === '/market/hide')
      return (path === '/market/buy' ? buyGift(id, b) : path === '/market/hide' ? hideGifts(id, b) : path === '/market/show' ? showGiftSet(id, b) : sellGift(id, b, path === '/market/sell')).then(([code, body]) => send(res, code, body)).catch(e => { console.error('Рынок:', e.message); send(res, 500, { error: 'market' }); });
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
    if (path === '/support/list') return send(res, 200, supList(id));
    if (path === '/support/new' || path === '/support/reply' || path === '/support/read' || path === '/support/close') {
      const p = path === '/support/new' ? supNew(id, b) : supUser(id, b, path.split('/')[2]);
      return p.then(([code, body]) => send(res, code, body)).catch(e => { console.error('Поддержка:', e.message); send(res, 500, { error: 'support' }); });
    }
    if (path === '/notify/settings') {
      if (typeof b.cat === 'string' && NOTE_CATS.includes(b.cat) && typeof b.on === 'boolean') { u.nmute = { ...(u.nmute || {}) }; if (b.on) delete u.nmute[b.cat]; else u.nmute[b.cat] = true; dirty = true; }
      else if (typeof b.on === 'boolean') { u.notifyOff = !b.on; dirty = true; }
      if (typeof b.quiet === 'boolean') { u.nquiet = b.quiet; dirty = true; }
      return send(res, 200, noteView(u));
    }
    if (path === '/stickers') return send(res, 200, stickersView(id));
    if (path === '/sticker') return placeSticker(id, b).then(([code, body]) => send(res, code, body)).catch(e => { console.error('Эмодзи:', e.message); send(res, 500, { error: 'sticker' }); });
    if (path === '/tap') return send(res, 200, tapView(id));
    if (path === '/ham/exchange') { if (b.stars === undefined) return send(res, 200, hamxView(id)); return hamExchange(id, b).then(([code, body]) => send(res, code, body)).catch(() => send(res, 500, { error: 'exchange' })); }
    if (path === '/tap/hit') { const [code, body] = doTap(id, b); return send(res, code, body); }
    if (path === '/rating') {
      return (botName ? Promise.resolve() : findBotName()).then(() => send(res, 200, rating(id)));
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
let queue = Promise.resolve(), lastTick = 0, lastCheck = 0, ver = null, fresh = false;
async function loadVer() {
  fresh = false;
  const rows = await readRows();
  LOADINFO.from = rows.length ? 'base' : 'empty'; LOADINFO.at = Date.now();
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
    const okv = r.rowCount === 1; if (okv) { ver = next; fresh = false; } return okv;
  }
  if (fresh) {
    const body = JSON.stringify({ id: 1, data, updated_at: new Date().toISOString() });
    const r = await db('?on_conflict=id&columns=id&select=id', { method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=representation' }, body, timeout: bigMs(body) });
    const okv = (await r.json()).length === 1; if (okv) { ver = next; fresh = false; } return okv;
  }
  const body = JSON.stringify({ data, updated_at: new Date().toISOString() });
  const r = await db('?id=eq.1&data->>ver=' + (ver == null ? 'is.null' : 'eq.' + ver) + '&select=id', { method: 'PATCH', headers: { Prefer: 'return=representation' }, body, timeout: bigMs(body) });
  const okv = (await r.json()).length === 1; if (okv) { ver = next; fresh = false; } return okv;
}
function readBody(req) {
  return new Promise((ok, no) => {
    const parts = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > (String(req.url).indexOf('/admin/backup/upload') >= 0 ? 25000000 : 800000)) { req.destroy(); no(new Error('большой запрос')); } else parts.push(c); });
    req.on('end', () => ok(Buffer.concat(parts)));
    req.on('aborted', () => ok(Buffer.concat(parts))); req.on('close', () => ok(Buffer.concat(parts))); // клиент ушёл — не висим
    req.on('error', no);
  });
}
function handle(req, res) {
  const bodyP = readBody(req); bodyP.catch(() => {}); // тело читаем сразу, не дожидаясь очереди
  let tick = false;
  const run = async () => {
    await ready;
    if (!pool && !DB_URL) throw new Error('нет базы: задай SUPABASE_URL и SUPABASE_KEY');
    const body = await bodyP;
    for (let attempt = 0; attempt < 8; attempt++) {
      await loadVer();
      if (Date.now() - lastCheck > (Number(process.env.CHECK_MS) || 120000)) {
        lastCheck = Date.now();
        await Promise.race([checkContest(), new Promise(ok => setTimeout(ok, 5000))]);
      }
      if (Date.now() - lastTick > 60000) { // на Vercel нет таймеров: минутные дела делаем во время запросов
        lastTick = Date.now();
        await Promise.race([ticks().catch(e => console.error('Тик:', e.message)), new Promise(ok => setTimeout(ok, 4000))]);
        try { flameRemind(); } catch (e) { console.error('Огонёк:', e.message); }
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
      ANIM_LATER.length = 0;
      app.emit('request', fake, cap);
      await out;
      await new Promise(ok => setTimeout(ok, 30)); // обработчики успевают дописать состояние
      if (dirty) {
        dirty = false;
        if (!(await saveVer())) continue; // базу изменили раньше: повторяем на свежих данных
      }
      res.writeHead(cap.status, cap.headers); res.end(Buffer.concat(cap.chunks));
      if (settings.cast && settings.cast.i < settings.cast.ids.length) {
        await castChunk().catch(e => console.error('Рассылка:', e.message));
        if (settings.cast && settings.cast.i < settings.cast.ids.length) tick = true; // продолжение — новым запросом к себе (уже вне очереди)
      }
      if (ANIM_LATER.length) { // отправляем баннеры, пока функция ещё жива
        const jobs = ANIM_LATER.splice(0); winAnim.now = true;
        try { await Promise.race([Promise.allSettled(jobs.map(j => winAnim(...j))), new Promise(ok => setTimeout(ok, 8000))]); } finally { winAnim.now = false; }
        if (dirty) { dirty = false; await saveVer().catch(() => {}); } // запомненный file_id
      }
      return;
    }
    send(res, 503, { error: 'busy' });
  };
  const p = queue.then(run, run).catch(e => { console.error('Vercel:', e.message); if (!res.headersSent) send(res, 500, { error: 'server' }); });
  queue = p;
  return p.then(async () => { // рассылка дальше: следующий кусок отправит новый вызов функции
    if (!tick) return; const host = req.headers['x-forwarded-host'] || req.headers.host; if (!host) return;
    await fetch((process.env.SELF_PROTO || 'https') + '://' + host + '/cast/tick', { signal: AbortSignal.timeout(2500) }).catch(() => {});
  });
}
module.exports = handle;
