Telegyou сервер для Render
1. Залей эту папку в GitHub (репозиторий).
2. Render -> New -> Blueprint (или Web Service) -> выбери репозиторий.
3. В Environment вставь сам: BOT_TOKEN, SUPABASE_KEY, ADMIN_CODE.
4. Один раз выполни supabase.sql в Supabase SQL Editor.
5. Скопируй адрес сервиса (https://....onrender.com) и впиши в API_URL в начале скрипта мини-аппа.
Бесплатный Render засыпает через 15 минут без запросов: первый запрос будит его ~30 секунд.
