import "fake-indexeddb/auto";
import test from "node:test";
import assert from "node:assert/strict";
import { get, write, update } from "../firefox-extension/library/db.js";
import { collect } from "../firefox-extension/library/youtube.js";
import {
  manage,
  parseVideo,
  canDelete,
} from "../firefox-extension/library/manage.js";
import { valid } from "../firefox-extension/library/commands.js";
import { timing } from "../firefox-extension/library/timing.js";
import schema from "../firefox-extension/library/actions-schema.json" with { type: "json" };
const video = "abcdefghijk";
async function setup(id = "PLtest") {
  const remote = await collect(() => ({
    playlistMetadataRenderer: {
      title: "Мой плейлист",
      description: "старое описание",
    },
    playlistHeaderRenderer: {
      privacy: "PRIVATE",
      menu: { deletePlaylistServiceEndpoint: { sourcePlaylistId: id } },
    },
    playlistVideoListRenderer: {
      isEditable: true,
      contents: [
        { playlistVideoRenderer: { videoId: video, setVideoId: "key1" } },
      ],
    },
  }));
  const p = await update(id, remote);
  const input = {
    id,
    action: "delete_playlist",
    version: p.time,
    confirmation: p.name,
    approved: true,
  };
  const counts = { opened: 0, deleted: 0, edited: 0 };
  const api = {
    async full() {
      return structuredClone(remote);
    },
    async catalog() {
      return { complete: true, rows: counts.deleted ? [] : [{ id }] };
    },
    async deletePlaylist(key) {
      assert.equal(key, id);
      counts.deleted++;
    },
    async edit(key, change) {
      assert.equal(key, id);
      counts.edited++;
      if (change.action === "ACTION_SET_PLAYLIST_DESCRIPTION")
        remote.description = change.playlistDescription;
      else if (change.action === "ACTION_SET_PLAYLIST_PRIVACY")
        remote.privacy = change.playlistPrivacy;
      else if (change.action === "ACTION_ADD_VIDEO")
        remote.rows.push({ id: change.addedVideoId, key: "key2" });
      else assert.fail();
    },
  };
  const run = (args = {}, stop = () => false) =>
    manage({ ...input, ...args }, stop, (fn) => {
      counts.opened++;
      return fn(api);
    });
  return { p, api, remote, run, counts };
}
test("медленный режим по умолчанию и ограничение интервалов", () => {
  assert.deepEqual(timing(), {
    mode: "slow4",
    interval: 4000,
    timeout: 90000,
    retries: 3,
  });
  assert.equal(timing("slow3").interval, 3000);
  assert.equal(timing("slow5").interval, 5000);
  assert.equal(timing("normal").interval, 650);
  assert.equal(timing("__proto__").interval, 4000);
});
test("удаление плейлиста запрещено через импорт, без подтверждения, при неверном имени и для WL", async () => {
  const plan = {
    version: 1,
    snapshotId: "s",
    actions: [{ id: "d", action: "delete_playlist", playlistId: "PLtest" }],
  };
  assert.equal(valid(plan, schema), false);
  const { p, run, counts } = await setup();
  assert.ok(canDelete(p));
  for (const args of [
    { confirmation: "неверно" },
    { approved: false },
    { version: 0 },
  ])
    await assert.rejects(run(args));
  assert.equal(counts.opened, 0);
  const wl = await setup("WL");
  assert.equal(canDelete(wl.p), false);
  await assert.rejects(wl.run());
  assert.equal(wl.counts.opened, 0);
});
test("изменение состава, потеря прав, отмена и отсутствие в каталоге блокируют удаление", async () => {
  for (const patch of [
    { rows: [] },
    { editable: false },
    { deleteIds: [] },
    { name: "новое" },
  ]) {
    const { remote, run, counts } = await setup();
    Object.assign(remote, patch);
    await assert.rejects(run());
    assert.equal(counts.deleted, 0);
  }
  const { api, run, counts } = await setup();
  await assert.rejects(run({}, () => true));
  api.catalog = () => ({ complete: true, rows: [] });
  await assert.rejects(run());
  assert.equal(counts.deleted, 0);
});
test("неподтверждённое удаление не повторяется и оставляет локальные данные", async () => {
  const { api, run, counts, p } = await setup();
  api.catalog = () => ({ complete: true, rows: [{ id: p.id }] });
  await assert.rejects(run(), /Проверьте результат/);
  assert.equal(counts.deleted, 1);
  assert.ok(await get("playlists", p.id));
  assert.ok(
    (await get("history")).some((h) => h.result === "Результат не подтверждён"),
  );
});
test("удаление подтверждается в новой вкладке, сохраняются снимок, видео и субтитры", async () => {
  const { run, counts, p } = await setup();
  await write({ transcripts: [{ id: video, snippets: [] }] });
  await run();
  assert.equal(counts.opened, 2);
  assert.equal(counts.deleted, 1);
  assert.equal(await get("playlists", p.id), undefined);
  assert.ok(await get("videos", video));
  assert.ok(await get("transcripts", video));
  const h = (await get("history")).find(
    (h) => h.result === "Готово" && h.target.playlistId === p.id,
  );
  assert.ok((await get("snapshots", h.before)).structure.includes("key1"));
});
test("локальное удаление не обращается в YouTube", async () => {
  const { run, counts, p } = await setup();
  await run({ action: "forget_playlist" });
  assert.equal(counts.opened, 0);
  assert.equal(await get("playlists", p.id), undefined);
});
test("редактирование описания и режима доступа с повторной проверкой", async () => {
  for (const [action, value] of [
    ["description", "Новое описание"],
    ["privacy", "UNLISTED"],
  ]) {
    const { run, p } = await setup();
    await run({ action, value });
    assert.equal((await get("playlists", p.id))[action], value);
  }
  const { run } = await setup();
  await assert.rejects(run({ action: "privacy", value: "invalid" }));
});
test("добавление видео по ссылке, отказ от дублей и неизвестных сайтов", async () => {
  const { run, p, counts } = await setup();
  assert.throws(() => parseVideo("https://example.com/watch?v=abcdefghijk"));
  await assert.rejects(run({ action: "add_video", value: video }));
  const value = parseVideo("https://youtu.be/12345678901?t=2");
  await run({ action: "add_video", value });
  assert.equal(counts.edited, 1);
  assert.equal((await get("playlists", p.id)).rows[1].id, value);
});
