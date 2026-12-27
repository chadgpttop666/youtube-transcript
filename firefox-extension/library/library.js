import { get, write, state, snapshot, backup } from "./db.js";
import { labels, errors } from "./queue.js";
import { names, fields, destructive, validate } from "./commands.js";
import {
  build,
  zip,
  size,
  url,
  time,
  missing,
  instruction,
} from "./exchange.js";
import { check, listID } from "./youtube.js";
const $ = (q) => document.querySelector(q),
  root = $("section"),
  dlg = $("dialog");
const pages = [
  "Обзор",
  "Смотреть позже",
  "Все видео",
  "Плейлисты",
  "Без субтитров",
  "Загрузки",
  "Экспорт для ИИ",
  "Импорт команд",
  "История",
  "Настройки",
];
const icons = [
  "M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z",
  "M12 2a10 10 0 1 0 .01 0 M12 6v6l4 2",
  "M3 5h18v14H3z M10 9l5 3-5 3z",
  "M3 5h18 M3 11h10 M3 17h10 M17 12l5 4-5 4z",
  "M3 5h18v14H3z M6 13h3 M13 13h5 M3 2l18 20",
  "M12 3v12 M7 10l5 5 5-5 M3 16v5h18v-5",
  "M12 16V3 M7 8l5-5 5 5 M4 11v10h16V11",
  "M5 3h10l4 4v14H5z M12 8v9 M8 13l4 4 4-4",
  "M3 11a9 9 0 1 1 2 7 M3 4v7h6 M12 7v5l3 2",
  "M3 6h6m4 0h8M3 17h12m4 0h2M9 4h4v4H9zM15 15h4v4h-4z",
];
let s,
  page = 0,
  pid,
  selected = new Set(),
  offset = 0,
  grid = false,
  search = "",
  filter = "",
  sort = "",
  scope = [],
  chosen = new Set(),
  raw = "",
  revision = 0;
function el(tag, cls, ...kids) {
  const n = document.createElement(tag);
  n.className = cls;
  n.append(...kids);
  return n;
}
const box = (...x) => el("div", "box", ...x),
  bar = (...x) => el("div", "bar", ...x),
  h = (x) => el("h2", "", x),
  small = (x) => el("small", "", x);
function notice(msg = "") {
  $("#notice").textContent = msg;
}
function safe(fn) {
  return async (e) => {
    try {
      await fn(e);
    } catch (err) {
      notice(
        /Receiving end|establish connection/i.test(err.message)
          ? "Firefox потерял связь с расширением. Обновите вкладку библиотеки (F5) и проверьте доступ к www.youtube.com в about:addons."
          : err.message,
      );
      if (dlg.open) dlg.close();
      window.scrollTo(0, 0);
    }
  };
}
function btn(label, fn, cls = "") {
  const b = el("button", cls, label);
  b.onclick = safe(fn);
  return b;
}
function input(type, value = "") {
  const x = el("input", "");
  x.type = type;
  x.value = value;
  return x;
}
function tick(label, on, fn) {
  const x = input("checkbox");
  x.checked = on;
  x.onchange = safe(() => fn(x.checked));
  return el("label", "", x, " ", label);
}
function select(items, value, fn) {
  const x = el("select", "");
  for (const [k, v] of Object.entries(items)) x.add(new Option(v, k));
  x.value = value;
  x.onchange = safe(() => fn(x.value));
  return x;
}
function table(headers, rows) {
  const t = el(
    "table",
    "",
    el("thead", "", el("tr", "", ...headers.map((x) => el("th", "", x)))),
    el(
      "tbody",
      "",
      ...rows.map((row) =>
        el("tr", "", ...row.map((x) => el("td", "", x ?? "—"))),
      ),
    ),
  );
  return el("div", "scroll", t);
}
function link(v) {
  const x = el("a", "", v.title || v.id);
  x.href = url(v.id);
  x.target = "_blank";
  x.rel = "noreferrer";
  return x;
}
function dialog(...x) {
  $("article").replaceChildren(...x);
  if (!dlg.open) dlg.showModal();
}
$("#close").onclick = () => dlg.close();
function download(filename, data) {
  const a = el("a", "");
  a.href = URL.createObjectURL(
    data instanceof Blob
      ? data
      : new Blob([data], { type: "text/plain;charset=utf-8" }),
  );
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
function theme(v) {
  localStorage.theme = v;
  document.documentElement.dataset.theme =
    v === "system"
      ? matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light"
      : v;
}
theme(localStorage.theme || "system");
pages.forEach((name, i) => {
  const b = btn(name, () => go(i)),
    ns = "http://www.w3.org/2000/svg",
    svg = document.createElementNS(ns, "svg"),
    path = document.createElementNS(ns, "path");
  svg.setAttribute("viewBox", "0 0 24 24");
  path.setAttribute("d", icons[i]);
  svg.append(path);
  b.prepend(svg);
  $("nav").append(b);
});
const send = (op, data = {}) =>
  browser.runtime.sendMessage({ cmd: "library", op, ...data });
async function task(op, data = {}) {
  notice();
  $("#stop").hidden = false;
  try {
    await send(op, data);
  } finally {
    if (![6, 7].includes(page)) await render();
    $("#stop").hidden = true;
  }
}
$("#stop").onclick = safe(() => send("stop"));
$("#sync").onclick = safe(() => task("sync", { ids: pid ? [pid] : [] }));
function go(i, id) {
  page = i;
  pid = i === 1 ? "WL" : id;
  offset = 0;
  search = filter = sort = "";
  selected.clear();
  chosen.clear();
  notice();
  window.scrollTo(0, 0);
  return render();
}
async function render() {
  const n = ++revision;
  const data = await state();
  if (n !== revision) return;
  s = data;
  root.replaceChildren();
  $("h1").textContent = s.lists.get(pid)?.name || pages[page];
  $("#sync").textContent = pid ? "Обновить список" : "Синхронизировать";
  document
    .querySelectorAll("nav button")
    .forEach((b, i) => b.classList.toggle("active", i === page));
  await [
    overview,
    videos,
    videos,
    pid ? videos : playlists,
    videos,
    downloads,
    exportPage,
    importPage,
    historyPage,
    settings,
  ][page]();
}
function overview() {
  const vs = s.videos,
    count = (...states) => vs.filter((v) => states.includes(v.status)).length;
  const stats = [
    ["Всего видео", vs.length],
    ["Плейлисты", s.playlists.length],
    ["С субтитрами", count("manual", "auto")],
    ["Без субтитров", count("missing")],
    ["Не проверено", count("new", "queued", "loading", "cancelled")],
    ["Длительность", time(vs.reduce((n, v) => n + (v.duration || 0), 0))],
  ];
  root.append(
    el(
      "div",
      "stats",
      ...stats.map(([k, v]) => el("div", "", small(k), el("strong", "", v))),
    ),
  );
  if (!vs.length)
    root.append(
      box(
        h("Подключите библиотеку YouTube"),
        el(
          "p",
          "",
          "Войдите на youtube.com в этом профиле Firefox. Расширение откроет рабочую вкладку и сохранит списки на устройстве.",
        ),
        bar(
          btn(
            "Загрузить «Смотреть позже»",
            () => task("sync", { ids: ["WL"] }),
            "accent",
          ),
          btn("Все плейлисты", () => task("sync", { ids: [] })),
        ),
      ),
    );
  else
    root.append(
      bar(
        btn("Загрузить субтитры всех видео", () => start(vs.map((v) => v.id))),
        btn("Подготовить экспорт", () => exportFor([])),
        btn("Все видео", () => go(2)),
      ),
      small(
        "Длительность учитывает только известные значения. Видео в нескольких списках учитывается один раз.",
      ),
    );
  root.append(h("Плейлисты"));
  playlists();
}
function syncDetails(p) {
  const details = [];
  if (p.unavailable)
    details.push("Недоступно по данным YouTube: " + p.unavailable);
  if (!p.complete && p.rows.length > p.received)
    details.push(
      "Из предыдущей синхронизации: " + (p.rows.length - p.received),
    );
  return details.length ? " · " + details.join(" · ") : "";
}
function playlists() {
  if (page === 3) {
    const id = input("text");
    id.placeholder = "ID или ссылка на плейлист";
    root.append(
      bar(
        id,
        btn("Загрузить по ID", () => {
          const key = id.value.includes("?")
            ? new URL(id.value).searchParams.get("list")
            : id.value.trim();
          check(listID.test(key || ""), "Проверьте ID");
          return task("sync", { ids: [key] });
        }),
        btn("Субтитры выбранных", () => start(idsFor([...chosen]))),
        btn("Экспорт выбранных", () => {
          check(chosen.size, "Выберите списки");
          return exportFor([...chosen]);
        }),
        btn("Создать плейлист", () => newList([])),
      ),
    );
  }
  const incomplete = s.playlists.filter((p) => !p.complete);
  if (incomplete.length)
    root.append(
      bar(
        btn("Дозагрузить неполные списки (" + incomplete.length + ")", () =>
          task("sync", { ids: incomplete.map((p) => p.id) }),
        ),
        small("Если отсутствует сам плейлист, обновите весь каталог."),
      ),
    );
  if (!s.playlists.length) return;
  root.append(
    table(
      ["Список", "Видео", "Состояние", "Обновлено", "Действия"],
      s.playlists.map((p) => [
        bar(
          ...(page === 3
            ? [
                tick("", chosen.has(p.id), (on) =>
                  on ? chosen.add(p.id) : chosen.delete(p.id),
                ),
              ]
            : []),
          btn(p.name, () => go(p.id === "WL" ? 1 : 3, p.id)),
        ),
        p.rows.length,
        el(
          "div",
          p.complete ? "ok" : "bad",
          p.complete
            ? p.changed
              ? "Обновлён"
              : "Синхронизирован"
            : "Частично · " + p.error,
          small(
            (p.editable ? "Изменение экспериментальное" : "Только чтение") +
              " · новых " +
              p.added +
              syncDetails(p),
          ),
        ),
        new Date(p.time).toLocaleString("ru"),
        bar(
          btn("Субтитры", () => start(idsFor([p.id]))),
          btn("Экспорт", () => exportFor([p.id])),
        ),
      ]),
    ),
  );
}
function idsFor(ids) {
  return [
    ...new Set(
      ids.flatMap((id) => s.lists.get(id)?.rows.map((x) => x.id) || []),
    ),
  ];
}
function exportFor(ids, videoIds = []) {
  scope = ids;
  selected = new Set(videoIds);
  page = 6;
  pid = undefined;
  return render();
}
async function start(ids) {
  check(ids.length, "Нет выбранных видео");
  const job = task("start", { ids });
  await Promise.all([go(5), job]);
}
function status(v) {
  return el(
    "span",
    ["auto", "manual"].includes(v.status)
      ? "ok"
      : errors.includes(v.status)
        ? "bad"
        : "",
    labels[v.status] || "—",
  );
}
function videos() {
  const p = s.lists.get(pid);
  if (pid && !p) {
    root.append(box("Список пока не загружен. Нажмите «Обновить список»."));
    return;
  }
  const all = p
    ? p.rows.map((r) => s.index.get(r.id))
    : page === 4
      ? s.videos.filter((v) => v.status === "missing")
      : s.videos;
  const q = input("search", search);
  q.placeholder = "Название, канал, ID или тег";
  const result = el("div", "");
  const selectedIDs = () => {
    check(selected.size, "Выберите видео");
    return [...selected];
  };
  const count = small("");
  if (p)
    root.append(
      small(
        p.id +
          " · " +
          (p.complete ? "Синхронизирован" : "Частично · " + p.error) +
          " · " +
          (p.editable ? "Изменения экспериментальные" : "Только чтение") +
          syncDetails(p),
      ),
      bar(
        btn("Субтитры списка", () => start(idsFor([pid]))),
        btn("Экспорт списка", () => exportFor([pid])),
        ...(p.editable && pid.startsWith("PL")
          ? [
              btn("Переименовать", () => {
                const name = prompt("Новое имя", p.name);
                if (name)
                  return prepare([
                    { action: "rename_playlist", playlistId: pid, name },
                  ]);
              }),
            ]
          : []),
      ),
    );
  const redraw = () => {
    offset = 0;
    draw();
  };
  q.oninput = () => {
    search = q.value;
    redraw();
  };
  root.append(
    bar(
      q,
      select(
        {
          "": "Все статусы",
          ...labels,
          review: "На проверку",
          checked: "Проверено вручную",
        },
        filter,
        (v) => {
          filter = v;
          redraw();
        },
      ),
      select(
        {
          "": "Исходный порядок",
          title: "По названию",
          duration: "По длительности",
          priority: "По приоритету",
        },
        sort,
        (v) => {
          sort = v;
          redraw();
        },
      ),
      btn(grid ? "Таблица" : "Карточки", () => {
        grid = !grid;
        render();
      }),
    ),
  );
  root.append(
    bar(
      count,
      btn("Выбрать все найденные", () => {
        matches().forEach((v) => selected.add(v.id));
        draw();
      }),
      btn("Снять", () => {
        selected.clear();
        draw();
      }),
      btn("Субтитры", () => start(selectedIDs())),
      btn("Экспорт", () => exportFor([], selectedIDs())),
      btn("Копировать в…", () => target(selectedIDs(), false)),
      btn("Новый плейлист", () => newList(selectedIDs())),
      ...(p?.editable
        ? [
            btn("Переместить в…", () => target(selectedIDs(), true)),
            btn("Убрать из списка", () =>
              prepare(
                selectedIDs().map((videoId) => ({
                  action: "remove_video",
                  from: pid,
                  videoId,
                })),
              ),
            ),
          ]
        : []),
    ),
  );
  if (page === 4)
    root.append(
      bar(
        btn("Копировать ссылки", () =>
          navigator.clipboard.writeText(
            matches()
              .map((v) => url(v.id))
              .join("\n"),
          ),
        ),
        btn("Список Markdown", () =>
          download("missing-transcripts.md", missing(matches())),
        ),
        btn("Отметить проверенными", async () => {
          const videos = await Promise.all(
            selectedIDs().map(async (id) => ({
              ...(await get("videos", id)),
              checked: true,
            })),
          );
          await write({ videos });
          await render();
        }),
      ),
    );
  root.append(result);
  function matches() {
    const a = all.filter(
      (v) =>
        (!filter ||
          v.status === filter ||
          (["checked", "review"].includes(filter) && v[filter])) &&
        [v.id, v.title, v.channel, ...(v.tags || [])]
          .join(" ")
          .toLowerCase()
          .includes(search.toLowerCase()),
    );
    return sort
      ? a.sort((x, y) =>
          sort === "title"
            ? String(x.title).localeCompare(y.title)
            : (y[sort] || 0) - (x[sort] || 0),
        )
      : a;
  }
  function draw() {
    const vs = matches(),
      part = vs.slice(offset, offset + 50);
    count.textContent = "Выбрано " + selected.size;
    const rows = part.map((v, i) => {
      const img = el("img", "thumb");
      img.onerror = () => {
        img.onerror = null;
        img.src = "../icon.svg";
        img.classList.add("fallback");
      };
      img.alt = "";
      img.loading = "lazy";
      img.referrerPolicy = "no-referrer";
      img.src = "https://i.ytimg.com/vi/" + v.id + "/mqdefault.jpg";
      const checkBox = tick(offset + i + 1 + ".", selected.has(v.id), (on) => {
        if (on) selected.add(v.id);
        else selected.delete(v.id);
        draw();
      });
      const info = el(
        "div",
        "",
        link(v),
        ...(v.available === false
          ? [small("Недоступно по данным YouTube")]
          : []),
        small([v.channel, time(v.duration)].filter(Boolean).join(" · ")),
        small(
          (v.tags || []).join(", ") +
            " · Приоритет " +
            (v.priority || 0) +
            (v.checked ? " · Проверено" : "") +
            (v.review ? " · На проверку" : ""),
        ),
      );
      const acts = bar(btn("Открыть", () => detail(v)));
      if (p?.editable && !sort && !search && !filter && offset + i > 0)
        acts.append(
          btn("↑", () => {
            const order = all.map((v) => v.id),
              k = offset + i;
            [order[k], order[k - 1]] = [order[k - 1], order[k]];
            return prepare([
              { action: "reorder_playlist", playlistId: pid, order },
            ]);
          }),
        );
      return [
        checkBox,
        img,
        info,
        v.lists.map((l) => l.name).join(", "),
        status(v),
        acts,
      ];
    });
    result.replaceChildren(
      grid
        ? el("div", "grid", ...rows.map((row) => el("div", "", ...row)))
        : table(["№", "", "Видео", "Плейлисты", "Субтитры", ""], rows),
      bar(
        ...(offset
          ? [
              btn("Назад", () => {
                offset -= 50;
                draw();
              }),
            ]
          : []),
        small(
          (vs.length ? offset + 1 : 0) +
            "–" +
            (offset + part.length) +
            " из " +
            vs.length,
        ),
        ...(offset + 50 < vs.length
          ? [
              btn("Далее", () => {
                offset += 50;
                draw();
              }),
            ]
          : []),
      ),
    );
  }
  draw();
}
async function detail(v) {
  const t = await get("transcripts", v.id);
  dialog(
    h(v.title || v.id),
    link(v),
    bar(
      status(v),
      btn("Загрузить субтитры", () => {
        dlg.close();
        return start([v.id]);
      }),
      btn("Теги и заметки", () => {
        const tags = prompt("Теги через запятую", (v.tags || []).join(", "));
        if (tags === null) return;
        const summary = prompt("Конспект", v.summary || "");
        if (summary === null) return;
        const priority = prompt("Приоритет 0–5", v.priority || 0);
        if (priority === null) return;
        dlg.close();
        return prepare(
          [
            {
              action: "set_tags",
              tags: tags
                .split(",")
                .map((x) => x.trim())
                .filter(Boolean),
            },
            { action: "set_summary", summary },
            { action: "set_priority", priority: Number(priority) },
          ].map((a) => ({ ...a, videoId: v.id })),
        );
      }),
    ),
    el(
      "pre",
      "",
      [
        v.summary,
        v.description,
        t?.snippets.map((x) => time(x.start) + "  " + x.text).join("\n"),
      ]
        .filter(Boolean)
        .join("\n\n"),
    ),
  );
}
function target(ids, move) {
  const opts = s.playlists.filter((p) => p.editable && p.id !== pid);
  check(opts.length, "Нет доступных целей. Загрузите редактируемый список.");
  const list = select(
    Object.fromEntries(opts.map((p) => [p.id, p.name])),
    opts[0].id,
    () => {},
  );
  dialog(
    h("Целевой плейлист"),
    bar(
      list,
      btn("Предпросмотр", () => {
        dlg.close();
        return prepare(
          ids.map((videoId) => ({
            videoId,
            ...(move
              ? { action: "move_video", from: pid }
              : { action: "copy_video" }),
            to: list.value,
          })),
        );
      }),
    ),
  );
}
function newList(ids) {
  const name = prompt("Название приватного плейлиста");
  if (name)
    return prepare([
      { action: "create_playlist", name, ref: "created" },
      ...ids.map((videoId) => ({
        action: "copy_video",
        toRef: "created",
        videoId,
      })),
    ]);
}
async function downloads() {
  const jobs = await get("downloads"),
    q = await get("meta", "queue");
  if (page !== 5) return;
  const count = (...arr) => jobs.filter((j) => arr.includes(j.status)).length;
  const done = jobs.length - count("queued", "loading");
  const progress = el("progress", "");
  progress.max = jobs.length || 1;
  progress.value = done;
  const loading = jobs.find((j) => j.status === "loading");
  const measured = jobs
    .filter((j) => j.elapsed && !errors.includes(j.status))
    .slice(-20);
  const eta =
    measured.length >= 5 && q?.mode === "running"
      ? " · Осталось около " +
        time(
          ((measured.reduce((n, j) => n + j.elapsed, 0) / measured.length) *
            (jobs.length - done)) /
            1000,
        )
      : "";
  root.replaceChildren(
    box(
      h(
        {
          paused: "Пауза",
          running: "Загрузка",
          cancelled: "Отменено",
          done: "Завершено",
        }[q?.mode] || "Очередь пуста",
      ),
      progress,
      bar(
        "Обработано " + done + " / " + jobs.length,
        " · Получено " + count("manual", "auto"),
        " · Без субтитров " + count("missing"),
        " · Ошибок " + count(...errors) + eta,
      ),
      loading ? s.index.get(loading.id)?.title || loading.id : "",
      bar(
        ...(q?.mode === "running" ? [btn("Пауза", () => send("paused"))] : []),
        ...(q?.mode === "paused"
          ? [btn("Продолжить", () => task("continue"))]
          : []),
        ...(["running", "paused"].includes(q?.mode)
          ? [btn("Отменить", () => send("cancelled"))]
          : []),
        ...(count(...errors)
          ? [
              btn("Повторить ошибки", () =>
                start(
                  jobs
                    .filter((j) => errors.includes(j.status))
                    .map((j) => j.id),
                ),
              ),
            ]
          : []),
      ),
      small(
        "Один ролик за раз. Пауза действует после текущего запроса. При лимите дождитесь снятия ограничения.",
      ),
    ),
  );
  if (jobs.length)
    root.append(
      table(
        ["Видео", "Статус"],
        jobs
          .filter((j) => !["auto", "manual"].includes(j.status))
          .slice(0, 100)
          .map((j) => [link(s.index.get(j.id) || j), status(j)]),
      ),
    );
}
async function exportPage() {
  const lists = new Set(scope),
    videos = new Set(selected);
  scope = [];
  const text = el("textarea", "");
  text.value = localStorage.guide ?? instruction;
  let level = 3,
    format = "md",
    stamp = false,
    guide = true,
    commands = true;
  const max = input("number", "5");
  max.min = "0.01";
  max.step = "0.01";
  const estimate = small("");
  const subset = () =>
    !lists.size && !videos.size
      ? s.videos
      : s.videos.filter(
          (v) => videos.has(v.id) || v.lists.some((l) => lists.has(l.id)),
        );
  function update() {
    const a = subset(),
      bytes = a.reduce(
        (n, v) =>
          n +
          165 +
          size(v.title) +
          (level ? size(v.description || "") : 0) +
          (level >= 2 ? size(v.summary || "") : 0) +
          (level === 3 ? v.bytes || 0 : 0),
        1800,
      );
    estimate.textContent =
      a.length +
      " видео · примерно " +
      (bytes < 1048576
        ? Math.ceil(bytes / 1024) + " КБ"
        : (bytes / 1048576).toFixed(2) + " МБ");
  }
  function choices(title, items, set) {
    const container = el("div", "choices");
    const search = input("search");
    search.placeholder = "Поиск";
    function show() {
      container.replaceChildren(
        ...items
          .filter((v) =>
            (v.title || v.name || v.id)
              .toLowerCase()
              .includes(search.value.toLowerCase()),
          )
          .map((v) =>
            tick(v.title || v.name || v.id, set.has(v.id), (on) => {
              if (on) set.add(v.id);
              else set.delete(v.id);
              update();
            }),
          ),
      );
    }
    search.oninput = show;
    show();
    return el(
      "details",
      "",
      el("summary", "", title),
      bar(
        search,
        btn("Очистить", () => {
          set.clear();
          show();
          update();
        }),
      ),
      container,
    );
  }
  root.append(
    small(
      "Без выбора экспортируется вся библиотека. При выборе списков и видео результаты объединяются.",
    ),
    choices("Плейлисты", s.playlists, lists),
    choices("Отдельные видео", s.videos, videos),
    box(
      bar(
        select(
          [
            "Только индекс",
            "Индекс и описания",
            "С конспектами",
            "Полные транскрипции",
          ],
          level,
          (v) => {
            level = Number(v);
            update();
          },
        ),
        select(
          {
            md: "Markdown",
            json: "JSON",
            txt: "TXT",
            zip: "ZIP · по файлу на видео",
            parts: "Markdown по частям в ZIP",
          },
          format,
          (v) => {
            format = v;
            max.disabled = v !== "parts";
          },
        ),
        tick("Таймкоды", stamp, (v) => (stamp = v)),
      ),
      bar("Размер части, МБ", max),
      tick("Спецификация команд", true, (v) => (commands = v)),
      tick("Инструкция для ИИ", true, (v) => {
        guide = v;
        text.disabled = !v;
      }),
      text,
      small(
        "Доступ к отдельным частям большого файла зависит от выбранного ИИ. Проверьте конфиденциальные данные перед передачей.",
      ),
      bar(
        btn(
          "Скачать",
          async () => {
            const vs = subset();
            check(vs.length, "Нет видео");
            const split = format === "parts";
            check(
              !split || Number(max.value) >= 0.01,
              "Укажите размер от 0,01 МБ",
            );
            localStorage.guide = text.value;
            const snapshotId = await snapshot(
              s,
              vs.map((v) => v.id),
            );
            const tracks = [];
            for (const v of vs) {
              if (!["auto", "manual"].includes(v.status)) continue;
              const track =
                level === 3 ? await get("transcripts", v.id) : { id: v.id };
              if (track) tracks.push(track);
            }
            const files = build({ ...s, videos: vs }, tracks, {
              snapshotId,
              level,
              format,
              stamp,
              guide: guide ? text.value : "",
              commands,
              max: Math.floor(Number(max.value) * 1048576),
              scope:
                lists.size || videos.size
                  ? { lists: [...lists], videos: [...videos] }
                  : "Вся библиотека",
            });
            if (split || format === "zip")
              download("youtube-library.zip", zip(files));
            else download(...Object.entries(files)[0]);
          },
          "accent",
        ),
        estimate,
      ),
    ),
  );
  max.disabled = true;
  update();
}
async function prepare(actions) {
  const plan = {
    version: 1,
    snapshotId: await snapshot(s),
    actions: actions.map((a) => ({ ...a, id: crypto.randomUUID() })),
  };
  raw = JSON.stringify(plan, null, 2);
  await go(7);
  await preview(plan);
}
function picker(fn) {
  const f = input("file");
  f.accept = ".json";
  f.hidden = true;
  const load = safe(async (file) => {
    check(file, "Выберите JSON");
    await fn(await file.text());
  });
  f.onchange = () => load(f.files[0]);
  const area = el(
    "div",
    "drop",
    "Перетащите JSON сюда или ",
    btn("Выберите файл", () => f.click()),
    f,
  );
  area.ondragover = (e) => e.preventDefault();
  area.ondrop = (e) => {
    e.preventDefault();
    load(e.dataTransfer.files[0]);
  };
  return area;
}
async function importPage() {
  const area = el("textarea", "");
  area.placeholder = "Вставьте JSON с version, snapshotId и actions";
  area.value = raw;
  area.oninput = () => {
    raw = area.value;
    $("#plan").replaceChildren();
  };
  const panel = el("div", "");
  panel.id = "plan";
  root.append(
    picker(async (text) => {
      area.value = text;
      area.oninput();
      await preview(JSON.parse(raw));
    }),
    area,
    bar(
      btn(
        "Проверить и показать план",
        () => preview(JSON.parse(raw)),
        "accent",
      ),
      btn("Очистить", () => {
        area.value = "";
        area.oninput();
      }),
    ),
    panel,
  );
  const pending = (await get("meta", "plan"))?.rest;
  if (pending?.actions?.length)
    root.insertBefore(
      btn("Проверить оставшиеся команды", () => {
        area.value = JSON.stringify(pending, null, 2);
        area.oninput();
        return preview(pending, true);
      }),
      panel,
    );
}
async function preview(plan, resume = false) {
  const panel = $("#plan");
  panel.replaceChildren();
  check(
    Array.isArray(plan?.actions) &&
      plan.actions.length <= 10000 &&
      plan.actions.every(
        (a) =>
          a && typeof a.action === "string" && Object.hasOwn(names, a.action),
      ),
    "Проверьте список команд",
  );
  const enabled = new Set(plan.actions),
    warning = el("pre", "bad"),
    groups = new Map();
  const filtered = () => ({
    ...plan,
    actions: plan.actions.filter((a) => enabled.has(a)),
  });
  const run = btn(
    "Подтвердить выполнение",
    async () => {
      const next = filtered();
      await validate(next);
      if (
        !confirm(
          "Выполнить команд: " +
            next.actions.length +
            "? Изменения YouTube экспериментальны. Проверьте активный аккаунт.",
        )
      )
        return;
      if (
        next.actions.some(destructive) &&
        !confirm(
          "Подтвердите отдельно удаление записей, перенос, переименование или смену порядка. Точная отмена не гарантирована.",
        )
      )
        return;
      run.disabled = true;
      const job = task(
        resume && enabled.size === plan.actions.length ? "resume" : "run",
        { plan: next, approved: true },
      );
      raw = "";
      await Promise.all([go(8), job]);
    },
    "accent",
  );
  let cycle = 0;
  async function verify() {
    const id = ++cycle;
    run.disabled = true;
    try {
      const w = await validate(filtered());
      if (id !== cycle) return;
      warning.textContent = w.join("\n");
      run.disabled = false;
    } catch (e) {
      if (id === cycle) warning.textContent = e.message;
    }
  }
  for (const a of plan.actions) {
    if (!groups.has(a.action)) groups.set(a.action, []);
    groups.get(a.action).push(a);
  }
  panel.append(
    h("План изменений"),
    small(String(plan.description || "")),
    el(
      "p",
      "",
      "Симуляция по локальному снимку. Перед записью списки будут проверены в YouTube. Объединение сохраняет источник.",
    ),
  );
  for (const [kind, items] of groups) {
    const rows = el("div", ""),
      toggle = (a, on) => (on ? enabled.add(a) : enabled.delete(a));
    const group = tick(names[kind] + " · " + items.length, true, (on) => {
      for (const a of items) toggle(a, on);
      rows.querySelectorAll("input").forEach((n) => (n.checked = on));
      return verify();
    });
    for (const a of items) {
      const { action, reason, ...details } = a;
      const title = [
        s.index.get(a.videoId)?.title,
        s.lists.get(a.from)?.name,
        s.lists.get(a.to || a.playlistId)?.name,
      ]
        .filter(Boolean)
        .join(" → ");
      const label = el(
        "span",
        "",
        String(title || a.name || a.videoId || a.id || ""),
      );
      const keys = {
        id: "Команда",
        videoId: "Видео",
        from: "Из",
        to: "В",
        toRef: "В новый список",
        ref: "Ссылка",
        name: "Имя",
        privacy: "Доступ",
        order: "Порядок",
        playlistId: "Список",
        tags: "Теги",
        review: "Проверить",
        priority: "Приоритет",
        summary: "Конспект",
      };
      label.append(
        small(
          Object.entries(details)
            .map(
              ([k, v]) =>
                (Object.hasOwn(keys, k) ? keys[k] : k) +
                " " +
                (typeof v === "string" ? v : JSON.stringify(v)),
            )
            .join(" · "),
        ),
      );
      if (reason) label.append(small("Причина — " + String(reason)));
      rows.append(
        tick(label, true, (on) => {
          toggle(a, on);
          group.firstChild.indeterminate =
            items.some((x) => enabled.has(x)) &&
            !items.every((x) => enabled.has(x));
          group.firstChild.checked = items.every((x) => enabled.has(x));
          return verify();
        }),
      );
    }
    panel.append(box(group, rows));
  }
  panel.append(warning, run);
  await verify();
}
async function historyPage() {
  const history = (await get("history")).sort((a, b) => b.time - a.time);
  if (page !== 8) return;
  const pending = (await get("meta", "plan"))?.rest;
  root.append(
    bar(
      btn("Экспорт журнала", () =>
        download("history.json", JSON.stringify(history, null, 2)),
      ),
      btn("Обновить", render),
      ...(pending?.actions?.length
        ? [
            btn("Продолжение в импорте", () => go(7)),
            btn("Остановить очередь", () => send("stop")),
          ]
        : []),
    ),
    small(
      "Отмена создаёт новый план. Позиция возвращённого видео может отличаться. Созданные плейлисты остаются.",
    ),
  );
  const batches = new Set();
  for (const item of history) {
    const actions = bar();
    if (item.undo?.length)
      actions.append(btn("Отменить действие", () => prepare(item.undo)));
    if (!batches.has(item.batch)) {
      batches.add(item.batch);
      const undo = history
        .filter((x) => x.batch === item.batch)
        .flatMap((x) => x.undo || []);
      if (undo.length > 1)
        actions.append(btn("Отменить группу", () => prepare(undo)));
    }
    root.append(
      el(
        "details",
        "",
        el(
          "summary",
          "",
          new Date(item.time).toLocaleString("ru") +
            " · " +
            names[item.target?.action] +
            " · " +
            item.result,
        ),
        actions,
        el("pre", "", JSON.stringify(item, null, 2)),
      ),
    );
  }
  if (!history.length)
    root.append(
      box("Здесь появятся результаты команд и доступные действия отмены."),
    );
}
function settings() {
  root.append(
    box(
      bar(
        "Тема",
        select(
          { system: "Системная", dark: "Тёмная", light: "Светлая" },
          localStorage.theme || "system",
          theme,
        ),
      ),
      h("Локальные данные"),
      btn("Скачать резервную копию", async () =>
        download("library-backup.json", JSON.stringify(await backup())),
      ),
      h("Восстановить из доверенной копии"),
      picker(async (text) => {
        const file = JSON.parse(text);
        if (
          confirm(
            "Заменить текущую локальную библиотеку? Сделайте резервную копию перед восстановлением.",
          )
        )
          await task("restore", { file });
      }),
      el(
        "p",
        "",
        "Библиотека и конспекты находятся в профиле Firefox. Используйте отдельный профиль для каждого аккаунта. Рабочие вкладки могут повлиять на историю просмотров. Миниатюры загружаются с i.ytimg.com.",
      ),
    ),
  );
}
async function poll() {
  const p = await get("meta", "progress");
  $("#activity").textContent = p && Date.now() - p.time < 120000 ? p.text : "";
  if (page === 5) await downloads();
}
setInterval(safe(poll), 2000);
safe(render)();
