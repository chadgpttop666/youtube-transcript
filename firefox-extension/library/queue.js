import { get, write, state, update, visible } from "./db.js";
import { wait, session, captions, check } from "./youtube.js";
export const errors = ["temporary", "limit", "auth", "unavailable"];
export const labels = {
  new: "Не проверено",
  queued: "В очереди",
  loading: "Загружается",
  manual: "Авторские",
  auto: "Автоматические",
  missing: "Нет субтитров",
  unavailable: "Недоступно",
  auth: "Нужен вход",
  temporary: "Ошибка",
  limit: "Лимит запросов",
  cancelled: "Отменено",
};
export async function sync(ids, stop, report) {
  let warning = "";
  await session(async (api) => {
    let lists = ids.map((id) => ({ id }));
    if (!lists.length) {
      const cat = await api.catalog();
      lists = [
        ...new Map(
          [...cat.rows, { id: "WL", name: "Смотреть позже" }].map((p) => [
            p.id,
            p,
          ]),
        ).values(),
      ];
      if (!cat.complete) warning = "Каталог частичный. " + cat.error;
      if (cat.error === "limit") throw Error("limit");
    }
    for (const [i, l] of lists.entries()) {
      if (stop()) break;
      await report(`${i + 1}/${lists.length} · ${l.name || l.id}`);
      const p = await api.read(l.id);
      await update(l.id, p, l.name);
      if (!p.complete)
        warning = "Частичная синхронизация. Проверьте раздел «Плейлисты».";
      if (["limit", "auth"].includes(p.error)) throw Error(p.error);
    }
  }, stop);
  return warning;
}
export async function enqueue(ids) {
  const s = await state();
  const jobs = [...new Set(ids)]
    .filter(
      (id) =>
        s.index.has(id) && !["manual", "auto"].includes(s.index.get(id).status),
    )
    .map((id) => ({ id, status: "queued" }));
  check(jobs.length, "Нет новых заданий");
  const videos = jobs.map(({ id }) => {
    const { lists, ...v } = s.index.get(id);
    return { ...v, status: "queued" };
  });
  await write(
    { videos, downloads: jobs, meta: [{ id: "queue", mode: "running" }] },
    ["downloads"],
  );
}
export async function recover() {
  const jobs = (await get("downloads")).filter((j) => j.status === "loading");
  for (const j of jobs) await mark(j, "queued");
}
async function mark(j, status, meta = {}, transcript, mode) {
  const v = await get("videos", j.id);
  const data = {
    videos: [{ ...v, ...visible(meta), status }],
    downloads: [{ ...j, status }],
  };
  if (transcript) {
    const enc = new TextEncoder();
    data.videos[0].bytes = transcript.snippets.reduce(
      (n, x) => n + enc.encode(x.text).length + 3,
      0,
    );
    data.transcripts = [transcript];
  }
  if (mode) data.meta = [{ id: "queue", mode }];
  await write(data);
}
export async function control(mode) {
  await write({ meta: [{ id: "queue", mode }] });
  if (mode === "running")
    for (const j of await get("downloads"))
      if (["auth", "limit"].includes(j.status)) await mark(j, "queued");
  if (mode === "cancelled")
    for (const j of await get("downloads"))
      if (["loading", "queued"].includes(j.status)) await mark(j, "cancelled");
}
export async function drain(load = captions, delay = 3000) {
  await recover();
  const mode = async () => (await get("meta", "queue"))?.mode;
  for (const j of await get("downloads")) {
    if (j.status !== "queued") continue;
    if ((await mode()) !== "running") return;
    const started = Date.now();
    await mark(j, "loading");
    let result;
    try {
      result = await load(j.id);
    } catch (e) {
      result = { status: errors.includes(e.message) ? e.message : "temporary" };
    }
    if ((await mode()) === "cancelled") {
      await mark(j, "cancelled");
      return;
    }
    const pause = ["auth", "limit"].includes(result.status);
    await mark(
      { ...j, elapsed: Date.now() - started + delay },
      result.status,
      result.meta,
      result.transcript,
      pause ? "paused" : undefined,
    );
    if (pause) return;
    await wait(delay);
  }
  if ((await mode()) === "running") await control("done");
}
