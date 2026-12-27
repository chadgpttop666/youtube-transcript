import { check, videoID, listID } from "./youtube.js";
const stores = [
  "videos",
  "playlists",
  "transcripts",
  "downloads",
  "snapshots",
  "history",
  "meta",
];
let connection;
function open() {
  return (connection ??= new Promise((resolve, reject) => {
    const q = indexedDB.open("youtube-library", 2);
    q.onupgradeneeded = (e) => {
      if (e.oldVersion < 1)
        for (const k of stores.slice(0, 3))
          q.result.createObjectStore(k, { keyPath: "id" });
      if (e.oldVersion < 2)
        for (const k of stores.slice(3))
          q.result.createObjectStore(k, { keyPath: "id" });
    };
    q.onsuccess = () => resolve(q.result);
    q.onerror = () => reject(q.error);
  }));
}
export async function write(data, clear = []) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(
      [...new Set([...Object.keys(data), ...clear])],
      "readwrite",
    );
    t.oncomplete = resolve;
    t.onabort = () => reject(t.error || Error("Сбой записи"));
    try {
      for (const k of clear) t.objectStore(k).clear();
      for (const [k, rows] of Object.entries(data))
        for (const r of rows) t.objectStore(k).put(r);
    } catch (e) {
      t.abort();
      reject(e);
    }
  });
}
export async function get(store, id) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const s = db.transaction(store).objectStore(store);
    const q = id === undefined ? s.getAll() : s.get(id);
    q.onsuccess = () => resolve(q.result);
    q.onerror = () => reject(q.error);
  });
}
export const visible = (x) =>
  Object.fromEntries(
    Object.entries(x).filter(([, v]) => v !== undefined && v !== ""),
  );
export async function state() {
  const [videos, playlists] = await Promise.all([
    get("videos"),
    get("playlists"),
  ]);
  const index = new Map(videos.map((v) => [v.id, { ...v, lists: [] }]));
  for (const p of playlists)
    p.rows.forEach(({ id }, i) =>
      index.get(id)?.lists.push({ id: p.id, name: p.name, position: i + 1 }),
    );
  return {
    videos: [...index.values()],
    playlists,
    index,
    lists: new Map(playlists.map((p) => [p.id, p])),
  };
}
export async function update(id, p, name) {
  const { index, lists } = await state();
  const old = lists.get(id);
  const videos = new Map();
  for (const { key, ...v } of p.rows) {
    const { lists: _, ...prior } = index.get(v.id) || { status: "new" };
    const merged = { ...prior, ...visible(v) };
    if (v.available === false && prior.title) merged.title = prior.title;
    videos.set(v.id, merged);
  }
  const rows = p.rows.map(({ id, key }) => ({ id, key }));
  if (!p.complete && old) {
    const seen = new Set(rows.map((r) => r.key || r.id));
    rows.push(...old.rows.filter((r) => !seen.has(r.key || r.id)));
  }
  const playlist = {
    id,
    name: p.name || name || old?.name || id,
    rows,
    complete: p.complete,
    availableOnly: p.availableOnly === true,
    editable: p.complete && p.editable,
    deletable: !!(p.complete && p.editable && p.deleteIds?.includes(id)),
    description: p.description,
    privacy: p.privacy,
    error: p.error,
    received: p.rows.length,
    expected: p.count,
    unavailable: p.rows.filter((r) => r.available === false).length,
    time: Date.now(),
    added: [...videos.keys()].filter((k) => !index.has(k)).length,
    changed: JSON.stringify(rows) !== JSON.stringify(old?.rows),
  };
  await write({ videos: [...videos.values()], playlists: [playlist] });
  return playlist;
}
export function local(v) {
  return {
    tags: v.tags || [],
    priority: v.priority || 0,
    summary: v.summary || "",
    review: !!v.review,
    checked: !!v.checked,
  };
}
export function structure(s) {
  return JSON.stringify([
    s.playlists.map((p) => [
      p.id,
      p.name,
      p.complete,
      p.editable,
      p.rows.map((r) => [r.id, r.key]),
    ]),
    s.videos.map((v) => [v.id, local(v)]),
  ]);
}
export async function matches(s, snap) {
  if (!snap) return false;
  if (snap.structure) return snap.structure === structure(s);
  return snap.digest === (await digest(s));
}
async function digest(s) {
  const buf = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(structure(s)),
  );
  return Array.from(new Uint8Array(buf)).join(".");
}
export async function checkpoint(s, batch) {
  const id = crypto.randomUUID();
  await write({
    snapshots: [{ id, time: Date.now(), digest: await digest(s), batch }],
  });
  return id;
}
export async function snapshot(
  s,
  ids = s.videos.map((v) => v.id),
  distribution,
) {
  const snap = {
    id: crypto.randomUUID(),
    time: Date.now(),
    structure: structure(s),
    ids,
    distribution,
  };
  await write({ snapshots: [snap] });
  return snap.id;
}
export async function backup() {
  return {
    version: 1,
    data: Object.fromEntries(
      await Promise.all(stores.map(async (k) => [k, await get(k)])),
    ),
  };
}
export async function restore(file) {
  check(file?.version === 1, "Версия копии");
  const d = file.data;
  for (const k of stores)
    check(
      Array.isArray(d[k]) &&
        d[k].every((r) => typeof r.id === "string") &&
        new Set(d[k].map((r) => r.id)).size === d[k].length,
      "Повреждена копия",
    );
  const ids = new Set(d.videos.map((v) => v.id));
  for (const v of d.videos)
    check(
      videoID.test(v.id) &&
        Array.isArray(v.tags || []) &&
        (!v.title || typeof v.title === "string"),
    );
  for (const p of d.playlists)
    check(
      listID.test(p.id) &&
        typeof p.name === "string" &&
        p.rows.every(
          (r) => ids.has(r.id) && (!r.key || typeof r.key === "string"),
        ),
    );
  for (const t of d.transcripts)
    check(
      ids.has(t.id) &&
        t.snippets.every(
          (r) =>
            typeof r.text === "string" &&
            Number.isFinite(r.start) &&
            Number.isFinite(r.duration),
        ),
    );
  for (const j of d.downloads) check(ids.has(j.id));
  // Копия не может запустить сохранённый план или сетевую очередь.
  d.meta = [{ id: "queue", mode: "paused" }];
  await write(Object.fromEntries(stores.map((k) => [k, d[k]])), stores);
}

// Remove only the list and commit its history together. Videos and texts remain.
export async function forgetPlaylist(id, record) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(["playlists", "history"], "readwrite");
    tx.oncomplete = resolve;
    tx.onabort = () =>
      reject(tx.error || Error("Ошибка удаления локальной записи"));
    tx.objectStore("history").put(record);
    tx.objectStore("playlists").delete(id);
  });
}
