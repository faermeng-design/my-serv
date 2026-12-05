// Баннеры бота в стиле Telegyou: ник игрока и выигрыш по центру. Если библиотека рисования
// не установилась, бот просто пишет текст без картинки.
let lib = null, logo = null;
const W = 1280, H = 720, dir = __dirname + '/banner/';
const ready = (async () => {
  try {
    lib = require('@napi-rs/canvas');
    for (const [file, name] of [['lat.woff2', 'TgLat'], ['cyr.woff2', 'TgCyr'], ['more.ttf', 'TgMore']])
      if (!lib.GlobalFonts.registerFromPath(dir + file, name)) throw new Error('шрифт ' + file);
    logo = await lib.loadImage(dir + 'logo.png');
  } catch (e) { lib = null; console.error('Баннеры выключены:', e.message); }
})();
const font = size => '900 ' + size + 'px TgCyr, TgLat, TgMore';
const COLORS = ['#ff6b7d', '#ffd95a', '#58e6a9', '#8fc5ff', '#d58cff'];

// эмодзи и редкие символы шрифт не нарисует, убираем их
const clean = n => String(n).replace(/[^\p{L}\p{M}\p{N}\p{P} _+=<>|~^$]/gu, '').replace(/\s+/g, ' ').trim() || 'Игрок';
function fit(x, text, max, size, min) { // подобрать размер, длинный ник обрезать
  for (x.font = font(size); x.measureText(text).width > max && size > min; x.font = font(--size));
  const chars = Array.from(text);
  while (x.measureText(text).width > max && chars.length > 1) { chars.pop(); text = chars.join('') + '…'; }
  return text;
}
function write(x, text, cx, y, size, color, max = W - 120) {
  text = fit(x, text, max, size, Math.round(size * 0.6));
  x.fillStyle = color; x.fillText(text, cx, y);
}
function box(x, left, top, w, h, r, fill, line) {
  x.beginPath(); x.roundRect(left, top, w, h, r);
  x.fillStyle = fill; x.fill();
  if (line) { x.strokeStyle = line; x.lineWidth = 3; x.stroke(); }
}
function scene(x) {
  const bg = x.createRadialGradient(W / 2, -80, 60, W / 2, -80, 1000);
  bg.addColorStop(0, '#5b3bb5'); bg.addColorStop(0.5, '#2a1a5e'); bg.addColorStop(1, '#130a2e');
  x.fillStyle = bg; x.fillRect(0, 0, W, H);
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 90; i++) { x.globalAlpha = 0.25 + rnd() * 0.6; x.beginPath(); x.arc(rnd() * W, rnd() * H, 1.5 + rnd() * 3.5, 0, 7); x.fillStyle = '#fff'; x.fill(); }
  x.globalAlpha = 1;
  x.strokeStyle = '#a78bfa88'; x.lineWidth = 3; x.beginPath(); x.moveTo(0, 14);
  for (let i = 0; i < 10; i++) x.quadraticCurveTo(i * 128 + 64, 66, (i + 1) * 128, 14);
  x.stroke();
  for (let i = 0; i < 20; i++) {
    const c = COLORS[i % COLORS.length], px = i * 64 + 32, py = i % 2 ? 36 : 42;
    x.shadowColor = c; x.shadowBlur = 22; x.fillStyle = c; x.beginPath(); x.ellipse(px, py, 9, 13, 0, 0, 7); x.fill();
  }
  x.shadowBlur = 0;
}
function header(x) {
  x.textAlign = 'left'; x.textBaseline = 'middle'; x.font = font(40);
  const total = 76 + 18 + x.measureText('Telegyou').width, left = (W - total) / 2;
  x.save(); x.beginPath(); x.roundRect(left, 80, 76, 76, 22); x.clip(); x.drawImage(logo, left, 80, 76, 76); x.restore();
  x.fillStyle = '#fff'; x.fillText('Telegyou', left + 94, 120);
  x.textAlign = 'center';
}
function amountBlock(x, y, amount, size) {
  const g = x.createLinearGradient(0, y - size / 2, 0, y + size / 2);
  g.addColorStop(0, '#fff3bd'); g.addColorStop(1, '#ffb83d');
  x.shadowColor = '#ffb83d99'; x.shadowBlur = 40; x.font = font(size); x.fillStyle = g; x.fillText('+' + amount, W / 2, y); x.shadowBlur = 0;
}
// names: ники победителей (1…10), amount: сколько начислено, footer: подпись внизу
async function render(names, amount, footer) {
  await ready;
  if (!lib) return null;
  const canvas = lib.createCanvas(W, H), x = canvas.getContext('2d');
  scene(x); header(x);
  const list = names.slice(0, 10).map(clean);
  if (list.length === 1) {
    x.font = font(52);
    const nick = fit(x, list[0], 900, 52, 34), w = x.measureText(nick).width + 90;
    box(x, (W - w) / 2, 182, w, 90, 45, '#ffffff1f', '#ffffff45');
    x.fillStyle = '#fff'; x.fillText(nick, W / 2, 229);
    write(x, 'Вам выпало', W / 2, 332, 54, '#e4dcff');
    amountBlock(x, 445, amount, 160);
    write(x, 'очков бонусной валюты', W / 2, 562, 54, '#fff');
  } else {
    write(x, 'Вам выпало по', W / 2, 202, 40, '#e4dcff');
    amountBlock(x, 275, amount, 96);
    write(x, 'очков бонусной валюты', W / 2, 348, 40, '#fff');
    const rows = Math.ceil(list.length / 2), h = Math.min(52, 250 / rows);
    list.forEach((n, i) => {
      const alone = list.length % 2 && i === list.length - 1;
      const cx = alone ? W / 2 : W / 2 + (i % 2 ? 270 : -270), cy = 412 + Math.floor(i / 2) * h;
      box(x, cx - 250, cy - h / 2 + 3, 500, h - 6, (h - 6) / 2, '#ffffff1c');
      write(x, n, cx, cy + 1, 28, '#fff', 450);
    });
  }
  write(x, footer, W / 2, 668, 32, '#bda9ff');
  return canvas.toBuffer('image/jpeg', 90);
}
// приветствие при /start
async function welcome(name, id, coins) {
  await ready;
  if (!lib) return null;
  const canvas = lib.createCanvas(W, H), x = canvas.getContext('2d');
  scene(x); header(x);
  write(x, 'Добро пожаловать!', W / 2, 224, 78, '#fff');
  x.font = font(54);
  const nick = fit(x, clean(name), 880, 54, 34), w = x.measureText(nick).width + 90;
  box(x, (W - w) / 2, 290, w, 94, 47, '#ffffff1f', '#ffffff45');
  x.fillStyle = '#fff'; x.fillText(nick, W / 2, 339);
  for (const [cx, label, value, color] of [[W / 2 - 270, 'ваш ID', String(id), '#fff'], [W / 2 + 270, 'баланс бонусов', String(coins), '#ffd95a']]) {
    box(x, cx - 245, 424, 490, 160, 34, '#ffffff17', '#ffffff2e');
    write(x, label, cx, 465, 30, '#bda9ff', 450);
    write(x, value, cx, 532, 62, color, 450);
  }
  write(x, 'общайся в чатах и получай бонусную валюту', W / 2, 652, 32, '#e4dcff');
  return canvas.toBuffer('image/jpeg', 90);
}
module.exports = { render, welcome };
