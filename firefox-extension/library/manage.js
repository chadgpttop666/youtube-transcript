import { write, state, snapshot, update, forgetPlaylist } from "./db.js";
import { session, check, listID, videoID } from "./youtube.js";

export const managementNames = {
  add_video: "Добавление по ссылке",
  delete_playlist: "Удаление плейлиста в YouTube",
  forget_playlist: "Удаление из локальной библиотеки",
  description: "Описание плейлиста",
  privacy: "Доступ к плейлисту",
};
export const visibility = {
  PRIVATE: "Приватный",
  UNLISTED: "По ссылке",
  PUBLIC: "Публичный",
};
const order = (p) => JSON.stringify(p.rows.map((r) => [r.id, r.key]));
export function canDelete(p) {
  return !!(
    p?.complete &&
    p.editable &&
    p.deletable &&
    /^PL[\w-]+$/.test(p.id)
  );
}

// These actions are available only in the management dialog. They are never
// accepted by the JSON command protocol or replayed by the action queue.
export async function manage(input, stop, open = session) {
  const { id, action, version, confirmation, value, approved } = input;
  check(
    approved === true &&
      typeof id === "string" &&
      listID.test(id) &&
      Object.hasOwn(managementNames, action),
    "Некорректная операция",
  );
  const s = await state(),
    p = s.lists.get(id);
  check(p && p.time === version, "Список изменился. Откройте его заново.");
  const remove = action === "delete_playlist",
    local = action === "forget_playlist";
  if (action === "add_video")
    check(
      typeof value === "string" && videoID.test(value),
      "Проверьте ID видео",
    );
  if (!local)
    check(
      p.complete &&
        p.editable &&
        (action === "add_video" || id.startsWith("PL")),
      "Изменение этого списка недоступно",
    );
  if (remove)
    check(
      canDelete(p) && p.name && confirmation === p.name,
      "Для удаления нужно точное название и право удаления",
    );
  if (action === "privacy")
    check(
      Object.hasOwn(visibility, value) &&
        typeof value === "string" &&
        p.privacy !== value,
      "Проверьте режим доступа",
    );
  if (action === "description")
    check(
      typeof value === "string" &&
        value.length <= 5000 &&
        value !== p.description,
      "Проверьте описание",
    );
  const before = await snapshot(s),
    commandId = crypto.randomUUID();
  const record = {
    id: commandId,
    batch: before,
    time: Date.now(),
    before,
    target: { action, playlistId: id, name: p.name, value },
    previous: {
      privacy: p.privacy,
      description: p.description,
      count: p.rows.length,
    },
    result: "Начато",
    undo: [],
  };
  const save = () => write({ history: [record] });
  await save();
  let sent = false;
  try {
    if (!local)
      await open(async (api) => {
        const fresh = await api.full(id);
        check(
          fresh.editable && fresh.name === p.name && order(fresh) === order(p),
          "Состав, название или права изменились. Обновите список.",
        );
        check(!stop(), "Отменено");
        if (action === "add_video") {
          check(
            !fresh.rows.some((r) => r.id === value),
            "Видео уже есть в списке",
          );
          sent = true;
          await api.edit(id, {
            action: "ACTION_ADD_VIDEO",
            addedVideoId: value,
          });
          const after = await api.full(id);
          const added = after.rows.filter((r) => r.id === value);
          check(added.length === 1, "Добавление не подтверждено");
          await update(id, after, p.name);
          if (added[0].key)
            record.undo = [
              { action: "remove_video", from: id, videoId: value },
            ];
          return;
        }
        if (remove) {
          check(
            fresh.deleteIds?.includes(id),
            "YouTube не подтвердил право удаления",
          );
          const catalog = await api.catalog();
          check(
            catalog.complete && catalog.rows.some((r) => r.id === id),
            "Список не подтверждён в каталоге",
          );
          check(!stop(), "Отменено");
          sent = true;
          await api.deletePlaylist(id);
          return;
        }
        check(
          fresh[action] === p[action],
          "Параметры изменились. Обновите список.",
        );
        const change =
          action === "privacy"
            ? { action: "ACTION_SET_PLAYLIST_PRIVACY", playlistPrivacy: value }
            : {
                action: "ACTION_SET_PLAYLIST_DESCRIPTION",
                playlistDescription: value,
              };
        sent = true;
        await api.edit(id, change);
        const after = await api.full(id);
        check(after[action] === value, "YouTube не подтвердил изменение");
        await update(id, after, p.name);
      }, stop);
    if (remove) {
      // A new document is required. ytInitialData in the first tab is stale.
      await open(async (api) => {
        const catalog = await api.catalog();
        check(
          catalog.complete && !catalog.rows.some((r) => r.id === id),
          "Удаление не подтверждено",
        );
      }, stop);
    }
    record.result = "Готово";
    if (local || remove) await forgetPlaylist(id, record);
    else await save();
  } catch (e) {
    record.result = sent ? "Результат не подтверждён" : "Не выполнено";
    record.error = e.message;
    await save();
    if (sent)
      throw Error(
        "Проверьте результат в YouTube и синхронизируйте список перед повтором. " +
          e.message,
      );
    throw e;
  }
}

export function parseVideo(value) {
  const raw = value.trim();
  if (videoID.test(raw)) return raw;
  const u = new URL(raw);
  check(
    u.protocol === "https:" &&
      ["youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be"].includes(
        u.hostname,
      ),
    "Нужна ссылка YouTube",
  );
  const id =
    u.hostname === "youtu.be"
      ? u.pathname.slice(1)
      : u.pathname === "/watch"
        ? u.searchParams.get("v")
        : u.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]{11})/)?.[1];
  check(videoID.test(id || ""), "Не удалось распознать ID видео");
  return id;
}
