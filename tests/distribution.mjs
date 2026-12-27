import "fake-indexeddb/auto";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { build } from "../firefox-extension/library/exchange.js";
import { distributionVideos } from "../firefox-extension/library/distribution.js";
import {
  checkpoint,
  snapshot,
  state,
  update,
} from "../firefox-extension/library/db.js";
import { validate } from "../firefox-extension/library/commands.js";
import { collect, needsSync } from "../firefox-extension/library/youtube.js";
import { sync } from "../firefox-extension/library/queue.js";

global.fetch = async (url) => ({ json: () => JSON.parse(readFileSync(url)) });
const a = "aaaaaaaaaaa",
  b = "bbbbbbbbbbb",
  c = "ccccccccccc",
  d = "ddddddddddd";
const hidden = {
  alertRenderer: { text: { simpleText: "Unavailable videos are hidden" } },
};
const data = (...contents) => ({
  alerts: [hidden],
  playlistVideoListRenderer: { contents, isEditable: true },
});
const item = { playlistVideoRenderer: { videoId: a } };
const entry = (id) => ({ id, title: id, key: "key-" + id, available: true });
const list = (...ids) => ({
  rows: ids.map(entry),
  complete: true,
  editable: true,
});

test("скрытые видео не требуют дозагрузки, права записи не меняются", async () => {
  const result = await collect(() => data(item));
  const msg = await sync(
    ["PLhidden"],
    () => false,
    () => {},
    (fn) => fn({ read: async () => result }),
  );
  assert.equal(msg, "");
  const p = (await state()).lists.get("PLhidden");
  assert.equal(needsSync(p), false);
  assert.equal(needsSync({ complete: false, error: result.error }), false);
  assert.equal(p.editable, false);
  assert.equal(p.complete, false);
  assert.equal(p.deletable, false);
  const md = build({ playlists: [p], videos: [] }, [], {
    format: "md",
    scope: "Вся библиотека",
  })["youtube-library.md"];
  assert.doesNotMatch(md, /частично/);
  assert.match(md, /все доступные/);
});

test("удалённые записи без ID отличаются от неизвестных записей и сетевых ошибок", async () => {
  const closed = await collect(() => ({
    playlistVideoListRenderer: {
      contents: [item, { playlistVideoRenderer: { isPlayable: false } }],
    },
  }));
  assert.equal(needsSync(closed), false);
  for (const extra of [
    { unknown: {} },
    { playlistVideoRenderer: {} },
    item,
    { continuationItemViewModel: {} },
  ]) {
    const p = await collect(() => data(item, extra));
    assert.equal(needsSync(p), true);
  }
  const lastEmpty = await collect((token) =>
    token
      ? {
          onResponseReceivedActions: [
            { appendContinuationItemsAction: { continuationItems: [] } },
          ],
        }
      : data(item, {
          continuationItemViewModel: { continuationCommand: { token: "next" } },
        }),
  );
  assert.equal(lastEmpty.pages, 2);
  assert.equal(needsSync(lastEmpty), false);
  const broken = await collect((token) => {
    if (token) throw Error("Нет связи");
    return data(item, {
      continuationItemViewModel: { continuationCommand: { token: "next" } },
    });
  });
  assert.equal(needsSync(broken), true);
  assert.equal(
    needsSync(
      await collect(() => ({
        playlistHeaderRenderer: { numVideosText: { simpleText: "2" } },
        playlistVideoListRenderer: { contents: [item] },
      })),
    ),
    true,
  );
});

async function setup() {
  await update("PL1", list(a, b), "Физика");
  await update("PL2", list(b, c), "Химия");
  await update("PL3", list(), "Биология");
  await update("PLoutside", list(b, d), "Вне выбора");
  return state();
}
const scope = { lists: ["PL1", "PL2", "PL3"], distribution: true };
test("общий экспорт уникальных видео, пустой плейлист и границы выбранных списков", async () => {
  const s = await setup();
  const options = {
    snapshotId: "abc",
    level: 3,
    scope,
    guide: "Распредели по предметам",
    max: 200000,
  };
  const json = JSON.parse(
    build(s, [], { ...options, format: "json" })["youtube-library.json"],
  );
  assert.deepEqual(
    json.playlists.map((p) => p.id),
    scope.lists,
  );
  assert.deepEqual(
    json.videos.map((v) => v.id),
    [a, b, c],
  );
  assert.deepEqual(json.videos[1].movableFrom, ["PL1", "PL2"]);
  assert.match(json.instruction, /по смыслу/);
  assert.match(json.instruction, /по предметам/);
  assert.match(json.commands, /move_video/);
  for (const format of ["md", "txt", "zip", "parts", "json"]) {
    const files = build(s, [], { ...options, format });
    const text = Object.values(files).join("\n");
    assert.doesNotMatch(
      text,
      /PLoutside|Вне выбора|PLhidden|ddddddddddd|key-aaaa|create_playlist/,
    );
    assert.match(text, /PL3/);
    assert.match(text, /movableFrom/);
    assert.match(text, /mark_for_review/);
  }
  assert.throws(
    () => build(s, [], { ...options, scope: { ...scope, lists: ["PL1"] } }),
    /два плейлиста/,
  );
  await update("PL1", {
    ...list(a, b),
    rows: [{ ...entry(a), available: false }, entry(b)],
  });
  assert.deepEqual(
    distributionVideos(await state(), new Set(scope.lists)).map((v) => v.id),
    [b, c],
  );
});

test("импорт распределения ограничен на этапе проверки и после контрольной точки", async () => {
  const s = await setup();
  const id = await snapshot(s, [a, b, c], { lists: scope.lists });
  const move = {
    action: "move_video",
    id: "move",
    from: "PL1",
    to: "PL2",
    videoId: a,
    reason: "Тема",
  };
  const review = {
    action: "mark_for_review",
    id: "review",
    review: true,
    videoId: b,
  };
  for (const snapshotId of [id, await checkpoint(s, id)]) {
    const check = (...actions) => validate({ version: 1, snapshotId, actions });
    await check(move, review);
    await assert.rejects(check({ ...move, to: "PLoutside" }), /вне выбранного/);
    await assert.rejects(
      check({ ...move, from: "PLoutside" }),
      /вне выбранного/,
    );
    await assert.rejects(check({ ...move, videoId: b }), /уже в целевом/);
    await assert.rejects(check({ ...review, videoId: d }), /вне снимка/);
    await assert.rejects(
      check(move, { ...review, videoId: a }),
      /Повтор видео/,
    );
    await assert.rejects(
      check({ id: "del", action: "remove_video", from: "PL1", videoId: a }),
      /режим/,
    );
    await assert.rejects(check({ ...review, review: false }), /режим/);
  }
});
