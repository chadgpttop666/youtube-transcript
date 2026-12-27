import { get, write, state, update, visible } from "./db.js";
import { wait, session, captions, check, lost } from "./youtube.js";
export const errors = [
  "connection",
  "timeout",
  "temporary",
  "limit",
  "auth",
  "unavailable",
];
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
  connection: "Нет связи с вкладкой",
  timeout: "Таймаут вкладки",
  limit: "Лимит запросов",
  cancelled: "Отменено",
};
// Save discovered IDs before requesting their contents. An interrupted scan
// can then resume without losing the tail of a large catalogue.
async function rememberLists(lists) {
  const known = new Set((await get("playlists")).map((p) => p.id));
  const pending = lists
    .filter((p) => !known.has(p.id))
    .map(({ id, name }) => ({
      id,
      name: name || id,
      rows: [],
      complete: false,
      editable: false,
      error: "Ожидает синхронизации",
      added: 0,
      time: Date.now(),
    }));
  if (pending.length) await write({ playlists: pending });
}

export async function sync(ids, stop, report, open = session) {
  let lists = ids.map((id) => ({ id })),
    index = 0,
    partial = 0,
    warning = "";
  const fatal = (error) => ["auth", "limit", lost].includes(error);
  async function scan(api) {
    if (!lists.length) {
      await report("Читаю каталог плейлистов…");
      const cat = await api.catalog();
      if (cat.error === lost) {
        await rememberLists(cat.rows);
        throw Error(lost);
      }
      lists = [
        ...new Map(
          [{ id: "WL", name: "Смотреть позже" }, ...cat.rows].map((p) => [
            p.id,
            p,
          ]),
        ).values(),
      ];
      if (!cat.complete) warning = "Каталог частичный. " + cat.error;
      await rememberLists(lists);
      if (fatal(cat.error)) throw Error(cat.error);
    }
    for (; index < lists.length; index++) {
      if (stop()) return;
      const l = lists[index];
      await report(`${index + 1}/${lists.length} · ${l.name || l.id}`);
      let p = await api.read(l.id);
      // Ordinary playlist page as a read-only fallback for unrecognised browse
      // responses. Never try another route on rate limits or access denial.
      if (
        !p.complete &&
        !stop() &&
        !fatal(p.error) &&
        [
          "Формат списка не распознан",
          "Нет прогресса",
          "Повтор страницы",
        ].includes(p.error)
      ) {
        try {
          const alt = await open((other) => other.read(l.id), stop, l.id);
          if (
            alt.rows.length >= p.rows.length &&
            (alt.complete || alt.rows.length > p.rows.length)
          )
            p = alt;
          if (fatal(alt.error)) p = { ...p, complete: false, error: alt.error };
        } catch (e) {
          if (fatal(e.message)) p.error = e.message;
        }
      }
      await update(l.id, p, l.name);
      if (fatal(p.error)) throw Error(p.error);
      if (!p.complete) partial++;
    }
  }
  try {
    await open(scan, stop);
  } catch (e) {
    if (e.message !== lost || stop()) throw e;
    await report("Переподключаю рабочую вкладку…");
    await open(scan, stop);
  }
  return [
    warning,
    partial ? "Неполных списков: " + partial + ". Откройте «Плейлисты»." : "",
  ]
    .filter(Boolean)
    .join(" ");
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
