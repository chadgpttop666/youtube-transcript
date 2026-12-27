import "fake-indexeddb/auto";
import test from "node:test";
import assert from "node:assert/strict";
import {
  collect,
  session,
  lost,
} from "../firefox-extension/library/youtube.js";
import { requestSync, sync } from "../firefox-extension/library/queue.js";
import { get } from "../firefox-extension/library/db.js";
import pages from "./pages.json" with { type: "json" };
const stop = () => false;
const broken = "Could not establish connection. Receiving end does not exist.";
function simulate(t, send) {
  const original = global.setTimeout;
  global.setTimeout = (fn, _delay, ...args) => original(fn, 0, ...args);
  const tabs = new Map();
  let created = 0;
  global.browser = {
    tabs: {
      create({ url }) {
        const id = ++created;
        tabs.set(id, { url, status: "complete" });
        return { id };
      },
      update() {},
      async get(id) {
        return tabs.get(id);
      },
      async remove(id) {
        tabs.delete(id);
      },
      sendMessage(id, m, { frameId }) {
        assert.equal(frameId, 0);
        return send(m, id, tabs.get(id).url);
      },
    },
  };
  t.after(() => {
    global.setTimeout = original;
    delete global.browser;
    assert.equal(tabs.size, 0);
  });
  return () => created;
}
test("Firefox complete до установки скрипта, обрыв на продолжении и повтор только страницы", async (t) => {
  let pings = 0,
    reads = 0,
    first = 0;
  simulate(t, (m, id, url) => {
    if (m.op === "ping") {
      if (++pings <= 3) throw Error(broken);
      return { ready: true, url };
    }
    if (m.op === "ready") return { data: true };
    if (!m.token) {
      first++;
      return { data: pages[0] };
    }
    if (++reads === 1) throw Error(broken);
    return { data: pages[1] };
  });
  const p = await session((a) => a.full("WL"));
  assert.equal(p.rows.length, 2);
  assert.equal(first, 1);
  assert.equal(reads, 2);
});
test("нельзя повторять запись при потере ответа", async (t) => {
  let edits = 0;
  simulate(t, (m, id, url) => {
    if (m.op === "ping") return { ready: true, url };
    if (m.op === "ready") return { data: true };
    edits++;
    throw Error(broken);
  });
  await assert.rejects(
    session((a) => a.edit("PL", {})),
    /Проверьте результат/,
  );
  assert.equal(edits, 1);
});
test("постоянное отсутствие обработчика ограничено двумя вкладками", async (t) => {
  const count = simulate(t, () => {
    throw Error(broken);
  });
  await assert.rejects(
    sync([], stop, () => {}),
    (e) => e.message === lost,
  );
  assert.equal(count(), 2);
});
test("разрыв при чтении второго списка не теряет остальные и не загружает первый повторно", async (t) => {
  const read = [];
  simulate(t, (m, id, url) => {
    if (m.op === "ping") return { ready: true, url };
    if (m.op === "ready") return { data: true };
    read.push(m.id);
    if (m.id === "PL2" && id === 1) throw Error(broken);
    return { data: { playlistVideoListRenderer: { contents: [] } } };
  });
  await sync(["PL1", "PL2", "PL3"], stop, () => {});
  assert.deepEqual(read, ["PL1", "PL2", "PL2", "PL2", "PL3"]);
  assert.ok((await get("playlists", "PL3")).complete);
});
test("известный каталог сохранён до ограничения, запросы не продолжаются", async (t) => {
  let n = 0;
  simulate(t, (m, id, url) => {
    if (m.op === "ping") return { ready: true, url };
    if (m.op === "ready") return { data: true };
    if (m.op === "initial") return { data: pages[2] };
    n++;
    return { error: "limit" };
  });
  await assert.rejects(
    sync([], stop, () => {}),
    /limit/,
  );
  assert.equal(n, 1);
  assert.equal((await get("playlists", "PLtest")).complete, false);
});
test("резервное чтение страницы с продолжением и временной ошибкой", async (t) => {
  let n = 0;
  simulate(t, (m, id, url) => {
    if (m.op === "ping") return { ready: true, url };
    if (m.op === "ready") return { data: true };
    if (id === 1) return { data: {} };
    assert.ok(url.endsWith("playlist?list=PL4"));
    if (m.op === "initial") return { data: pages[0] };
    return ++n === 1 ? { error: "transient" } : { data: pages[1] };
  });
  await sync(["PL4"], stop, () => {});
  const p = await get("playlists", "PL4");
  assert.ok(p.complete);
  assert.equal(p.rows.length, 2);
  assert.equal(n, 2);
});
test("незнакомый элемент и видео без ID не теряют 250 доступных записей", async () => {
  const p = await collect((token) => {
    const start = Number(token || 0);
    const contents = Array.from(
      { length: Math.min(100, 250 - start) },
      (_, i) => ({
        playlistVideoRenderer: { videoId: String(i + start).padStart(11, "0") },
      }),
    );
    if (start === 100)
      contents.splice(20, 0, { playlistVideoRenderer: {} }, { unknown: {} });
    if (start < 200)
      contents.push({
        continuationItemRenderer: {
          continuationEndpoint: {
            continuationCommand: { token: String(start + 100) },
          },
        },
      });
    return token
      ? { continuationItems: contents }
      : { playlistVideoListRenderer: { contents, isEditable: true } };
  });
  assert.equal(p.rows.length, 250);
  assert.equal(p.complete, false);
  assert.match(p.error, /без ID: 1/);
  assert.match(p.error, /Не распознано записей: 1/);
});
test("каталог с продолжением старого формата и ID из browseEndpoint", async () => {
  const p = await collect(
    (token) =>
      token
        ? {
            gridContinuation: {
              items: [
                {
                  gridPlaylistRenderer: {
                    navigationEndpoint: {
                      browseEndpoint: { browseId: "VLPLfive" },
                    },
                  },
                },
              ],
            },
          }
        : {
            gridRenderer: {
              items: [{ gridPlaylistRenderer: { playlistId: "PLone" } }],
              continuations: [
                { nextContinuationData: { continuation: "more" } },
              ],
            },
          },
    true,
  );
  assert.deepEqual(
    p.rows.map((x) => x.id),
    ["PLone", "PLfive"],
  );
  assert.ok(p.complete);
});
test("страница только из удалённых записей не скрывает следующую, ID приватного видео сохраняется", async () => {
  const p = await collect((t) =>
    t
      ? {
          continuationItems: [
            {
              playlistVideoRenderer: {
                videoId: "aaaaaaaaaaa",
                isPlayable: false,
                title: { simpleText: "[Private video]" },
              },
            },
            { playlistVideoRenderer: { videoId: "bbbbbbbbbbb" } },
          ],
        }
      : {
          playlistVideoListRenderer: {
            contents: [
              { playlistVideoRenderer: { isPlayable: false } },
              pages[0].playlistVideoListRenderer.contents[1],
            ],
          },
        },
  );
  assert.equal(p.rows.length, 2);
  assert.equal(p.rows[0].available, false);
  assert.equal(p.noId, 1);
  assert.equal(p.complete, false);
  assert.match(p.error, /без ID/);
});
test("при скрытых видео полный список не подтверждается", async () => {
  const p = await collect(() => ({
    alerts: [
      {
        alertRenderer: {
          text: { simpleText: "Unavailable videos are hidden" },
        },
      },
    ],
    playlistVideoListRenderer: { contents: [] },
  }));
  assert.match(p.error, /скрытых/);
  assert.equal(p.complete, false);
  const q = await collect(() => ({
    playlistHeaderRenderer: { numVideosText: { simpleText: "1 234 видео" } },
    playlistVideoListRenderer: { contents: [] },
  }));
  assert.match(q.error, /1234/);
  assert.equal(q.complete, false);
});
test("ошибка доступа не вызывает резервный запрос и не блокирует другие списки", async (t) => {
  const count = simulate(t, (m, id, url) => {
    if (m.op === "ping") return { ready: true, url };
    if (m.op === "ready") return { data: true };
    if (m.id === "PLprivate")
      return { data: { alerts: [{ alertRenderer: { type: "ERROR" } }] } };
    return { data: { playlistVideoListRenderer: { contents: [] } } };
  });
  await sync(["PLprivate", "PLnormal"], stop, () => {});
  assert.equal(count(), 1);
  assert.equal((await get("playlists", "PLprivate")).complete, false);
  assert.equal((await get("playlists", "PLnormal")).complete, true);
});
test("три повтора чтения, таймаут 90 с, журнал без токенов", async (t) => {
  let n = 0;
  simulate(t, (m, id, url) => {
    if (m.op === "ping") return { ready: true, url };
    if (m.op === "ready") return { data: true };
    assert.equal(m.timeout, 90000);
    if (++n < 4) return { error: "transient" };
    return { data: { playlistVideoListRenderer: { contents: [] } } };
  });
  await sync(["PLslow"], stop, () => {});
  assert.equal(n, 4);
  const run = (await get("meta", "syncLog")).runs[0];
  assert.equal(run.mode, "slow4");
  assert.equal(
    run.entries.filter((r) => r.reason.includes("повтор")).length,
    3,
  );
  assert.equal(run.entries.at(-1).received, 0);
});
test("проверяет неполный результат повторно до перехода к следующему списку", async (t) => {
  const order = [];
  simulate(t, (m, id, url) => {
    if (m.op === "ping") return { ready: true, url };
    if (m.op === "ready") return { data: true };
    order.push(m.id);
    return {
      data: {
        playlistHeaderRenderer: { numVideosText: { simpleText: "1" } },
        playlistVideoListRenderer: {
          contents:
            order.length === 1
              ? []
              : [{ playlistVideoRenderer: { videoId: "abcdefghijk" } }],
        },
      },
    };
  });
  await sync(["PLcount", "PLnext"], stop, () => {});
  assert.deepEqual(order, ["PLcount", "PLcount", "PLnext"]);
  assert.equal((await get("playlists", "PLcount")).complete, true);
});

function nextPage(token) {
  return {
    continuationItemViewModel: {
      continuationCommand: {
        innertubeCommand: { continuationCommand: { token } },
      },
    },
  };
}

test("синхронизация 250 видео: новые маркеры страниц, порядок и запись в библиотеку", async (t) => {
  const tokens = [];
  const ids = Array.from(
    { length: 250 },
    (_, i) => "v" + String(i).padStart(10, "0"),
  );
  simulate(t, (m, id, url) => {
    if (m.op === "ping") return { ready: true, url };
    if (m.op === "ready") return { data: true };
    assert.equal(m.op, "browse");
    tokens.push(m.token);
    const start = Number(m.token || 0);
    const contents = ids.slice(start, start + 100).map((videoId) => ({
      playlistVideoRenderer: { videoId, setVideoId: "k" + videoId },
    }));
    if (start + 100 < ids.length) contents.push(nextPage(String(start + 100)));
    return {
      data: !start
        ? {
            playlistHeaderRenderer: {
              numVideosText: { simpleText: "250 видео" },
            },
            playlistVideoListRenderer: { contents, isEditable: true },
          }
        : {
            onResponseReceivedActions: [
              {
                appendContinuationItemsAction: { continuationItems: contents },
              },
            ],
          },
    };
  });
  const progress = [];
  await sync(["PLlong"], stop, (text) => progress.push(text));
  assert.match(progress.at(-2), /100 из 250 видео · страница 1/);
  assert.match(progress.at(-1), /200 из 250 видео · страница 2/);
  const p = await get("playlists", "PLlong");
  assert.equal(p.received, 250, p.error);
  assert.deepEqual(tokens, [undefined, "100", "200"]);
  assert.deepEqual(
    p.rows.map((r) => r.id),
    ids,
  );
  assert.ok(p.complete && p.editable);
  assert.ok(await get("videos", ids.at(-1)));
  const log = (await get("meta", "syncLog")).runs[0];
  assert.equal(log.entries.at(-1).pages, 3);
});

test("новые карточки видео и вложенная команда не захватывают рекомендации", async () => {
  const video = (contentId) => ({
    lockupViewModel: {
      contentId,
      contentType: "LOCKUP_CONTENT_TYPE_VIDEO",
      metadata: {
        lockupMetadataViewModel: { title: { content: "Видео " + contentId } },
      },
    },
  });
  const button = {
    continuationItemRenderer: {
      continuationEndpoint: {
        commandExecutorCommand: {
          commands: [{ continuationCommand: { token: "last" } }],
        },
      },
    },
  };
  const tokens = [];
  const p = await collect((token) => {
    tokens.push(token);
    if (!token)
      return {
        sectionListRenderer: {
          contents: [
            {
              itemSectionRenderer: {
                contents: [video("aaaaaaaaaaa"), nextPage("more")],
              },
            },
            { shelfRenderer: { contents: [video("xxxxxxxxxxx")] } },
            nextPage("shelf"),
          ],
        },
      };
    const continuationItems =
      token === "more"
        ? [video("bbbbbbbbbbb"), button]
        : [{ itemSectionRenderer: { contents: [video("ccccccccccc")] } }];
    return {
      onResponseReceivedEndpoints: [
        {
          appendContinuationItemsAction: {
            continuationItems: [{ horizontalShelfViewModel: {} }],
          },
        },
        { appendContinuationItemsAction: { continuationItems } },
      ],
    };
  });
  assert.deepEqual(tokens, [undefined, "more", "last"]);
  assert.ok(p.complete, p.error);
  assert.deepEqual(
    p.rows.map((r) => r.id),
    ["aaaaaaaaaaa", "bbbbbbbbbbb", "ccccccccccc"],
  );
  assert.equal(p.rows[1].title, "Видео bbbbbbbbbbb");
});

test("нечитаемый маркер продолжения не подтверждает полноту списка", async () => {
  const p = await collect(() => ({
    playlistVideoListRenderer: {
      contents: [pages[0].playlistVideoListRenderer.contents[0], nextPage("")],
    },
  }));
  assert.equal(p.rows.length, 1);
  assert.equal(p.complete, false);
  assert.match(p.error, /Не распознано записей: 1/);
});

test("обрыв ответа Firefox не перезапускает синхронизацию, скрытые видео не мешают загрузке второй страницы WL", async (t) => {
  const { dispatch } = await import("../firefox-extension/library/worker.js");
  let reads = 0,
    starts = 0,
    polls = 0;
  simulate(t, (m, id, url) => {
    if (m.op === "ping") return { ready: true, url };
    if (m.op === "ready") return { data: true };
    reads++;
    const videos = (start, count) =>
      Array.from({ length: count }, (_, i) => ({
        playlistVideoRenderer: { videoId: String(i + start).padStart(11, "0") },
      }));
    if (m.token === "wl-more")
      return { data: { continuationItems: videos(100, 74) } };
    return {
      data: {
        alerts: [
          {
            alertRenderer: {
              text: { simpleText: "Unavailable videos are hidden" },
            },
          },
        ],
        playlistHeaderRenderer: { numVideosText: { simpleText: "175 видео" } },
        playlistVideoListRenderer: {
          contents: [...videos(0, 100), nextPage("wl-more")],
          isEditable: true,
        },
      },
    };
  });
  await requestSync(
    async (op, data) => {
      const reply = await dispatch({ op, ...data });
      if (op === "sync-start") {
        starts++;
        assert.equal(reply.running, true);
        throw Error(broken);
      }
      if (++polls === 1) throw Error(broken);
      // Simulate losing the final reply after the run is already committed.
      if (!reply.running) return { unknown: true };
      return reply;
    },
    ["WL"],
  );
  assert.equal(starts, 1);
  assert.equal(reads, 2);
  const p = await get("playlists", "WL");
  assert.equal(p.received, 174);
  assert.equal(p.expected, 175);
  assert.match(p.error, /скрытых/);
  assert.doesNotMatch(p.error, /Не распознано/);
  assert.equal(p.editable, false);
  assert.equal(p.complete, false);
  const run = (await get("meta", "syncLog")).runs[0];
  assert.ok(run.finished);
  assert.equal(run.entries.at(-1).pages, 2);
  assert.equal(run.entries.at(-1).expected, 175);
});

test("не подтверждает другой запуск и передаёт ошибку фоновой задачи", async (t) => {
  simulate(t, () => {
    throw Error("неожиданный запрос");
  });
  await assert.rejects(
    requestSync(async () => ({ unknown: true }), []),
    /Нет подтверждения/,
  );
  const { dispatch } = await import("../firefox-extension/library/worker.js");
  await assert.rejects(
    requestSync((op, data) => dispatch({ op, ...data }), ["!"]),
    /Неизвестный ответ/,
  );
});
