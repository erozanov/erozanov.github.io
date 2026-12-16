# Telegram-бот блога «Следом»

Cloudflare Worker: принимает фото/видео/текст в Telegram и публикует моменты
в блог через GitHub API. Спецификация — в `../TELEGRAM_BOT.md`.

## Что умеет (MVP)

- Кнопки вместо команд: постоянное меню снизу (Поездка / Город / Дата / Статус / Удалить пост / Помощь) + inline-выбор поездки и города (тап по поездке сразу предлагает города) + подтверждение удаления кнопкой. Меню `/` в Telegram тоже настроено (`setMyCommands`).
- Команды: `/trip`, `/city`, `/status`, `/trips`, `/date` (дата новых постов), `/setdate` (изменить дату опубликованного поста: кнопками или `/setdate ГГГГ-ММ-ДД` / `/setdate N ГГГГ-ММ-ДД` / reply на пост). Имя файла поста не меняется — ссылки остаются рабочими. Дата новых постов считается по `tzOffset` поездки (по умолчанию +4).
- Фото/видео с подписью → момент на сайте (~1 минута до деплоя).
- Геометки и дата съёмки из EXIF (`piexifjs` для JPEG, ISO6709 для видео): точка попадает в `location` момента (мини-карта и маршрут), дата с камеры — в `date` (если не задана через «📅 Дата»). Если город не выбран или координаты ближе к другому городу поездки (≤ 60 км), город выбирается автоматически.
  > **Важно:** Telegram стирает EXIF при отправке «как фото». Отправляйте снимок **«как файл» (документом)**, чтобы сохранить GPS и дату.
- Альбомы (несколько фото одним сообщением) → один момент.
- Хэштеги в подписи → теги момента; `⭐` в начале → `best: true`.
- Текст без медиа → текстовая заметка.
- Приватность: принимает сообщения только от `TELEGRAM_ALLOWED_USER_ID`,
  webhook защищён секретом в пути.

## Развёртывание (один раз)

```bash
cd bot
npm install

# 1. Войти в Cloudflare (откроется браузер)
npx wrangler login

# 2. Создать KV и вписать id в wrangler.toml → KV_NAMESPACE_ID
npx wrangler kv namespace create BLOG_KV

# 3. Секреты
npx wrangler secret put TELEGRAM_BOT_TOKEN        # токен от @BotFather
npx wrangler secret put TELEGRAM_ALLOWED_USER_ID  # ваш ID от @userinfobot
npx wrangler secret put GITHUB_TOKEN              # fine-grained PAT: репо erozanov.github.io, Contents RW
npx wrangler secret put WEBHOOK_SECRET            # любая случайная строка

# 4. Деплой
npx wrangler deploy
# → выведет URL вида https://sledom-blog-bot.<subdomain>.workers.dev

# 5. Зарегистрировать webhook в Telegram
curl "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setWebhook" \
  -d "url=https://sledom-blog-bot.<subdomain>.workers.dev/webhook/<WEBHOOK_SECRET>"
```

Проверка: `curl "https://api.telegram.org/bot<TOKEN>/getWebhookInfo"` —
`"url"` совпадает, `last_error_message` пуст.

Локальная разработка: `npx wrangler dev` (секреты берутся из `.dev.vars`,
он в .gitignore и в git не попадает).

## Логи

```bash
npx wrangler tail
```
