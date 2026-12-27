import { checkDistribution } from "./distribution.js";
import { check, entry, transfer, reorder, session } from "./youtube.js";
import {
  state,
  get,
  write,
  matches,
  checkpoint,
  snapshot,
  local,
  update,
} from "./db.js";
export const names = {
  create_playlist: "Создание",
  rename_playlist: "Переименование",
  move_video: "Перенос",
  copy_video: "Копирование",
  remove_video: "Удаление записи",
  reorder_playlist: "Изменение порядка",
  merge_playlists: "Объединение копированием",
  set_tags: "Теги",
  set_summary: "Конспект",
  set_priority: "Приоритет",
  mark_for_review: "Проверка",
};
export const fields = {
  set_tags: "tags",
  set_summary: "summary",
  set_priority: "priority",
  mark_for_review: "review",
};
export const destructive = (a) =>
  [
    "move_video",
    "remove_video",
    "reorder_playlist",
    "rename_playlist",
  ].includes(a.action);
// Реализованы только ключевые слова, используемые в локальной схеме v1.
export function valid(x, s) {
  if ("const" in s) return x === s.const;
  if (s.oneOf) return s.oneOf.filter((o) => valid(x, o)).length === 1;
  switch (s.type) {
    case "string":
      return (
        typeof x === "string" &&
        x.length <= s.maxLength &&
        (!s.pattern || new RegExp(s.pattern).test(x)) &&
        (!s.minLength || x.length >= s.minLength)
      );
    case "integer":
      return Number.isInteger(x) && x >= s.minimum && x <= s.maximum;
    case "boolean":
      return typeof x === "boolean";
    case "array":
      return (
        Array.isArray(x) &&
        x.length >= s.minItems &&
        x.length <= s.maxItems &&
        new Set(x).size === x.length &&
        x.every((y) => valid(y, s.items))
      );
    case "object":
      return (
        x !== null &&
        typeof x === "object" &&
        !Array.isArray(x) &&
        s.required.every((k) => Object.hasOwn(x, k)) &&
        Object.keys(x).every(
          (k) => Object.hasOwn(s.properties, k) && valid(x[k], s.properties[k]),
        )
      );
    default:
      return false;
  }
}
let schema;
export async function validate(plan, s = undefined) {
  schema ??= await (
    await fetch(new URL("./actions-schema.json", import.meta.url))
  ).json();
  check(
    valid(plan, schema),
    "Неверная схема v1. Проверьте поля и типы команд.",
  );
  s ??= await state();
  const snap = await get("snapshots", plan.snapshotId);
  check(
    await matches(s, snap),
    "Снимок неизвестен или устарел. Повторите экспорт.",
  );
  const source = snap.batch ? await get("snapshots", snap.batch) : snap;
  if (source.distribution) checkDistribution(plan, s, source.distribution);
  const used = new Set((await get("history")).map((h) => h.id));
  return inspect(plan, s, new Set(source.ids), used);
}
export function inspect(plan, s, allowed, used) {
  const refs = new Map(),
    touch = new Set(),
    sorted = new Set(),
    changed = new Set(),
    warnings = [];
  for (const a of plan.actions) {
    const fail = (msg) => a.id + " · " + msg;
    check(!used.has(a.id), fail("ID повторён или уже исполнялся"));
    used.add(a.id);
    if (a.ref) {
      check(!refs.has(a.ref), fail("Повтор ref"));
      refs.set(a.ref, a.id);
    }
    if (a.toRef)
      check(
        refs.has(a.toRef),
        fail("Необходимо предшествующее создание " + a.toRef),
      );
    if (a.videoId)
      check(
        s.index.has(a.videoId) && allowed.has(a.videoId),
        fail("Видео вне снимка"),
      );
    for (const id of [a.from, a.to, a.playlistId].filter(Boolean)) {
      const p = s.lists.get(id);
      check(
        p?.complete &&
          (p.editable || (a.action === "merge_playlists" && id === a.from)),
        fail("Недоступен или неполон " + id),
      );
      if (a.action === "reorder_playlist") {
        check(!changed.has(id), fail("Сначала завершите изменения состава"));
        sorted.add(id);
      } else if (a.from || a.to) {
        check(!sorted.has(id), fail("Конфликт с сортировкой"));
        changed.add(id);
      }
    }
    if (a.from) check(a.from !== a.to, fail("Одинаковые списки"));
    if (a.from && a.videoId)
      check(
        entry(s.lists.get(a.from), a.videoId)?.key,
        fail("Нет однозначной записи с ключом"),
      );
    if (a.action === "rename_playlist")
      check(a.playlistId.startsWith("PL"), fail("Системное имя защищено"));
    if (a.order)
      check(
        a.order.length === s.lists.get(a.playlistId).rows.length &&
          a.order.every(
            (id) =>
              allowed.has(id) && entry(s.lists.get(a.playlistId), id)?.key,
          ),
        fail("Нужен полный порядок без повторов"),
      );
    const lock = (k) => {
      check(!touch.has(k), fail("Конфликт " + k));
      touch.add(k);
    };
    if (a.playlistId || fields[a.action])
      lock(a.action + ":" + (a.playlistId || a.videoId));
    if (a.from && a.videoId) lock(a.from + ":" + a.videoId);
    if (a.to || a.toRef) {
      const ids = a.videoId
        ? [a.videoId]
        : [...new Set(s.lists.get(a.from).rows.map((r) => r.id))];
      check(
        ids.length && ids.every((id) => allowed.has(id)),
        fail("Пустой список или видео вне снимка"),
      );
      for (const id of ids) {
        lock((a.to || "@" + a.toRef) + ":" + id);
        if (a.to && entry(s.lists.get(a.to), id))
          warnings.push(fail(id + " уже в цели. Копирование пропускается."));
      }
    }
  }
  return warnings;
}
const keys = (p) => JSON.stringify(p.rows.map((r) => [r.id, r.key]));
export async function perform(api, a, s, stop) {
  const field = fields[a.action];
  const v = s.index.get(a.videoId);
  const undo = [];
  if (field) {
    const { lists, ...video } = v;
    undo.push({ action: a.action, videoId: v.id, [field]: local(v)[field] });
    return { videos: [{ ...video, [field]: a[field] }], undo };
  }
  for (const id of new Set([a.from, a.to, a.playlistId].filter(Boolean))) {
    const fresh = await api.full(id),
      old = s.lists.get(id);
    check(
      keys(fresh) === keys(old) &&
        (!fresh.name || fresh.name === old.name) &&
        (fresh.editable || (a.action === "merge_playlists" && id === a.from)),
      "Список изменился. Синхронизируйте " + id,
    );
  }
  const touched = [a.from, a.to, a.playlistId].filter(Boolean);
  let created;
  if (a.action === "create_playlist") {
    created = await api.create(a.name);
    touched.push(created);
  } else if (a.action === "rename_playlist") {
    const id = a.playlistId;
    await api.edit(id, {
      action: "ACTION_SET_PLAYLIST_NAME",
      playlistName: a.name,
    });
    check((await api.full(id)).name === a.name, "Имя не подтверждено");
    undo.push({ action: a.action, playlistId: id, name: s.lists.get(id).name });
  } else if (a.order) {
    await reorder(api, a.playlistId, a.order);
    undo.push({
      action: a.action,
      playlistId: a.playlistId,
      order: s.lists.get(a.playlistId).rows.map((r) => r.id),
    });
  } else {
    const merge = a.action === "merge_playlists";
    const ids = merge
      ? [...new Set(s.lists.get(a.from).rows.map((r) => r.id))]
      : [a.videoId];
    for (const videoId of ids) {
      const from = merge ? undefined : a.from;
      const added = await transfer(api, { videoId, from, to: a.to }, stop);
      if (from && added)
        undo.push({ action: "move_video", videoId, from: a.to, to: from });
      else if (from) undo.push({ action: "copy_video", videoId, to: from });
      else if (added)
        undo.push({ action: "remove_video", videoId, from: a.to });
    }
  }
  for (const id of touched) await update(id, await api.full(id), a.name);
  return { created, undo };
}
export async function execute(plan, stop, resume = false) {
  await validate(plan);
  const s = await state();
  const source = await get("snapshots", plan.snapshotId);
  const batch = resume
    ? (await get("meta", "plan")).batch
    : source.batch || (await snapshot(s, source.ids, source.distribution));
  const rest = structuredClone(plan);
  async function save(extra = {}) {
    await write({ ...extra, meta: [{ id: "plan", batch, rest }] });
  }
  await save();
  async function run(api) {
    while (rest.actions.length && !stop()) {
      const a = rest.actions[0],
        before = await state();
      check(
        await matches(before, await get("snapshots", rest.snapshotId)),
        "Библиотека изменилась",
      );
      const h = {
        id: a.id,
        batch,
        time: Date.now(),
        before: rest.snapshotId,
        target: a,
        result: "Начато",
        undo: [],
      };
      await write({ history: [h] });
      try {
        const result = await perform(api, a, before, stop);
        if (result.created)
          for (const dep of rest.actions)
            if (dep.toRef === a.ref) {
              dep.to = result.created;
              delete dep.toRef;
            }
        if (result.videos) await write({ videos: result.videos });
        h.created = result.created;
        h.undo = result.undo;
        h.result = "Готово";
        rest.actions.shift();
        h.after = rest.snapshotId = await checkpoint(await state(), batch);
        await save({ history: [h] });
      } catch (e) {
        h.result = e.partial ? "Частично" : "Сбой · проверьте состояние";
        h.error = e.message;
        await write({ history: [h] });
        throw e;
      }
    }
  }
  if (plan.actions.every((a) => fields[a.action])) await run(null);
  else await session(run, stop);
}
