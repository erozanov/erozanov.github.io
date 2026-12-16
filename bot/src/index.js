import piexif from 'piexifjs';

/**
 * Telegram-бот блога «Следом» (Cloudflare Worker).
 *
 * Флоу: /trip <id> → /city <название> → фото/видео/текст с подписью →
 * медиа коммитятся в public/media/<trip>/<citySlug>/, заметка — в
 * src/content/moments/. Push в main триггерит GitHub Actions → деплой.
 *
 * Роли (KV ключ `roles`): admin — всё; editor — публикация и правки;
 * guest — посты через подтверждение админа. Если ключа нет — владелец
 * TELEGRAM_ALLOWED_USER_ID считается admin.
 *
 * История публикаций (KV `history:<chatId>`, последние 20) — для /delete
 * и редактирования ответом на сообщение бота.
 */

const GH_API = 'https://api.github.com';
const MAX_TG_FILE = 20 * 1024 * 1024; // лимит скачивания Bot API

// ─── EXIF / ISO6709: геометка и дата съёмки ──────────────────────────────────

function dmsToDecimal(dms, ref, posRef, negRef) {
  if (ref !== posRef && ref !== negRef) return null;
  if (!Array.isArray(dms) || dms.length < 3) return null;
  const num = (v) => (Array.isArray(v) ? v[0] / (v[1] || 1) : Number(v));
  const val = num(dms[0]) + num(dms[1]) / 60 + num(dms[2]) / 3600;
  if (!Number.isFinite(val)) return null;
  return ref === negRef ? -val : val;
}

function extractPhotoExif(buffer) {
  try {
    const bytes = new Uint8Array(buffer);
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null; // только JPEG
    const dataUrl = `data:image/jpeg;base64,${bufToBase64(buffer)}`;
    const exif = piexif.load(dataUrl);
    const gps = exif.GPS ?? {};
    const lat = dmsToDecimal(gps[piexif.GPSIFD.GPSLatitude], gps[piexif.GPSIFD.GPSLatitudeRef], 'N', 'S');
    const lng = dmsToDecimal(gps[piexif.GPSIFD.GPSLongitude], gps[piexif.GPSIFD.GPSLongitudeRef], 'E', 'W');
    const dt = exif.Exif?.[piexif.ExifIFD.DateTimeOriginal]
      ?? exif.Exif?.[piexif.ExifIFD.DateTimeDigitized]
      ?? exif['0th']?.[piexif.ImageIFD.DateTime];
    const capturedDate = typeof dt === 'string' && /^\d{4}:\d{2}:\d{2}/.test(dt)
      ? dt.slice(0, 10).replaceAll(':', '-')
      : null;
    const isReal = Number.isFinite(lat) && Number.isFinite(lng) && !(lat === 0 && lng === 0);
    return {
      location: isReal ? { lat, lng } : null,
      capturedDate,
    };
  } catch {
    return null;
  }
}

function extractVideoGps(buffer) {
  try {
    const bytes = new Uint8Array(buffer);
    const size = 262144;
    const slices = [bytes.subarray(0, size), bytes.subarray(Math.max(0, bytes.length - size))];
    for (const chunk of slices) {
      let text = '';
      for (let i = 0; i < chunk.length; i += 32768) {
        text += String.fromCharCode.apply(null, chunk.subarray(i, i + 32768));
      }
      const m = text.match(/([+-]\d{1,2}\.\d{4,7})([+-]\d{1,3}\.\d{4,7})\//);
      if (m) {
        const lat = parseFloat(m[1]);
        const lng = parseFloat(m[2]);
        if (Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0)) return { lat, lng };
      }
    }
  } catch {
    // нет метки
  }
  return null;
}

function haversineKm(a, b) {
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

// ─── Точка входа ─────────────────────────────────────────────────────────────

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method !== 'POST' || url.pathname !== `/webhook/${env.WEBHOOK_SECRET}`) {
      return new Response('Not found', { status: 404 });
    }
    const update = await request.json();
    ctx.waitUntil(handleUpdate(update, env).catch((err) => console.error('handleUpdate:', err)));
    return new Response('OK');
  },
};

// ─── Роутинг обновлений ──────────────────────────────────────────────────────

async function handleUpdate(update, env) {
  if (update.callback_query) {
    await handleCallback(update.callback_query, env);
    return;
  }

  const msg = update.message ?? update.channel_post;
  if (!msg || !msg.from) return;

  const roles = await getRoles(env);
  const role = roles[String(msg.from.id)];
  if (!role) {
    await send(env, msg.chat.id, '⛔ Этот бот приватный.');
    return;
  }

  const text0 = (msg.text ?? msg.caption ?? '').trim();

  // Постоянное меню кнопками снизу — без запоминания команд
  const BUTTON_CMDS = {
    '🗂 Поездка': '/trip',
    '🏙 Город': '/city',
    '📅 Дата': '/date',
    '📊 Статус': '/status',
    '🗑 Удалить пост': '/delete',
    '❓ Помощь': '/help',
  };
  const text = BUTTON_CMDS[text0] ?? text0;

  if (text.startsWith('/')) {
    await handleCommand(env, msg, text, role);
    return;
  }

  // Редактирование: ответ на сообщение бота о публикации
  if (msg.reply_to_message && role !== 'guest') {
    const entry = await findHistoryByBotMessage(env, msg.chat.id, msg.reply_to_message.message_id);
    if (entry) {
      await editMoment(env, msg.chat.id, entry, text);
      return;
    }
    if (msg.reply_to_message.from?.is_bot) {
      await send(env, msg.chat.id, 'Это сообщение бота не связано с постом (старое?). Отправьте текст без reply — создам новый пост.');
      return;
    }
  }

  if (role === 'guest') {
    await submitForApproval(env, msg, text);
    return;
  }

  if (msg.media_group_id) {
    await bufferAlbumItem(env, msg, text);
    return;
  }

  const item = extractMedia(msg);
  await publish(env, msg.chat.id, {
    items: item ? [item] : [],
    caption: text,
    messageDate: msg.date,
  });
}

// ─── Роли ────────────────────────────────────────────────────────────────────

async function getRoles(env) {
  const roles = await env.BLOG_KV.get('roles', 'json');
  if (roles && Object.keys(roles).length > 0) return roles;
  return { [String(env.TELEGRAM_ALLOWED_USER_ID)]: 'admin' };
}

async function saveRoles(env, roles) {
  await env.BLOG_KV.put('roles', JSON.stringify(roles));
}

// ─── Команды ─────────────────────────────────────────────────────────────────

async function handleCommand(env, msg, text, role) {
  const chatId = msg.chat.id;
  const [rawCmd, ...rest] = text.split(/\s+/);
  const cmd = rawCmd.slice(1).split('@')[0].toLowerCase();
  const arg = rest.join(' ').trim();

  if (role === 'guest' && !['help', 'status'].includes(cmd)) {
    await send(env, chatId, 'Ваша роль — guest: пришлите фото/текст, админ подтвердит публикацию.');
    return;
  }

  switch (cmd) {
    case 'start':
    case 'help': {
      let help = 'Привет! Публикуем моменты в блог «Следом» — без запоминания команд, всё кнопками:\n\n'
        + '🗂 Поездка → выберите поездку\n'
        + '🏙 Город → выберите город\n'
        + '📅 Дата → сегодня или задним числом для новых постов\n'
        + '✏️ /setdate → изменить дату уже опубликованного поста\n'
        + '🗑 Удалить пост → убрать последний пост\n\n'
        + 'Отправляйте фото/видео с подписью: короткая подпись — заголовок, первая фраза абзаца — заголовок заметки. Хэштеги → теги, ⭐ — лучший кадр.\n'
        + '📎 Отправьте фото «как файл» (документ) — бот прочитает GPS и дату съёмки из EXIF и поставит точную метку на карте.\n'
        + 'Ответьте на «✅ Опубликовано» новым текстом — обновлю пост.';
      if (role === 'admin') help += '\n\nАдмин: /role — роли пользователей.';
      await send(env, chatId, help, { reply_markup: mainKeyboard(role) });
      return;
    }

    case 'trip': {
      const trips = await getTrips(env);
      if (!arg) {
        await send(env, chatId, 'Выберите поездку кнопкой (или напишите id, например china):', {
          reply_markup: inlineButtons(trips.map((t) => [{ text: t.title, callback_data: `trip:${t.id}` }])),
        });
        return;
      }
      const trip = trips.find((t) => t.id === arg.toLowerCase());
      if (!trip) {
        await send(env, chatId, `⚠️ Поездка «${arg}» не найдена. Доступны: ${trips.map((t) => t.id).join(', ')}`);
        return;
      }
      await selectTrip(env, chatId, trip, null);
      return;
    }

    case 'city': {
      const ctx = await getCtx(env, chatId);
      if (!ctx.trip) {
        const trips = await getTrips(env);
        await send(env, chatId, 'Сначала выберите поездку:', {
          reply_markup: inlineButtons(trips.map((t) => [{ text: t.title, callback_data: `trip:${t.id}` }])),
        });
        return;
      }
      const trips = await getTrips(env);
      const trip = trips.find((t) => t.id === ctx.trip);
      if (!arg) {
        await send(env, chatId, `Город для «${trip?.title ?? ctx.trip}»:`, {
          reply_markup: inlineButtons((trip?.cities ?? []).map((c) => [{ text: c.name, callback_data: `city:${c.slug}` }])),
        });
        return;
      }
      const city = trip?.cities.find(
        (c) => c.name.toLowerCase() === arg.toLowerCase() || c.slug === arg.toLowerCase(),
      );
      if (!city) {
        await send(env, chatId, `⚠️ Город «${arg}» не найден. Доступны: ${(trip?.cities ?? []).map((c) => c.name).join(', ')}`);
        return;
      }
      await selectCity(env, chatId, ctx, trip, city);
      return;
    }

    case 'status': {
      const ctx = await getCtx(env, chatId);
      await send(env, chatId,
        `Роль: ${role}\n`
        + `Поездка: ${ctx.trip ? `${ctx.tripTitle} (${ctx.trip})` : '—'}\n`
        + `Город: ${ctx.city ? ctx.city.name : '—'}\n`
        + `Дата поста: ${ctx.dateOverride ?? 'сегодня'}`, { reply_markup: mainKeyboard(role) });
      return;
    }

    case 'trips': {
      const trips = await getTrips(env);
      await send(env, chatId, trips.map((t) =>
        `• ${t.id} — ${t.title}\n  ${t.cities.map((c) => c.name).join(', ')}`).join('\n'));
      return;
    }

    case 'date': {
      const ctx = await getCtx(env, chatId);
      if (!arg) {
        await send(env, chatId, 'Дата для СЛЕДУЮЩИХ постов (или напишите /date ГГГГ-ММ-ДД):', {
          reply_markup: inlineButtons([
            [{ text: 'Сегодня', callback_data: 'date:today' }],
            [{ text: 'Вчера', callback_data: 'date:yesterday' }],
            [{ text: '✏️ Изменить дату уже опубликованного поста', callback_data: 'sd:pick' }],
          ]),
        });
        return;
      }
      if (arg === 'сегодня') {
        delete ctx.dateOverride;
        await setCtx(env, chatId, ctx);
        await send(env, chatId, '✅ Дата следующих постов — сегодняшняя.');
        return;
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(arg)) {
        await send(env, chatId, 'Формат: /date 2026-10-13 (или /date сегодня — сбросить)');
        return;
      }
      ctx.dateOverride = arg;
      await setCtx(env, chatId, ctx);
      await send(env, chatId, `✅ Дата следующих постов: ${arg}`);
      return;
    }

    case 'setdate': {
      // Ответ на сообщение бота о посте + дата → правим именно тот пост
      if (msg.reply_to_message) {
        const replied = await findHistoryByBotMessage(env, chatId, msg.reply_to_message.message_id);
        if (replied) {
          if (/^\d{4}-\d{2}-\d{2}$/.test(arg)) {
            await performSetDate(env, chatId, replied.momentId, arg);
          } else {
            await sendSetDateOptions(env, chatId, replied.momentId, null);
          }
          return;
        }
      }
      const history = await getHistory(env, chatId);
      if (history.length === 0) { await send(env, chatId, 'Постов пока нет — нечего редактировать.'); return; }
      if (!arg) {
        await sendSetDateList(env, chatId, history);
        return;
      }
      const parts = arg.split(/\s+/);
      const n = parts.length === 2 && /^\d+$/.test(parts[0]) ? parseInt(parts[0], 10) : 1;
      const newDate = parts.length === 2 && /^\d+$/.test(parts[0]) ? parts[1] : parts[0];
      const entry = history[history.length - n];
      if (!entry) { await send(env, chatId, `Нет поста №${n} с конца.`); return; }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(newDate)) {
        await send(env, chatId, 'Формат: /setdate ГГГГ-ММ-ДД (или /setdate 2 2026-12-12 для второго поста с конца).');
        return;
      }
      await performSetDate(env, chatId, entry.momentId, newDate);
      return;
    }

    case 'delete':
    case 'reset': {
      const history = await getHistory(env, chatId);
      if (history.length === 0) { await send(env, chatId, 'Нечего удалять — история пуста.'); return; }
      if (!arg) {
        // Выбор поста кнопками: последние 5 публикаций
        const recent = history.slice(-5).reverse();
        await send(env, chatId, 'Выберите пост для удаления (последние 5):', {
          reply_markup: inlineButtons([
            ...recent.map((h) => [{
              text: `🗑 ${formatDate(new Date(`${h.date}T00:00:00Z`).getTime() / 1000, env)} · ${h.title.slice(0, 40)}`,
              callback_data: `delpick:${h.momentId}`,
            }]),
            [{ text: 'Отмена', callback_data: 'delpick:no' }],
          ]),
        });
        return;
      }
      const n = Math.max(1, parseInt(arg, 10) || 1);
      const entry = history[history.length - n];
      if (!entry) { await send(env, chatId, `Нет поста №${n} с конца (в истории ${history.length}).`); return; }
      await send(env, chatId, `Удалить пост «${entry.title}»?`, {
        reply_markup: inlineButtons([[
          { text: '🗑 Да, удалить', callback_data: `del:${entry.momentId}` },
          { text: 'Отмена', callback_data: 'del:no' },
        ]]),
      });
      return;
    }

    case 'role': {
      if (role !== 'admin') { await send(env, chatId, 'Команда только для admin.'); return; }
      const roles = await getRoles(env);
      const parts = arg.split(/\s+/).filter(Boolean);
      if (parts.length === 0) {
        await send(env, chatId, 'Роли:\n' + Object.entries(roles).map(([id, r]) => `• ${id} — ${r}`).join('\n')
          + '\n\n/role add <id> <admin|editor|guest>\n/role remove <id>');
        return;
      }
      if (parts[0] === 'add' && parts.length === 3 && ['admin', 'editor', 'guest'].includes(parts[2])) {
        roles[parts[1]] = parts[2];
        await saveRoles(env, roles);
        await send(env, chatId, `✅ ${parts[1]} → ${parts[2]}`);
        return;
      }
      if (parts[0] === 'remove' && parts.length === 2) {
        if (parts[1] === String(env.TELEGRAM_ALLOWED_USER_ID)) {
          await send(env, chatId, 'Себя (владельца) удалить нельзя.');
          return;
        }
        delete roles[parts[1]];
        await saveRoles(env, roles);
        await send(env, chatId, `✅ ${parts[1]} удалён из ролей`);
        return;
      }
      await send(env, chatId, 'Формат: /role add <id> <admin|editor|guest> или /role remove <id>');
      return;
    }

    default:
      await send(env, chatId, 'Не знаю такой команды. Нажмите «❓ Помощь» или отправьте /help.', {
        reply_markup: mainKeyboard(role),
      });
  }
}

// ─── Меню и выбор поездки/города ─────────────────────────────────────────────

function mainKeyboard(role) {
  const rows = role === 'guest'
    ? [[{ text: '📊 Статус' }, { text: '❓ Помощь' }]]
    : [
        [{ text: '🗂 Поездка' }, { text: '🏙 Город' }],
        [{ text: '📅 Дата' }, { text: '📊 Статус' }],
        [{ text: '🗑 Удалить пост' }, { text: '❓ Помощь' }],
      ];
  return { keyboard: rows, resize_keyboard: true, is_persistent: true };
}

function inlineButtons(rows) {
  return { inline_keyboard: rows };
}

async function selectTrip(env, chatId, trip, messageId = null) {
  const ctx = await getCtx(env, chatId);
  ctx.trip = trip.id;
  ctx.tripTitle = trip.title;
  ctx.city = null;
  await setCtx(env, chatId, ctx);
  const text = `✅ Поездка: ${trip.title}\nВыберите город:`;
  const markup = { reply_markup: inlineButtons(trip.cities.map((c) => [{ text: c.name, callback_data: `city:${c.slug}` }])) };
  if (messageId) {
    await tg(env, 'editMessageText', { chat_id: chatId, message_id: messageId, text, ...markup });
  } else {
    await send(env, chatId, text, markup);
  }
}

async function selectCity(env, chatId, ctx, trip, city, messageId = null) {
  ctx.city = city;
  await setCtx(env, chatId, ctx);
  const text = `✅ ${trip?.title ?? ctx.trip} · ${city.name}\nОтправляйте фото, видео или текст с подписью!`;
  if (messageId) {
    await tg(env, 'editMessageText', { chat_id: chatId, message_id: messageId, text });
  } else {
    await send(env, chatId, text);
  }
}

async function performDelete(env, chatId, momentId, messageId = null) {
  const history = await getHistory(env, chatId);
  const entry = history.find((h) => h.momentId === momentId);
  if (!entry) {
    if (messageId) {
      await tg(env, 'editMessageText', { chat_id: chatId, message_id: messageId, text: 'Пост уже удалён ранее.' });
    }
    return;
  }
  try {
    let momentPath = `src/content/moments/${entry.momentId}.md`;
    let momentFound = Boolean(await ghGetJson(env, momentPath));
    if (!momentFound) {
      const dir = (await ghGetJson(env, 'src/content/moments')) ?? [];
      for (const f of dir.filter((x) => x.name.endsWith('.md'))) {
        const content = await (await fetch(f.download_url)).text();
        if ((entry.mediaKeys ?? []).some((key) => content.includes(key))) {
          momentPath = `src/content/moments/${f.name}`;
          momentFound = true;
          break;
        }
      }
    }
    if (momentFound) {
      await ghDeleteFile(env, momentPath, `Удалён момент: ${entry.title}`);
    } else {
      console.warn(`delete: файл поста не найден (${entry.momentId})`);
    }
    for (const key of entry.mediaKeys ?? []) {
      await ghDeleteFile(env, `public/media/${key}`, `Удалено медиа: ${key}`).catch(() => {});
    }
    const remaining = history.filter((h) => h.momentId !== momentId);
    await saveHistory(env, chatId, remaining);
    const text = `🗑 Удалено: «${entry.title}». Деплой ~1 мин.`;
    if (messageId) {
      await tg(env, 'editMessageText', { chat_id: chatId, message_id: messageId, text });
    } else {
      await send(env, chatId, text);
    }
  } catch (err) {
    await send(env, chatId, `❌ Не удалось удалить: ${String(err.message ?? err).slice(0, 200)}`);
  }
}

// ─── Изменение даты поста (/setdate) ─────────────────────────────────────────

async function sendSetDateList(env, chatId, history = null, messageId = null) {
  const items = history ?? (await getHistory(env, chatId));
  if (items.length === 0) {
    await send(env, chatId, 'Постов пока нет.');
    return;
  }
  const recent = items.slice(-5).reverse();
  const text = 'Выберите пост, дату которого изменить:';
  const markup = {
    reply_markup: inlineButtons([
      ...recent.map((h) => [{ text: `📅 ${h.date} · ${h.title.slice(0, 38)}`, callback_data: `sd:${h.momentId}` }]),
      [{ text: 'Отмена', callback_data: 'sd:no' }],
    ]),
  };
  if (messageId) {
    await tg(env, 'editMessageText', { chat_id: chatId, message_id: messageId, text, ...markup });
  } else {
    await send(env, chatId, text, markup);
  }
}

async function performSetDate(env, chatId, momentId, newDate) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(newDate)) {
    await send(env, chatId, 'Дата должна быть в формате ГГГГ-ММ-ДД.');
    return;
  }
  const history = await getHistory(env, chatId);
  const entry = history.find((h) => h.momentId === momentId);
  if (!entry) {
    await send(env, chatId, 'Пост не найден в последних 20 публикациях.');
    return;
  }
  try {
    let momentPath = `src/content/moments/${entry.momentId}.md`;
    let file = await ghGetJson(env, momentPath);
    if (!file) {
      const dir = (await ghGetJson(env, 'src/content/moments')) ?? [];
      for (const f of dir.filter((x) => x.name.endsWith('.md'))) {
        const content = await (await fetch(f.download_url)).text();
        if ((entry.mediaKeys ?? []).some((key) => content.includes(key))) {
          momentPath = `src/content/moments/${f.name}`;
          file = { content, sha: f.sha, rawText: true };
          break;
        }
      }
    }
    if (!file) { await send(env, chatId, 'Файл поста не найден в репозитории.'); return; }

    // GitHub Contents API отдаёт content в base64 (либо rawText из fallback-поиска).
    const rawDecoded = file.rawText
      ? file.content
      : new TextDecoder().decode(
          Uint8Array.from(atob(String(file.content ?? '').replace(/\s/g, '')), (c) => c.charCodeAt(0)),
        );
    const hasBom = rawDecoded.charCodeAt(0) === 0xfeff;
    const decoded = hasBom ? rawDecoded.slice(1) : rawDecoded;
    const fmMatch = decoded.match(/^---(\r?\n)([\s\S]*?)\r?\n---/);
    if (!fmMatch) {
      await send(env, chatId, `Не найден frontmatter в файле поста (${momentPath.split('/').pop()}).`);
      return;
    }
    const eol = fmMatch[1];
    const fm = fmMatch[2];
    const dateMatch = fm.match(/^[ \t]*date[ \t]*:[ \t]*(\S+)/m);
    if (dateMatch?.[1] === newDate) {
      if (entry.date !== newDate) {
        entry.date = newDate;
        await pushHistoryEntry(env, chatId, entry);
      }
      await send(env, chatId, `📅 У поста «${entry.title}» (${momentPath.split('/').pop()}) уже стоит дата ${newDate} — менять не нужно.\nЕсли это не тот пост, выберите нужный через /setdate.`);
      return;
    }
    const fmUpdated = dateMatch
      ? fm.replace(/^[ \t]*date[ \t]*:[^\r\n]*/m, `date: ${newDate}`)
      : `date: ${newDate}${eol}${fm}`;
    const updated = decoded.replace(fmMatch[0], () => `---${eol}${fmUpdated}${eol}---`);
    await ghPutFile(
      env,
      momentPath,
      bufToBase64(new TextEncoder().encode((hasBom ? '\uFEFF' : '') + updated).buffer),
      `Дата момента «${entry.title}»: ${entry.date} → ${newDate}`,
      file.sha,
    );

    const prevDate = entry.date;
    entry.date = newDate;
    await pushHistoryEntry(env, chatId, entry);
    await send(env, chatId, `📅 Дата поста «${entry.title}» изменена: ${prevDate} → ${newDate}. Деплой ~1 мин.`);
  } catch (err) {
    await send(env, chatId, `❌ Не удалось изменить дату: ${String(err.message ?? err).slice(0, 200)}`);
  }
}

// ─── Изменение даты поста (/setdate) — обработчики кнопок ───────────────────

async function sendSetDateOptions(env, chatId, momentId, messageId = null) {
  const text = 'Новая дата для поста (или напишите /setdate ГГГГ-ММ-ДД):';
  const markup = {
    reply_markup: inlineButtons([
      [{ text: 'Сегодня', callback_data: `sd:${momentId}:today` }],
      [{ text: 'Вчера', callback_data: `sd:${momentId}:yesterday` }],
      [{ text: '← Выбрать другой пост', callback_data: 'sd:pick' }],
    ]),
  };
  if (messageId) {
    await tg(env, 'editMessageText', { chat_id: chatId, message_id: messageId, text, ...markup });
  } else {
    await send(env, chatId, text, markup);
  }
}

async function handleSetDateCallback(env, action, value, chatId, messageId) {
  if (action === 'sd') {
    if (value === 'pick') {
      await sendSetDateList(env, chatId, null, messageId);
      return true;
    }
    if (value === 'no') {
      await tg(env, 'editMessageText', { chat_id: chatId, message_id: messageId, text: 'Отменено.' });
      return true;
    }
    const [momentId, preset] = value.split(':');
    if (!preset) {
      await sendSetDateOptions(env, chatId, momentId, messageId);
      return true;
    }
    const history = await getHistory(env, chatId);
    const entry = history.find((h) => h.momentId === momentId);
    if (!entry) {
      await tg(env, 'editMessageText', { chat_id: chatId, message_id: messageId, text: 'Пост не найден.' });
      return true;
    }
    const trip = (await getTrips(env)).find((t) => t.id === entry.tripId);
    const offset = Number(trip?.tzOffset ?? env.TZ_OFFSET_HOURS ?? 4);
    const nowSec = Math.floor(Date.now() / 1000) + offset * 3600;
    const daysBack = preset === 'today' ? 0 : 1;
    const newDate = new Date((nowSec - daysBack * 86400) * 1000).toISOString().slice(0, 10);
    await performSetDate(env, chatId, momentId, newDate);
    return true;
  }
  return false;
}


async function submitForApproval(env, msg, text) {
  const item = extractMedia(msg);
  if (!item && !text) return;
  const pendingId = crypto.randomUUID().slice(0, 8);
  await env.BLOG_KV.put(`pending:${pendingId}`, JSON.stringify({
    items: item ? [item] : [],
    caption: text,
    messageDate: msg.date,
    fromName: msg.from.first_name ?? 'гость',
    chatId: msg.chat.id,
  }), { expirationTtl: 86400 });

  const adminId = env.TELEGRAM_ALLOWED_USER_ID;
  await tg(env, 'sendMessage', {
    chat_id: adminId,
    text: `📨 На модерацию от ${msg.from.first_name ?? 'гостя'}:\n${text || '(без подписи)'}${item ? `\n[${item.kind}]` : ''}`,
    reply_markup: {
      inline_keyboard: [[
        { text: '✅ Опубликовать', callback_data: `ok:${pendingId}` },
        { text: '❌ Отклонить', callback_data: `no:${pendingId}` },
      ]],
    },
  });
  await send(env, msg.chat.id, '📨 Отправлено на модерацию — админ подтвердит, и пост появится на сайте.');
}

async function handleCallback(query, env) {
  const roles = await getRoles(env);
  const role = roles[String(query.from.id)];
  const [action, value] = (query.data ?? '').split(':');
  const chatId = query.message.chat.id;
  const messageId = query.message.message_id;
  await tg(env, 'answerCallbackQuery', { callback_query_id: query.id });

  if (action === 'sd') {
    if (!role || role === 'guest') {
      await tg(env, 'sendMessage', { chat_id: chatId, text: 'Ваша роль — guest: посты проходят модерацию.' });
      return;
    }
    await handleSetDateCallback(env, action, value, chatId, messageId);
    return;
  }

  // Кнопки контекста: поездка, город, дата, подтверждение удаления
  if (['trip', 'city', 'date', 'del', 'delpick'].includes(action)) {
    if (!role || role === 'guest') {
      await tg(env, 'sendMessage', { chat_id: chatId, text: 'Ваша роль — guest: посты проходят модерацию.' });
      return;
    }
    if (action === 'delpick') {
      if (value === 'no') {
        await tg(env, 'editMessageText', { chat_id: chatId, message_id: messageId, text: 'Отменено.' });
      } else {
        // Выбор конкретного поста из списка — это уже явное намерение удалить
        await performDelete(env, chatId, value, messageId);
      }
      return;
    }
    if (action === 'trip') {
      const trip = (await getTrips(env)).find((t) => t.id === value);
      if (trip) await selectTrip(env, chatId, trip, messageId);
      return;
    }
    if (action === 'city') {
      const ctx = await getCtx(env, chatId);
      const trip = (await getTrips(env)).find((t) => t.id === ctx.trip);
      const city = trip?.cities.find((c) => c.slug === value);
      if (city) await selectCity(env, chatId, ctx, trip, city, messageId);
      return;
    }
    if (action === 'date') {
      const ctx = await getCtx(env, chatId);
      if (value === 'today') {
        delete ctx.dateOverride;
        await setCtx(env, chatId, ctx);
        await tg(env, 'editMessageText', { chat_id: chatId, message_id: messageId, text: '✅ Дата постов: сегодня.' });
      } else if (value === 'yesterday') {
        const offset = Number(env.TZ_OFFSET_HOURS ?? 4);
        ctx.dateOverride = new Date((Date.now() / 1000 + offset * 3600 - 86400) * 1000).toISOString().slice(0, 10);
        await setCtx(env, chatId, ctx);
        await tg(env, 'editMessageText', { chat_id: chatId, message_id: messageId, text: `✅ Дата постов: ${ctx.dateOverride} (вчера).` });
      }
      return;
    }
    if (action === 'del') {
      if (value === 'no') {
        await tg(env, 'editMessageText', { chat_id: chatId, message_id: messageId, text: 'Отменено.' });
      } else {
        await performDelete(env, chatId, value, messageId);
      }
      return;
    }
  }

  // Модерация постов guest — только админ
  if (role !== 'admin') {
    await tg(env, 'sendMessage', { chat_id: chatId, text: 'Только для admin' });
    return;
  }
  const pendingId = value;
  const pending = await env.BLOG_KV.get(`pending:${pendingId}`, 'json');

  if (!pending) {
    await tg(env, 'editMessageText', { chat_id: chatId, message_id: messageId, text: '⌛ Заявка протухла (24 ч).' });
    return;
  }
  await env.BLOG_KV.delete(`pending:${pendingId}`);

  if (action === 'ok') {
    await tg(env, 'editMessageText', { chat_id: chatId, message_id: messageId, text: `⏳ Публикую заявку ${pendingId}…` });
    await publish(env, pending.chatId, pending);
  } else {
    await tg(env, 'editMessageText', { chat_id: chatId, message_id: messageId, text: `❌ Заявка ${pendingId} отклонена.` });
    await send(env, pending.chatId, '❌ Пост не прошёл модерацию.');
  }
}

// ─── Публикация ──────────────────────────────────────────────────────────────

async function publish(env, chatId, { items, caption, messageDate }) {
  const ctx = await getCtx(env, chatId);
  const trips = await getTrips(env);
  const currentTrip = trips.find((t) => t.id === ctx.trip);
  if (!ctx.trip) {
    await send(env, chatId, 'Сначала выберите поездку (пост пока не отправлен — пришлите его ещё раз после выбора):', {
      reply_markup: inlineButtons(trips.map((t) => [{ text: t.title, callback_data: `trip:${t.id}` }])),
    });
    return;
  }

  const { tags, best, title, body } = parseCaption(caption, messageDate);
  const media = [];
  let location = null;
  let capturedDate = null;
  let fromExif = false;

  try {
    const downloaded = [];
    if (items.length > 0) await send(env, chatId, '⏳ Загружаю медиа…');
    for (const item of items) {
      const file = await tg(env, 'getFile', { file_id: item.fileId });
      if (file.file_size && file.file_size > MAX_TG_FILE) {
        throw new Error(`Файл больше 20 МБ (${(file.file_size / 1048576).toFixed(1)} МБ). Сожмите заранее.`);
      }
      const buffer = await downloadTgFile(env, file.file_path);
      const exif = item.kind === 'video'
        ? { location: extractVideoGps(buffer), capturedDate: null }
        : extractPhotoExif(buffer);
      if (!location && exif?.location) location = exif.location;
      if (!capturedDate && exif?.capturedDate) capturedDate = exif.capturedDate;
      downloaded.push({ item, filePath: file.file_path, buffer });
    }

    // Если в выбранном городе ещё не уверены — пробуем определить по GPS (до 60 км)
    if (location && currentTrip?.cities?.length) {
      const nearest = currentTrip.cities
        .filter((c) => c.coordinates)
        .map((c) => ({ city: c, km: haversineKm(location, c.coordinates) }))
        .sort((a, b) => a.km - b.km)[0];
      if (nearest && nearest.km <= 60 && nearest.city.slug !== ctx.city?.slug) {
        ctx.city = { name: nearest.city.name, slug: nearest.city.slug };
        await setCtx(env, chatId, ctx);
      }
    }

    if (!ctx.city) {
      await send(env, chatId, `Выберите город для «${currentTrip?.title ?? ctx.trip}» (пост пока не отправлен):`, {
        reply_markup: inlineButtons((currentTrip?.cities ?? []).map((c) => [{ text: c.name, callback_data: `city:${c.slug}` }])),
      });
      return;
    }

    const date = ctx.dateOverride ?? capturedDate ?? formatDate(messageDate, {
      TZ_OFFSET_HOURS: currentTrip?.tzOffset ?? env.TZ_OFFSET_HOURS,
    });
    fromExif = Boolean(!ctx.dateOverride && capturedDate) || Boolean(location);
    const momentId = await uniqueMomentId(env, ctx.trip, date);

    for (let i = 0; i < downloaded.length; i++) {
      const { item, filePath, buffer } = downloaded[i];
      const fallback = item.kind === 'video' ? '.mp4' : item.ext ?? '.jpg';
      const ext = extFromPath(filePath, fallback);
      const key = `${ctx.trip}/${ctx.city.slug}/${momentId}-${String(i + 1).padStart(2, '0')}${ext}`;
      await ghPutFile(env, `public/media/${key}`, bufToBase64(buffer), `Медиа: ${key}`);
      media.push({ type: item.kind, src: key, alt: title, best: best && i === 0 });
    }

    const content = buildMoment({
      title, tripId: ctx.trip, cityName: ctx.city.name, citySlug: ctx.city.slug,
      date, location, tags, media, body,
    });
    await ghPutFile(env, `src/content/moments/${momentId}.md`,
      bufToBase64(new TextEncoder().encode(content).buffer), `Момент: ${title} (${momentId})`);

    const url = `${env.SITE_URL}/trips/${ctx.trip}/#${momentId}`;
    const exifNote = fromExif
      ? `\n${location ? `📍 Метка: ${location.lat.toFixed(5)}, ${location.lng.toFixed(5)} ` : ''}${!ctx.dateOverride && capturedDate ? `· дата с камеры` : ''}`
      : '';
    const sent = await send(env, chatId, `✅ Опубликовано! Деплой ~1 мин.\n${url}${exifNote}\n\nОтветьте на это сообщение новым текстом — обновлю пост. /delete — удалить.`);

    await pushHistory(env, chatId, {
      momentId,
      tripId: ctx.trip,
      cityName: ctx.city.name,
      citySlug: ctx.city.slug,
      date,
      location,
      title,
      mediaKeys: media.map((m) => m.src),
      botMessageId: sent?.message_id,
      ts: Date.now(),
    });
  } catch (err) {
    console.error(err);
    await send(env, chatId, `❌ Не удалось опубликовать: ${String(err.message ?? err).slice(0, 200)}`);
  }
}

function buildMoment({ title, tripId, cityName, citySlug, date, location = null, tags, media, body }) {
  const q = (s) => `"${String(s).replaceAll('"', "'")}"`;
  const locLine = location && !(location.lat === 0 && location.lng === 0)
    ? `location: { lat: ${location.lat}, lng: ${location.lng} }\n`
    : '';
  const mediaYaml = media.length === 0
    ? 'media: []'
    : 'media:\n' + media.map((m) => {
        let s = `  - type: ${m.type}\n    src: ${q(m.src)}\n    alt: ${q(m.alt)}`;
        if (m.best) s += '\n    best: true';
        return s;
      }).join('\n');
  return `---\ntitle: ${q(title)}\ntrip: ${tripId}\ncity: ${q(cityName)}\ncitySlug: ${citySlug}\ndate: ${date}\n${locLine}tags: [${tags.join(', ')}]\n${mediaYaml}\n---\n\n${body}\n`;
}

// ─── Редактирование ──────────────────────────────────────────────────────────

async function editMoment(env, chatId, entry, newText) {
  if (!newText) { await send(env, chatId, 'Пришлите новый текст ответом на сообщение о посте.'); return; }
  try {
    const file = await ghGetJson(env, `src/content/moments/${entry.momentId}.md`);
    if (!file) { await send(env, chatId, 'Файл поста не найден — возможно, уже удалён.'); return; }

    const { tags, best, title, body } = parseCaption(newText, null);
    const current = buildMoment({
      title, tripId: entry.tripId, cityName: entry.cityName, citySlug: entry.citySlug,
      date: entry.date, location: entry.location ?? null, tags,
      media: (entry.mediaKeys ?? []).map((src, i) => ({ type: src.endsWith('.mp4') ? 'video' : 'photo', src, alt: title, best: best && i === 0 })),
      body,
    });
    await ghPutFile(env, `src/content/moments/${entry.momentId}.md`,
      bufToBase64(new TextEncoder().encode(current).buffer),
      `Правка момента: ${title} (${entry.momentId})`, file.sha);

    entry.title = title;
    await pushHistoryEntry(env, chatId, entry);
    await send(env, chatId, `✏️ Обновлено: «${title}». Деплой ~1 мин.`);
  } catch (err) {
    await send(env, chatId, `❌ Не удалось обновить: ${String(err.message ?? err).slice(0, 200)}`);
  }
}

// ─── История публикаций (KV) ─────────────────────────────────────────────────

async function getHistory(env, chatId) {
  return (await env.BLOG_KV.get(`history:${chatId}`, 'json')) ?? [];
}

async function saveHistory(env, chatId, history) {
  await env.BLOG_KV.put(`history:${chatId}`, JSON.stringify(history.slice(-20)));
}

async function pushHistory(env, chatId, entry) {
  const history = await getHistory(env, chatId);
  history.push(entry);
  await saveHistory(env, chatId, history);
}

async function pushHistoryEntry(env, chatId, entry) {
  const history = await getHistory(env, chatId);
  const idx = history.findIndex((h) => h.momentId === entry.momentId);
  if (idx >= 0) history[idx] = entry;
  await saveHistory(env, chatId, history);
}

async function findHistoryByBotMessage(env, chatId, botMessageId) {
  const history = await getHistory(env, chatId);
  return history.find((h) => h.botMessageId === botMessageId) ?? null;
}

// ─── Альбомы: буферизация через Durable Object ───────────────────────────────
// KV не умеет атомарных операций — склейка media_group через него гонялась
// и теряла альбомы. DO даёт атомарное состояние + один alarm на группу.

async function bufferAlbumItem(env, msg, caption) {
  const item = extractMedia(msg);
  if (!item) return;
  const stub = env.ALBUMS.get(env.ALBUMS.idFromName(`album:${msg.media_group_id}`));
  await stub.fetch('https://albums/buffer', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      item,
      caption,
      chatId: msg.chat.id,
      date: msg.date,
    }),
  });
}

export class AlbumBuffer {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request) {
    const { item, caption, chatId, date } = await request.json();
    const buf = (await this.state.storage.get('buf')) ?? { items: [], captions: [], chatId, date };
    buf.items.push(item);
    if (caption) buf.captions.push(caption);
    await this.state.storage.put('buf', buf);
    // Один alarm на группу: продлеваем только если старый сработает слишком рано
    const current = await this.state.storage.getAlarm();
    if (!current || current < Date.now() + 4000) {
      await this.state.storage.setAlarm(Date.now() + 5000);
    }
    return new Response('OK');
  }

  async alarm() {
    const buf = await this.state.storage.get('buf');
    await this.state.storage.delete('buf');
    if (!buf || buf.items.length === 0) return;
    try {
      await publish(this.env, buf.chatId, {
        items: buf.items,
        caption: buf.captions[0] ?? '',
        messageDate: buf.date,
      });
    } catch (err) {
      console.error('album publish:', err);
      await send(this.env, buf.chatId, `❌ Не удалось опубликовать альбом: ${String(err.message ?? err).slice(0, 200)}`);
    }
  }
}

function extractMedia(msg) {
  if (msg.photo?.length) {
    const largest = msg.photo[msg.photo.length - 1];
    return { kind: 'photo', fileId: largest.file_id };
  }
  if (msg.video) return { kind: 'video', fileId: msg.video.file_id };
  if (msg.document && /\.(mp4|mov|webm|jpe?g|png)$/i.test(msg.document.file_name ?? '')) {
    const isVideo = msg.document.mime_type?.startsWith('video') || /\.(mp4|mov|webm)$/i.test(msg.document.file_name);
    return { kind: isVideo ? 'video' : 'photo', fileId: msg.document.file_id };
  }
  return null;
}

// ─── Разбор подписи ──────────────────────────────────────────────────────────

function parseCaption(caption, messageDate) {
  let text = caption;
  const best = /^⭐/.test(text);
  if (best) text = text.slice(1).trim();

  const tags = [...text.matchAll(/#([\p{L}\p{N}_-]+)/gu)].map((m) => m[1].toLowerCase());
  text = text.replace(/#[\p{L}\p{N}_-]+/gu, '').replace(/[ \t]+\n/g, '\n').trim();

  const fallbackTitle = `Момент ${messageDate ? formatDate(messageDate, { TZ_OFFSET_HOURS: '4' }) : 'без даты'}`;
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  let title = '';
  let body = '';

  if (lines.length === 0) {
    title = fallbackTitle;
  } else if (lines.length > 1) {
    // Многострочная: первая строка — заголовок, остальное — текст.
    title = lines[0].slice(0, 60);
    body = lines.slice(1).join('\n').trim();
  } else {
    // Одним абзацем: первая фраза — заголовок, остальное — текст (без дубля).
    const single = lines[0];
    if (single.length <= 60) {
      title = single;
    } else {
      const m = single.match(/^.{10,60}?(?:[.!?…]+(?=\s|$))/u);
      const sentence = (m ? m[0] : single.split(/\s+/).slice(0, 6).join(' ')).trim();
      title = sentence.slice(0, 60) || single.slice(0, 60);
      body = single.slice(sentence.length).trim();
    }
  }
  return { tags, best, title, body };
}

// ─── GitHub ──────────────────────────────────────────────────────────────────

function ghHeaders(env) {
  return {
    Authorization: `Bearer ${env.GITHUB_TOKEN}`,
    'Content-Type': 'application/json',
    'User-Agent': 'sledom-blog-bot',
    Accept: 'application/vnd.github+json',
  };
}

async function ghPutFile(env, path, base64Content, message, sha = undefined) {
  const body = { message, content: base64Content, branch: env.GITHUB_BRANCH };
  if (sha) body.sha = sha;
  const res = await fetch(
    `${GH_API}/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/contents/${encodeURI(path)}`,
    { method: 'PUT', headers: ghHeaders(env), body: JSON.stringify(body) },
  );
  if (!res.ok) throw new Error(`GitHub ${res.status}: ${(await res.text()).slice(0, 150)}`);
}

async function ghDeleteFile(env, path, message) {
  const file = await ghGetJson(env, path);
  if (!file) return; // уже удалён
  const res = await fetch(
    `${GH_API}/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/contents/${encodeURI(path)}`,
    { method: 'DELETE', headers: ghHeaders(env), body: JSON.stringify({ message, sha: file.sha, branch: env.GITHUB_BRANCH }) },
  );
  if (!res.ok) throw new Error(`GitHub DELETE ${res.status}: ${(await res.text()).slice(0, 150)}`);
}

async function ghGetJson(env, path) {
  const res = await fetch(`${GH_API}/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/contents/${encodeURI(path)}?ref=${env.GITHUB_BRANCH}`, {
    headers: ghHeaders(env),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub ${res.status}`);
  return res.json();
}

async function uniqueMomentId(env, tripId, date) {
  const compact = date.replaceAll('-', '');
  for (let n = 1; n <= 20; n++) {
    const id = n === 1 ? `${tripId}-${compact}` : `${tripId}-${compact}-${n}`;
    const existing = await ghGetJson(env, `src/content/moments/${id}.md`);
    if (!existing) return id;
  }
  throw new Error('Не удалось подобрать id момента');
}

// Список поездок и городов — из репозитория, кэш в KV на 1 час
async function getTrips(env) {
  const cached = await env.BLOG_KV.get('trips-cache', 'json');
  if (cached) return cached;

  const files = await ghGetJson(env, 'src/content/trips');
  const trips = [];
  for (const file of files.filter((f) => f.name.endsWith('.md'))) {
    const res = await fetch(file.download_url);
    const md = await res.text();
    const title = md.match(/^title:\s*"(.+)"/m)?.[1] ?? file.name;
    const tzOffset = Number(md.match(/^tzOffset:\s*(-?\d+(?:\.\d+)?)/m)?.[1] ?? env.TZ_OFFSET_HOURS ?? 4);
    const cities = [...md.matchAll(/- name:\s*"(.+?)"[\s\S]*?slug:\s*"(.+?)"[\s\S]*?coordinates:\s*\{\s*lat:\s*(-?[\d.]+),\s*lng:\s*(-?[\d.]+)\s*\}/g)]
      .map((m) => ({ name: m[1], slug: m[2], coordinates: { lat: parseFloat(m[3]), lng: parseFloat(m[4]) } }));
    trips.push({ id: file.name.replace(/\.md$/, ''), title, cities, tzOffset });
  }
  await env.BLOG_KV.put('trips-cache', JSON.stringify(trips), { expirationTtl: 3600 });
  return trips;
}

// ─── Telegram API ────────────────────────────────────────────────────────────

async function tg(env, method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(`Telegram ${method}: ${data.description}`);
  return data.result;
}

async function send(env, chatId, text, extra = {}) {
  return tg(env, 'sendMessage', { chat_id: chatId, text, disable_web_page_preview: true, ...extra });
}

async function downloadTgFile(env, filePath) {
  const res = await fetch(`https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${filePath}`);
  if (!res.ok) throw new Error(`Скачивание файла: HTTP ${res.status}`);
  return res.arrayBuffer();
}

// ─── Контекст (KV) ───────────────────────────────────────────────────────────

async function getCtx(env, chatId) {
  return (await env.BLOG_KV.get(`ctx:${chatId}`, 'json')) ?? {};
}

async function setCtx(env, chatId, ctx) {
  await env.BLOG_KV.put(`ctx:${chatId}`, JSON.stringify(ctx));
}

// ─── Утилиты ─────────────────────────────────────────────────────────────────

function formatDate(unixSeconds, env) {
  const offset = Number(env.TZ_OFFSET_HOURS ?? 4);
  return new Date((unixSeconds + offset * 3600) * 1000).toISOString().slice(0, 10);
}

function extFromPath(filePath, fallback) {
  const m = filePath.match(/\.([a-z0-9]+)$/i);
  return m ? `.${m[1].toLowerCase()}` : fallback;
}

function bufToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
