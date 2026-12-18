Telegyou 2.0 — сервер + мини-апп (Vercel или Render)

ПОСЛЕ КАЖДОГО ОБНОВЛЕНИЯ (важно, иначе Telegram показывает старую версию):
  1) https://ТВОЙ-АДРЕС/status            — проверка: db должна быть supabase, key — service_role (верный),
                                            loaded: base, players — твоё число игроков.
  2) https://ТВОЙ-АДРЕС/setmenu?code=ПАРОЛЬ — кнопка «Играть» в боте начнёт открывать именно этот адрес
                                            (с меткой сборки, чтобы Telegram не брал старую из кэша).
  3) Закрой бота в Telegram и открой заново. Внизу профиля видна строка «Telegyou 2.0 · дата · сервер …».


Данные из прошлой версии сохранены:
  Supabase:   https://kaizmjisavfdpwpfmcym.supabase.co
  OWNER_ID:   8512557198
  Render API: https://my-serv-693x.onrender.com
  Канал:      https://t.me/telegyoumod
Все игроки, звёзды и поле лежат в Supabase (таблица telegyou_state) — новая версия читает их оттуда же.

===== VERCEL =====
1. Залей эту папку в GitHub (папки api/ и banner/ и файл vercel.json обязательно).
2. vercel.com -> Add New -> Project -> выбери репозиторий. Framework: Other. Build/Output не трогай.
3. Settings -> Environment Variables:
     BOT_TOKEN      токен бота от @BotFather
     SUPABASE_URL   https://kaizmjisavfdpwpfmcym.supabase.co
     SUPABASE_KEY   ключ service_role из Supabase (Project Settings -> API)
     OWNER_ID       8512557198
     ADMIN_CODE     НЕ нужен: пароль Coder уже вшит в сервер. Если задать — он заменит вшитый
     TZ             Asia/Almaty
     (по желанию: SUPPORT_BOT=1, GROUP_BOT=1, BOT_ADMIN_CODE)
   Затем Deploy.
4. Адрес будет вида https://ИМЯ.vercel.app — мини-апп открывается прямо по нему,
   API работает на этом же адресе сам (ничего в коде менять не нужно).
5. В @BotFather -> твой бот -> Bot Settings -> Menu Button / Web App URL поставь https://ИМЯ.vercel.app
6. Чтобы бот принимал сообщения (ответы в чат друзей, /world, поддержка):
   открой один раз в браузере  https://ИМЯ.vercel.app/setup?code=ТВОЙ_ADMIN_CODE
   Должно показать ok: true. Вернуть бота на Render: тот же адрес + &off=1

Важно про Vercel:
- Минутные дела (огоньки, ивенты, конкурс) выполняются, когда в приложение заходят игроки.
- Рассылка на очень много игроков может не успеть за 60 секунд одного запроса — для больших рассылок лучше Render.
- Нельзя одновременно держать бота на Render (опрос) и на Vercel (webhook) — работает тот, где включено последним.

===== RENDER (как раньше) =====
1. Залей папку в GitHub.  2. Render -> New -> Blueprint -> репозиторий (render.yaml уже настроен).
3. В Environment вставь сам: BOT_TOKEN, SUPABASE_KEY (ADMIN_CODE не нужен — пароль вшит).
4. Один раз выполни supabase.sql в Supabase SQL Editor (если ещё не делал).
Бесплатный Render засыпает через 15 минут без запросов: первый запрос будит его ~30 секунд.

Что нового в 3.3: огоньки в чате друзей как в TikTok (зажигается после первых сообщений,
⏳ когда пора продлить, серый — погас, цвета 7/30/100 дней, напоминание в бота за 4 часа),
ивенты, техподдержка, роли, эмодзи на поле, уведомления, Coder-админка.

КНОПКА «🎮 ВОЙТИ В ИГРУ» ПОД СООБЩЕНИЯМИ БОТА
Все баннеры и уведомления бота приходят с кнопкой, которая открывает мини-апп прямо в чате.
Адрес приложения сервер запоминает сам (при первом заходе игрока или при /setmenu).
Если нужно задать вручную — переменная окружения APP_URL, например https://telegyou.vercel.app
