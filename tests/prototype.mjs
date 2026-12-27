import test from "node:test";
import assert from "node:assert/strict";
import { collect, transfer } from "../firefox-extension/library/youtube.js";
import pages from "./pages.json" with { type: "json" };
test("каталог, WL, обычный список, продолжение", async () => {
  assert.equal((await collect(() => pages[2], true)).rows[0].name, "Тест");
  const p = await collect((t) => pages[+!!t]);
  assert.equal(p.rows.length, 2);
  assert.ok(p.complete);
  assert.equal((await collect(() => pages[0])).complete, false);
});
for (const failure of ["add", "remove", "none"])
  test("перенос " + failure, async () => {
    const id = "aaaaaaaaaaa",
      lists = { WL: [{ id, key: "k" }], PL: [] };
    const api = {
      full: (k) => ({ editable: true, rows: lists[k] }),
      edit: (k) => {
        if (failure === (k === "PL" ? "add" : "remove")) throw Error("ошибка");
        lists[k] = k === "PL" ? [{ id, key: "new" }] : [];
      },
    };
    const run = transfer(api, { videoId: id, from: "WL", to: "PL" });
    if (failure === "none") await run;
    else
      await assert.rejects(run, (e) => !!e.partial === (failure === "remove"));
    assert.equal(lists.WL.length, +(failure !== "none"));
    assert.equal(lists.PL.length, +(failure !== "add"));
  });
import { reorder } from "../firefox-extension/library/youtube.js";
test("порядок через перенос после записи", async () => {
  const rows = ["a", "b", "c"].map((id) => ({ id, key: id }));
  await reorder(
    {
      full: () => ({ editable: true, rows }),
      edit: (_, a) => {
        const [item] = rows.splice(
          rows.findIndex((x) => x.id === a.setVideoId),
          1,
        );
        rows.splice(
          rows.findIndex((x) => x.id === a.movedSetVideoIdPredecessor) + 1,
          0,
          item,
        );
      },
    },
    "PL",
    ["c", "b", "a"],
  );
});
test("отмена, неизвестный формат и повтор токена", async () => {
  const p = await collect(
    () => pages[0],
    false,
    () => true,
  );
  assert.ok(!p.complete);
  const unrecognized = await collect(() => ({
    playlistVideoListRenderer: { contents: [{ unknown: {} }] },
  }));
  assert.ok(!unrecognized.complete);
  const repeated = await collect((t) =>
    t
      ? {
          continuationItems: [
            {
              playlistVideoRenderer: {
                videoId: "bbbbbbbbbbb",
                setVideoId: "next-key",
              },
            },
            pages[0].playlistVideoListRenderer.contents[1],
          ],
        }
      : pages[0],
  );
  assert.match(repeated.error, /Повтор/);
});
