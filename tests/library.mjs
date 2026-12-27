import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  get,
  write,
  state,
  snapshot,
  backup,
  restore,
  update,
} from "../firefox-extension/library/db.js";
import { drain, enqueue, control } from "../firefox-extension/library/queue.js";
import {
  validate,
  valid,
  execute,
} from "../firefox-extension/library/commands.js";
import { build, zip, size } from "../firefox-extension/library/exchange.js";
import schema from "../firefox-extension/library/actions-schema.json" with { type: "json" };
const id = "aaaaaaaaaaa",
  other = "bbbbbbbbbbb",
  third = "ccccccccccc";
const list = {
  rows: [id, other, third].map((id) => ({
    id,
    key: "key" + id,
    title: "Заголовок | <b>",
  })),
  editable: true,
  complete: true,
};
const transcript = {
  id,
  language: "ru",
  auto: false,
  snippets: [{ text: "Текст 😀".repeat(120), duration: 4, start: 1 }],
};
global.fetch = async (u) => ({ json: () => JSON.parse(readFileSync(u)) });
test("дедупликация, частичная синхронизация", async () => {
  await update("WL", list, "Позже");
  await update("PL1", list, "Курс");
  await update("PL1", {
    ...list,
    rows: list.rows.slice(0, 1),
    complete: false,
  });
  const s = await state();
  assert.equal(s.videos.length, 3);
  assert.equal(s.index.get(id).lists.length, 2);
  assert.equal(s.lists.get("PL1").rows.length, 3);
  assert.ok(!s.lists.get("PL1").editable);
  await update("PL1", list);
});
test("перезапуск задания, отсутствие, лимит, кеш", async () => {
  await enqueue([id, id, other, third]);
  await write({ downloads: [{ id, status: "loading" }] });
  await drain(async (v) => {
    if (v === third) throw Error("limit");
    return v === id ? { status: "manual", transcript } : { status: "missing" };
  }, 0);
  assert.equal((await get("meta", "queue")).mode, "paused");
  assert.equal((await get("videos", other)).status, "missing");
  assert.equal((await get("videos", third)).status, "limit");
  await assert.rejects(enqueue([id]));
  await enqueue([third]);
  await control("cancelled");
  assert.equal((await get("videos", third)).status, "cancelled");
});
test("копия, удаление из списка без очистки текста", async () => {
  const file = await backup();
  await update("WL", { ...list, rows: [] });
  assert.deepEqual(await get("transcripts", id), transcript);
  await restore(file);
  assert.equal((await get("playlists", "WL")).rows.length, 3);
  await assert.rejects(restore({ version: 0 }));
});
test("Markdown, JSON, имена и части ZIP", async () => {
  const s = await state(),
    o = {
      snapshotId: "s",
      level: 3,
      format: "md",
      stamp: true,
      commands: true,
      max: 400,
    };
  const md = build(s, [transcript], o)["youtube-library.md"];
  assert.match(md, /### TRANSCRIPT: aaaaaaaaaaa/);
  assert.match(md, /00:00:01/);
  assert.ok(md.includes(transcript.snippets[0].text));
  assert.ok(!md.includes("keyaaaa"));
  const json = JSON.parse(
    build(s, [transcript], { ...o, format: "json" })["youtube-library.json"],
  );
  assert.equal(json.meta.missing, 1);
  const files = build(s, [transcript], { ...o, format: "parts" });
  assert.ok(Object.values(files).every((t) => size(t) <= o.max));
  assert.ok(
    Object.values(files)
      .join("")
      .includes("transcripts/" + id + "-0001.md"),
  );
  execFileSync(
    "python3",
    [
      "-c",
      "import zipfile,io,sys; z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())); assert z.testzip() is None",
    ],
    { input: Buffer.from(await zip(files).arrayBuffer()) },
  );
});
test("схема, зависимости, конфликты, недоверенный ввод", async () => {
  const snapshotId = await snapshot(await state());
  const create = { id: "a", action: "create_playlist", ref: "r", name: "Курс" };
  const move = {
    id: "b",
    action: "move_video",
    videoId: id,
    from: "WL",
    toRef: "r",
  };
  const plan = { version: 1, snapshotId, actions: [create, move] };
  await validate(plan);
  for (const actions of [
    [move],
    [create, create],
    [create, move, { ...move, id: "c" }],
    [{ ...create, url: "https://example.com" }],
    [{ ...create, action: "eval" }],
    [{ ...create, privacy: "public" }],
    [{ ...move, videoId: 123 }],
    [
      JSON.parse(
        '{"__proto__":{},"id":"x","action":"create_playlist","name":"x","ref":"a"}',
      ),
    ],
  ])
    await assert.rejects(validate({ ...plan, actions }));
  assert.ok(!valid({ ...plan, version: "1" }, schema));
  await assert.rejects(validate({ ...plan, snapshotId: "bad" }));
});
test("локальное выполнение, история, устаревший снимок, повтор ID", async () => {
  const plan = {
    version: 1,
    snapshotId: await snapshot(await state()),
    actions: [{ id: "p", action: "set_priority", videoId: id, priority: 5 }],
  };
  await execute(plan, () => false);
  assert.equal((await get("videos", id)).priority, 5);
  assert.equal((await get("history", "p")).undo[0].priority, 0);
  await assert.rejects(validate(plan), /устарел/);
  plan.snapshotId = await snapshot(await state());
  await assert.rejects(validate(plan), /повторён/);
});
const source = (file) =>
  readFileSync(
    new URL("../firefox-extension/" + file + ".js", import.meta.url),
    "utf8",
  );
test("регрессия SRT, VTT, формат фраз TTS", () => {
  const y = runInNewContext(source("format") + ";YTT");
  const c = runInNewContext(source("cues") + ";YTTCues");
  for (const fmt of ["srt", "vtt", "txt"]) {
    const str = y.render([{ text: "Фраза", duration: 2, start: 3 }], fmt, true);
    assert.equal(c.parse(str).cues[0].start, 3);
  }
});
test("JSON3, ручная дорожка оригинала, буфер", async () => {
  let receive, result;
  const origin = "https://www.youtube.com";
  const tracks = ["en", "ru", "ru"].map((languageCode, i) => ({
    languageCode,
    kind: i === 1 ? "asr" : "",
    baseUrl: origin + "/api/timedtext?v=" + id,
  }));
  const window = {
    fetch: async () => ({
      ok: true,
      text: async () =>
        JSON.stringify({
          events: [
            { tStartMs: 250, dDurationMs: 500, segs: [{ utf8: "Тест" }] },
          ],
        }),
    }),
    ytInitialPlayerResponse: {
      videoDetails: { videoId: id },
      playabilityStatus: { status: "OK" },
      captions: { playerCaptionsTracklistRenderer: { captionTracks: tracks } },
    },
    addEventListener: (_, f) => (receive = f),
    postMessage: (r) => (result = r),
    __yttNativeBuffer: { status: () => 123 },
  };
  runInNewContext(source("page"), {
    window,
    location: { href: origin + "/watch?v=" + id, origin },
    document: { querySelector() {}, getElementById() {} },
    XMLHttpRequest: class {},
    URL,
  });
  async function ask(cmd) {
    await receive({
      origin,
      source: window,
      data: { __ytt: "req", cmd, id: 1 },
    });
    return result.result;
  }
  const r = await ask("library-captions");
  assert.equal(r.language, "ru");
  assert.equal(r.auto, false);
  assert.equal(r.snippets[0].start, 0.25);
  assert.equal(await ask("buffer-status"), 123);
});
test("запись в PDF-читалку только для известных команд, панель и буфер", async () => {
  const calls = [],
    listeners = [];
  const browser = {
    runtime: {
      getURL: (x) => "moz-extension://test/" + x,
      onMessage: { addListener: (f) => listeners.push(f) },
      onStartup: { addListener() {} },
      onInstalled: { addListener() {} },
      sendMessage: (...args) => calls.push(args),
    },
    action: { onClicked: { addListener() {} } },
    alarms: { onAlarm: { addListener() {} } },
  };
  runInNewContext(source("background"), { browser });
  await listeners[0]({ cmd: "tts-render", text: "Фраза", voiceId: "voice" });
  await listeners[0]({ cmd: "other" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "pdf-reader@chadgpttop666.github.io");
  assert.equal(calls[0][1].type, "tts-render");
  assert.equal(
    listeners[0](
      { cmd: "to-tab", tabId: 1, msg: { cmd: "library-session" } },
      {},
    ),
    undefined,
  );
  assert.equal(
    listeners[1](
      { cmd: "library", op: "run" },
      { url: "https://www.youtube.com/", frameId: 0 },
    ),
    undefined,
  );
});
test("пауза и продолжение после лимита", async () => {
  await enqueue([third]);
  await drain(async () => {
    throw Error("limit");
  }, 0);
  await control("running");
  await drain(async () => ({ status: "missing" }), 0);
  assert.equal((await get("videos", third)).status, "missing");
});
test("план с приватным списком, toRef, переносом и обратной операцией на имитации вкладки", async () => {
  const rows = structuredClone(list.rows);
  const target = [];
  const { dispatch } = await import("../firefox-extension/library/worker.js");
  const originalTimer = global.setTimeout;
  global.setTimeout = (fn, ms, ...args) => originalTimer(fn, 0, ...args);
  let url;
  global.browser = {
    tabs: {
      create: (t) => {
        url = t.url;
        return { id: 25 };
      },
      update() {},
      get: async () => ({ url, status: "complete" }),
      remove: async () => {},
      async sendMessage(_, m) {
        if (m.op === "ping") return {ready:true,url};
        if (m.op === "ready") return { data: true };
        if (m.op === "create") return { data: { playlistId: "PLnew" } };
        const r = m.id === "WL" ? rows : target;
        if (m.op === "edit") {
          const c = m.change;
          if (c.action === "ACTION_ADD_VIDEO")
            r.push({ id: c.addedVideoId, key: "added" });
          else
            r.splice(
              r.findIndex((v) => v.key === c.setVideoId),
              1,
            );
          return { data: { status: "STATUS_SUCCEEDED" } };
        }
        return {
          data: {
            playlistVideoListRenderer: {
              isEditable: true,
              contents: r.map((v) => ({
                playlistVideoRenderer: { videoId: v.id, setVideoId: v.key },
              })),
            },
          },
        };
      },
    },
  };
  try {
    const plan = {
      version: 1,
      snapshotId: await snapshot(await state()),
      actions: [
        { action: "create_playlist", id: "create1", ref: "r", name: "Курс" },
        {
          action: "move_video",
          id: "move1",
          from: "WL",
          videoId: id,
          toRef: "r",
        },
      ],
    };
    await assert.rejects(dispatch({ op: "run", plan }), /подтверждение/);
    await dispatch({ op: "run", plan, approved: true });
    assert.equal(target[0].id, id);
    assert.ok(!rows.some((v) => v.id === id));
    const [undo] = (await get("history", "move1")).undo;
    await dispatch({
      op: "run",
      approved: true,
      plan: {
        version: 1,
        snapshotId: await snapshot(await state()),
        actions: [{ ...undo, id: "undo1" }],
      },
    });
    assert.equal(target.length, 0);
    assert.ok(rows.some((v) => v.id === id));
  } finally {
    global.setTimeout = originalTimer;
    delete global.browser;
  }
});
