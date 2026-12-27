export const videoID = /^[\w-]{11}$/,
  listID = /^[\w-]{2,100}$/;
export const wait = (ms) => new Promise((r) => setTimeout(r, ms));
export function check(ok, msg = "Неизвестный ответ YouTube") {
  if (!ok) throw Error(msg);
}
function* nodes(x) {
  if (!x || typeof x !== "object") return;
  yield x;
  for (const y of Object.values(x)) yield* nodes(y);
}
const str = (x) => {
  const value =
    x?.simpleText || x?.content || x?.runs?.map((r) => r.text).join("");
  return typeof value === "string" ? value : "";
};
export function parse(data, catalog = false, more = false) {
  const all = [...nodes(data)],
    get = (k) => all.find((x) => x[k])?.[k];
  const list =
    get("playlistVideoListRenderer") || get("playlistVideoListContinuation");
  const header = get("playlistHeaderRenderer");
  const grid = get("gridContinuation") || get("richGridContinuation");
  const root = more
    ? get("continuationItems") ||
      list?.contents ||
      grid?.items ||
      grid?.contents
    : catalog
      ? get("richGridRenderer")?.contents ||
        get("gridRenderer")?.items ||
        get("sectionListRenderer")?.contents
      : list?.contents;
  check(
    Array.isArray(root) && !all.some((x) => x.alertRenderer?.type === "ERROR"),
    "Список недоступен или формат изменился",
  );
  const rows = [];
  let next = (list || grid)?.continuations?.[0]?.nextContinuationData
    ?.continuation;
  for (const n of nodes(root)) {
    const c = n.continuationItemRenderer;
    if (c) {
      next =
        c.continuationEndpoint?.continuationCommand?.token ||
        c.button?.buttonRenderer?.command?.continuationCommand?.token;
      check(next);
    }
    if (catalog) {
      const p =
        n.gridPlaylistRenderer || n.playlistRenderer || n.lockupViewModel;
      if (!p || (p.contentType && !p.contentType.includes("PLAYLIST")))
        continue;
      const id = p.playlistId || p.contentId;
      if (typeof id === "string" && listID.test(id))
        rows.push({
          id,
          name:
            str(p.title || p.metadata?.lockupMetadataViewModel?.title) || id,
        });
    } else {
      const p = n.playlistVideoRenderer;
      if (!p) continue;
      check(
        typeof p.videoId === "string" && videoID.test(p.videoId),
        "Запись без ID",
      );
      const by = p.shortBylineText || p.longBylineText;
      const key =
        p.setVideoId ||
        p.playlistSetVideoId ||
        [...nodes(p.menu)].find((x) => x.action === "ACTION_REMOVE_VIDEO")
          ?.setVideoId;
      check(!key || typeof key === "string", "Неверный ключ записи");
      rows.push({
        id: p.videoId,
        key,
        title: str(p.title),
        channel: str(by),
        channelId: by?.runs?.[0]?.navigationEndpoint?.browseEndpoint?.browseId,
        duration: p.lengthSeconds ? Number(p.lengthSeconds) : undefined,
        available: p.isPlayable,
      });
    }
  }
  if (!catalog)
    check(
      root.every((x) => x.playlistVideoRenderer || x.continuationItemRenderer),
      "Неизвестный тип записи. Список неполный.",
    );
  if (catalog && root.length)
    check(rows.length || next, "Формат каталога не распознан");
  return {
    rows,
    next,
    editable: list?.isEditable === true || header?.isEditable === true,
    name: get("playlistMetadataRenderer")?.title || str(header?.title),
    count: /^\d+$/.test(str(header?.numVideosText))
      ? Number(str(header.numVideosText))
      : undefined,
  };
}
export async function collect(read, catalog = false, stop = () => false) {
  const tokens = new Set(),
    seen = new Set(),
    out = { rows: [], complete: false };
  let token;
  try {
    for (let i = 0; i < 500; i++) {
      check(!stop(), "Отменено");
      const p = parse(await read(token), catalog, i > 0);
      if (!i)
        Object.assign(out, {
          name: p.name,
          editable: p.editable,
          count: p.count,
        });
      check(!stop(), "Отменено");
      const before = seen.size;
      if (!catalog && i && p.rows.some((r) => !r.key && seen.has(r.id)))
        throw Error("Неоднозначная граница страниц");
      for (const r of p.rows) {
        const k = r.key || r.id;
        if (!seen.has(k) || (!catalog && !r.key)) out.rows.push(r);
        seen.add(k);
      }
      check(seen.size > before || (!i && !p.next), "Нет прогресса");
      if (!p.next) {
        check(
          out.count == null || out.count === out.rows.length,
          "Неполный список",
        );
        out.complete = true;
        return out;
      }
      token = p.next;
      check(!tokens.has(token), "Повтор страницы");
      tokens.add(token);
    }
    throw Error("Предел страниц");
  } catch (e) {
    out.error = e.message;
    return out;
  }
}
export function entry(p, id) {
  const hits = p.rows.filter((r) => r.id === id);
  check(hits.length <= 1, "Неоднозначная запись");
  return hits[0];
}
export async function transfer(api, a, stop = () => false) {
  const { videoId: id, from, to } = a;
  const source = from && (await api.full(from));
  const original = source && entry(source, id);
  if (from)
    check(
      original?.key && source.editable,
      "Нет исходной записи или права изменения",
    );
  let added = false;
  if (to) {
    const target = await api.full(to);
    if (!entry(target, id)) {
      check(target.editable && !stop(), "Цель недоступна или отмена");
      await api.edit(to, { action: "ACTION_ADD_VIDEO", addedVideoId: id });
      added = true;
    }
    check(entry(await api.full(to), id), "Копия не подтверждена");
  }
  if (from) {
    try {
      const fresh = await api.full(from);
      check(
        fresh.editable && entry(fresh, id)?.key === original.key && !stop(),
        "Источник изменён или отмена",
      );
      await api.edit(from, {
        action: "ACTION_REMOVE_VIDEO",
        setVideoId: original.key,
      });
      check(!entry(await api.full(from), id), "Удаление не подтверждено");
      if (to) check(entry(await api.full(to), id), "Проверьте цель");
    } catch (e) {
      if (to) e.partial = true;
      throw e;
    }
  }
  return added;
}
export async function working(path, fn) {
  const url = "https://www.youtube.com/" + path;
  const tab = await browser.tabs.create({ url, active: false });
  try {
    await browser.tabs.update(tab.id, { muted: true });
    for (let i = 0; i < 100; i++) {
      await wait(300);
      const t = await browser.tabs.get(tab.id);
      check(
        !t.url || t.url === url || t.url === "about:blank",
        "Проверьте вход в YouTube и адрес вкладки",
      );
      if (t.url === url && t.status === "complete") {
        const send = (msg) =>
          browser.tabs.sendMessage(tab.id, msg, { frameId: 0 });
        return await fn(send);
      }
    }
    throw Error("Таймаут YouTube");
  } finally {
    const t = await browser.tabs.get(tab.id).catch(() => null);
    if (t?.url === url) await browser.tabs.remove(tab.id).catch(() => {});
  }
}
export function session(fn, stop = () => false) {
  return working("feed/playlists", async (send) => {
    async function call(op, fields = {}) {
      check(!stop(), "Отменено");
      await wait(650);
      check(!stop(), "Отменено");
      const r = await send({ cmd: "library-session", op, ...fields });
      check(r?.data, r?.error || "Нет ответа от YouTube");
      return r.data;
    }
    await call("ready");
    const api = {
      catalog: () =>
        collect(
          (token) => (token ? call("browse", { token }) : call("initial")),
          true,
          stop,
        ),
      read: (id) =>
        collect((token) => call("browse", { id, token }), false, stop),
      async full(id) {
        const p = await api.read(id);
        check(p.complete, p.error);
        return p;
      },
      edit: (id, change) => call("edit", { id, change }),
      async create(title) {
        const id = (await call("create", { title })).playlistId;
        check(listID.test(id || ""));
        return id;
      },
    };
    return fn(api);
  });
}
export async function captions(id) {
  check(videoID.test(id));
  return working("watch?v=" + id, async (send) => {
    const r = await send({ cmd: "library-captions" });
    check(
      r?.ok,
      ["auth", "limit", "unavailable"].includes(r?.error)
        ? r.error
        : "temporary",
    );
    const {
      videoId,
      title,
      channel,
      channelId,
      description,
      date,
      duration,
      language,
      auto,
      snippets,
      missing,
    } = r.result;
    check(
      videoId === id &&
        [title, channel, channelId, description, date, language].every(
          (x) => x == null || typeof x === "string",
        ),
    );
    const meta = {
      title,
      channel,
      channelId,
      description,
      date,
      duration: Number(duration) || undefined,
    };
    if (missing === true) return { meta, status: "missing" };
    check(
      Array.isArray(snippets) && snippets.length && typeof auto === "boolean",
    );
    return {
      meta,
      status: auto ? "auto" : "manual",
      transcript: {
        id,
        language,
        auto,
        snippets: snippets.map(({ start, duration, text }) => {
          check(
            Number.isFinite(start) &&
              Number.isFinite(duration) &&
              typeof text === "string",
          );
          return { start, duration, text };
        }),
      },
    };
  });
}
export async function reorder(api, id, order) {
  const p = await api.full(id);
  check(
    p.editable &&
      order.length === p.rows.length &&
      new Set(order).size === order.length,
  );
  const byID = new Map(p.rows.map((r) => [r.id, r.key]));
  check(order.every((v) => byID.get(v)));
  const arr = p.rows.map((r) => r.id);
  // Перенос после предшественника, без специальной команды для первого места.
  for (let i = 1; i < order.length; i++) {
    const v = order[i],
      prev = order[i - 1];
    if (arr.indexOf(v) === arr.indexOf(prev) + 1) continue;
    await api.edit(id, {
      action: "ACTION_MOVE_VIDEO_AFTER",
      setVideoId: byID.get(v),
      movedSetVideoIdPredecessor: byID.get(prev),
    });
    arr.splice(arr.indexOf(v), 1);
    arr.splice(arr.indexOf(prev) + 1, 0, v);
  }
  check(
    (await api.full(id)).rows.map((r) => r.id).join() === order.join(),
    "Порядок не подтверждён",
  );
}
