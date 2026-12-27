import { timing } from "./timing.js";
import { get, write, state, update, visible } from "./db.js";
import {
  wait,
  session,
  captions,
  check,
  lost,
  disconnected,
  needsSync,
} from "./youtube.js";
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

export async function requestSync(send, ids) {
  const runId = crypto.randomUUID();
  let failures = 0;
  // Even if the acknowledgement is lost, only retry the status query.
  for (let first = true; ; first = false) {
    let status;
    try {
      status = first
        ? await send("sync-start", { runId, ids })
        : await send("sync-status", { runId });
    } catch (e) {
      if (!disconnected(e)) throw e;
    }
    if (status?.unknown || (!status && ++failures > 2)) {
      // The background page restarted or the reply channel was closed.
      const run = (await get("meta", "syncLog"))?.runs.find(
        (r) => r.runId === runId,
      );
      check(
        run?.finished,
        "Нет подтверждения завершения синхронизации. Проверьте журнал и повторите загрузку неполных списков.",
      );
      check(!run.failed, labels[run.result] || run.result);
      return;
    }
    if (status) {
      failures = 0;
      check(!status.error, status.error);
      if (!status.running) return;
    }
    await wait(2000);
  }
}

export async function sync(ids, stop, report, open = session, runId) {
  const options = timing((await get("meta", "syncSpeed"))?.mode);
  const run = {
    runId,
    time: Date.now(),
    mode: options.mode,
    entries: [],
    result: "В процессе",
  };
  const previous = (await get("meta", "syncLog"))?.runs || [];
  for (const prior of previous)
    if (!prior.finished && prior.result === "В процессе")
      prior.result = "Прервано без подтверждения";
  const log = { id: "syncLog", runs: [run, ...previous.slice(0, 19)] };
  const save = () => write({ meta: [log] });
  let current = "Каталог",
    progressLabel = current;
  const note = (reason, info = {}) =>
    run.entries.push({ time: Date.now(), list: current, reason, ...info });
  options.retry = (reason) => note(reason);
  options.onPage = (pages, received, expected) => {
    const total = expected == null ? "" : " из " + expected;
    return report(
      progressLabel +
        " · загружено " +
        received +
        total +
        " видео · страница " +
        pages,
    );
  };
  const record = (p) =>
    note(p.complete ? "Получено" : p.error || "Частично", {
      pages: p.pages || 0,
      received: p.rows.length,
      expected: p.count,
      noId: p.noId || 0,
      unavailable: p.rows.filter((r) => r.available === false).length,
    });
  await save();
  try {
    const result = await scanLibrary(
      ids,
      stop,
      report,
      (fn, stop, pageId) => open(fn, stop, pageId, options),
      {
        select: (name, label) => {
          current = name;
          progressLabel = label;
        },
        record,
        note,
        save,
      },
    );
    run.result = stop() ? "Остановлено" : result || "Завершено";
    return result;
  } catch (e) {
    run.failed = true;
    run.result = e.message;
    note(e.message);
    throw e;
  } finally {
    run.finished = Date.now();
    await save();
  }
}
async function scanLibrary(ids, stop, report, open, log) {
  let lists = ids.map((id) => ({ id })),
    index = 0,
    partial = 0,
    warning = "";
  const fatal = (error) => ["auth", "limit", lost].includes(error);
  async function scan(api) {
    if (!lists.length) {
      await report("Читаю каталог плейлистов…");
      const cat = await api.catalog();
      log.record(cat);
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
      const label = `${index + 1}/${lists.length} · ${l.name || l.id}`;
      log.select((l.name || l.id) + " [" + l.id + "]", label);
      await report(label);
      let p = await api.read(l.id);
      if (p.short && !stop()) {
        log.record(p);
        log.note("Счётчик больше результата. Повторная сверка");
        await report("Сверяю количество · " + (l.name || l.id));
        const again = await api.read(l.id);
        if (again.complete || again.rows.length >= p.rows.length) p = again;
        else if (fatal(again.error)) p = { ...p, error: again.error };
        else log.record(again);
      }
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
          log.record(p);
          log.note("Проверка страницы плейлиста");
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
      log.record(p);
      await update(l.id, p, l.name);
      await log.save();
      if (fatal(p.error)) throw Error(p.error);
      if (needsSync(p)) partial++;
    }
  }
  try {
    await open(scan, stop);
  } catch (e) {
    if (e.message !== lost || stop()) throw e;
    log.note("Повторное открытие вкладки");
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
