import { timing } from "./timing.js";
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
const pageMarker = (item) =>
  item?.continuationItemRenderer || item?.continuationItemViewModel;

// Search only within the pagination control. Menus and recommendation shelves
// elsewhere on the page have their own, unrelated continuations.
function nextToken(marker) {
  for (const command of nodes(marker)) {
    const token = command.continuationCommand?.token;
    if (typeof token === "string" && token) return token;
  }
}
function videoCard(item) {
  const card = item?.lockupViewModel;
  return card?.contentType === "LOCKUP_CONTENT_TYPE_VIDEO" ? card : null;
}
const hasVideos = (items) =>
  Array.isArray(items) &&
  items.some((item) => item?.playlistVideoRenderer || videoCard(item));

function normalizeCard(card) {
  const meta = card.metadata?.lockupMetadataViewModel;
  const by = [...nodes(meta?.metadata?.contentMetadataViewModel)].find(
    (part) =>
      part.commandRuns?.[0]?.onTap?.innertubeCommand?.browseEndpoint?.browseId,
  );
  const watch =
    card.rendererContext?.commandContext?.onTap?.innertubeCommand
      ?.watchEndpoint;
  const duration = [...nodes(card.contentImage)]
    .map((x) => x.thumbnailBadgeViewModel?.text)
    .find((x) => typeof x === "string" && /^\d+(?::\d{2}){1,2}$/.test(x));
  return {
    videoId: card.contentId || watch?.videoId,
    title: meta?.title,
    shortBylineText: by,
    playlistSetVideoId: watch?.playlistSetVideoId,
    menu: meta?.menuButton,
    lengthSeconds: duration?.split(":").reduce((n, x) => n * 60 + Number(x), 0),
  };
}
export function parse(data, catalog = false, more = false) {
  const all = [...nodes(data)],
    get = (k) => all.find((x) => x[k])?.[k];
  const list =
    get("playlistVideoListRenderer") || get("playlistVideoListContinuation");
  const header = get("playlistHeaderRenderer");
  const grid =
    get("gridContinuation") ||
    get("richGridContinuation") ||
    get("sectionListContinuation") ||
    get("itemSectionContinuation");
  const initialGrid =
    get("richGridRenderer") ||
    get("gridRenderer") ||
    get("sectionListRenderer");
  // New playlist pages place video cards directly in the item section.
  // Never use the entire section list, which also includes recommendations.
  const sections = get("sectionListRenderer")?.contents;
  const section =
    !catalog && !list && !more
      ? (Array.isArray(sections) ? sections : [data]).find((x) =>
          hasVideos(x?.itemSectionRenderer?.contents),
        )?.itemSectionRenderer
      : undefined;
  const batches = more
    ? all
        .map((x) => x.continuationItems)
        .filter((items) => Array.isArray(items) && items.length)
    : [];
  const videoBatch =
    !catalog && more
      ? batches
          .map((items) =>
            items.flatMap(
              (item) => item?.itemSectionRenderer?.contents || [item],
            ),
          )
          .find(hasVideos)
      : undefined;
  const root = more
    ? videoBatch ||
      batches[0] ||
      get("continuationItems") ||
      list?.contents ||
      grid?.items ||
      grid?.contents
    : catalog
      ? get("richGridRenderer")?.contents ||
        get("gridRenderer")?.items ||
        get("sectionListRenderer")?.contents
      : list?.contents || section?.contents;
  check(
    !all.some(
      (x) =>
        x.alertRenderer?.type === "ERROR" ||
        x.alertWithButtonRenderer?.type === "ERROR",
    ),
    "YouTube сообщил об ошибке доступа к списку",
  );
  check(Array.isArray(root), "Формат списка не распознан");
  const rows = [];
  let skipped = 0,
    unavailableNoId = 0,
    noId = 0;
  const warning = all
    .map((n) => n.alertRenderer || n.alertWithButtonRenderer)
    .find(
      (a) =>
        a &&
        /unavailable videos|videos are hidden|недоступн.{0,30}(?:видео|ролик)|скрыт.{0,20}видео/i.test(
          str(a.text),
        ),
    );
  const countText = str(header?.numVideosText).replace(/[\s.,]/g, "");
  const countMatch = countText.match(
    /^(\d+)(?:videos?|видео|ролик(?:а|ов)?)?$/i,
  );
  const container = catalog ? grid || initialGrid : list || section || grid;
  let next = container?.continuations?.[0]?.nextContinuationData?.continuation;
  if (next != null && (typeof next !== "string" || !next)) {
    skipped++;
    next = undefined;
  }
  for (const n of catalog ? nodes(root) : root) {
    const marker = pageMarker(n);
    if (marker) {
      const token = nextToken(marker);
      if (token) next = token;
      else skipped++;
      continue;
    }
    if (catalog) {
      const p =
        n.gridPlaylistRenderer ||
        n.playlistRenderer ||
        n.compactPlaylistRenderer ||
        n.lockupViewModel;
      if (!p || (p.contentType && !p.contentType.includes("PLAYLIST")))
        continue;
      const endpoint =
        p.navigationEndpoint ||
        p.rendererContext?.commandContext?.onTap?.innertubeCommand;
      const browse = endpoint?.browseEndpoint?.browseId;
      const id =
        p.playlistId ||
        p.contentId ||
        endpoint?.watchEndpoint?.playlistId ||
        (browse?.startsWith("VL") && browse.slice(2));
      if (typeof id === "string" && listID.test(id))
        rows.push({
          id,
          name:
            str(p.title || p.metadata?.lockupMetadataViewModel?.title) || id,
        });
      else skipped++;
    } else {
      const card = videoCard(n);
      const p = n?.playlistVideoRenderer || (card && normalizeCard(card));
      if (!p) {
        skipped++;
        continue;
      }
      const unavailable =
        p.isPlayable === false ||
        p.unplayableText ||
        /^\[(?:Private video|Deleted video|Видео удалено|Удаленное видео|Удалённое видео|Видео с ограниченным доступом)\]$/i.test(
          str(p.title),
        );
      if (typeof p.videoId !== "string" || !videoID.test(p.videoId)) {
        if (unavailable) unavailableNoId++;
        noId++;
        continue;
      }
      const by = p.shortBylineText || p.longBylineText;
      let key =
        p.setVideoId ||
        p.playlistSetVideoId ||
        [...nodes(p.menu)].find((x) => x.action === "ACTION_REMOVE_VIDEO")
          ?.setVideoId;
      if (key && typeof key !== "string") {
        skipped++;
        key = undefined;
      }
      rows.push({
        id: p.videoId,
        key,
        title: str(p.title),
        channel: str(by),
        channelId:
          by?.runs?.[0]?.navigationEndpoint?.browseEndpoint?.browseId ||
          by?.commandRuns?.[0]?.onTap?.innertubeCommand?.browseEndpoint
            ?.browseId,
        duration: p.lengthSeconds ? Number(p.lengthSeconds) : undefined,
        available: unavailable ? false : p.isPlayable,
      });
    }
  }
  if (catalog && root.length)
    check(rows.length || next, "Формат каталога не распознан");
  return {
    rows,
    skipped,
    noId,
    unavailableNoId,
    hidden: !!warning,
    next,
    editable: list?.isEditable === true || header?.isEditable === true,
    name: get("playlistMetadataRenderer")?.title || str(header?.title),
    description:
      get("playlistMetadataRenderer")?.description ??
      (header?.descriptionText ? str(header.descriptionText) : undefined),
    privacy: header?.privacy,
    deleteIds: all
      .flatMap((x) => [
        x.deletePlaylistServiceEndpoint,
        x.deletePlaylistEndpoint,
      ])
      .filter(Boolean)
      .map((e) => e.playlistId || e.sourcePlaylistId)
      .filter(
        (id) =>
          typeof id === "string" && id.startsWith("PL") && listID.test(id),
      ),
    count: countMatch ? Number(countMatch[1]) : undefined,
  };
}
const hiddenWarning = "YouTube сообщил о скрытых недоступных видео.";
// Keep the stricter complete flag for operations that change YouTube.
// Version 1.7.1 saved the warning text without a separate status.
export function needsSync(p) {
  return !p.complete && !(p.availableOnly ?? p.error === hiddenWarning);
}
export async function collect(
  read,
  catalog = false,
  stop = () => false,
  onPage,
) {
  const tokens = new Set(),
    seen = new Set(),
    out = { rows: [], complete: false };
  let token,
    skipped = 0,
    unavailableNoId = 0,
    ambiguous = false,
    emptyPages = 0;
  out.noId = 0;
  try {
    for (let i = 0; i < 500; i++) {
      check(!stop(), "Отменено");
      const p = parse(await read(token), catalog, i > 0);
      out.pages = i + 1;
      if (!i)
        Object.assign(out, {
          name: p.name,
          editable: p.editable,
          count: p.count,
          description:
            typeof p.description === "string" ? p.description : undefined,
          privacy: ["PUBLIC", "UNLISTED", "PRIVATE"].includes(p.privacy)
            ? p.privacy
            : undefined,
          deleteIds: p.deleteIds,
        });
      check(!stop(), "Отменено");
      const before = seen.size;
      skipped += p.skipped;
      out.noId += p.noId;
      unavailableNoId += p.unavailableNoId;
      out.hidden ||= p.hidden;
      for (const r of p.rows) {
        const k = r.key || r.id;
        if (!catalog && seen.has(k)) {
          ambiguous = true;
          if (r.key) continue;
        }
        if (!catalog || !seen.has(k)) out.rows.push(r);
        seen.add(k);
      }
      // One page can consist entirely of deleted entries without a video ID.
      if (
        seen.size === before &&
        p.next &&
        (p.noId || p.skipped) &&
        !p.rows.length
      ) {
        check(++emptyPages <= 2, "Нет прогресса");
      } else {
        check(
          seen.size > before ||
            (!p.next && (!i || p.noId || (out.hidden && !p.rows.length))),
          "Нет прогресса",
        );
        emptyPages = 0;
      }
      if (!p.next) {
        const issues = [];
        if (out.noId)
          issues.push(
            "Записей без ID: " +
              out.noId +
              ". Возможно, видео удалены или закрыты.",
          );
        if (out.hidden) issues.push(hiddenWarning);
        // Only classify after reaching the final page. A hidden-video warning
        // does not excuse a broken continuation, unknown row or ambiguous ID.
        const known = out.rows.length + unavailableNoId;
        out.availableOnly =
          !catalog &&
          !ambiguous &&
          !skipped &&
          out.noId === unavailableNoId &&
          (out.hidden || unavailableNoId > 0) &&
          (out.count == null ||
            out.count === known ||
            (out.hidden && out.count >= out.rows.length));
        if (skipped) issues.push("Не распознано записей: " + skipped);
        check(!issues.length, issues.join(" "));
        check(!ambiguous, "Повторяющиеся записи. Проверьте порядок на сайте.");
        out.short = out.count > out.rows.length;
        check(
          out.count == null || out.count === out.rows.length,
          "Получено " +
            out.rows.length +
            " из " +
            out.count +
            ". Возможно, часть видео скрыта или удалена.",
        );
        out.complete = true;
        return out;
      }
      token = p.next;
      check(!tokens.has(token), "Повтор страницы");
      tokens.add(token);
      await onPage?.(out.pages, out.rows.length, out.count);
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
export const disconnected = (e) =>
  /Receiving end|establish connection|message port closed|No tab with id|Invalid tab ID|disconnected port/i.test(
    e?.message || "",
  );
export const lost =
  "Нет связи с рабочей вкладкой. Проверьте доступ расширения к www.youtube.com в Firefox и обновите вкладку библиотеки.";
function samePage(actual, target) {
  if (!actual) return false;
  const u = new URL(actual);
  return (
    u.origin === target.origin &&
    u.pathname === target.pathname &&
    u.searchParams.get("v") === target.searchParams.get("v") &&
    u.searchParams.get("list") === target.searchParams.get("list")
  );
}

// Firefox can report complete for the initial document before content scripts run.
// Confirm the top frame itself is ready, including after a navigation.
export async function working(
  path,
  fn,
  stop = () => false,
  options = timing("normal"),
) {
  if (
    browser.permissions &&
    !(await browser.permissions.contains({
      origins: ["https://www.youtube.com/*"],
    }))
  )
    throw Error(
      "В Firefox откройте about:addons → расширение → Разрешения и разрешите доступ к www.youtube.com.",
    );
  const target = new URL("https://www.youtube.com/" + path);
  const tab = await browser.tabs.create({ url: target.href, active: false });
  const post = (msg) => browser.tabs.sendMessage(tab.id, msg, { frameId: 0 });
  async function ready() {
    let absent = 0;
    for (let i = 0; i < options.timeout / 300; i++) {
      check(!stop(), "Отменено");
      const t = await browser.tabs.get(tab.id);
      if (t.url && t.url !== "about:blank" && !samePage(t.url, target))
        throw Error("Адрес страницы изменился. Проверьте вход в YouTube.");
      if (samePage(t.url, target)) {
        try {
          const info = await post({ cmd: "library-session", op: "ping" });
          if (info?.ready && samePage(info.url, target)) return;
          if (!info) absent++;
        } catch (e) {
          if (!disconnected(e)) throw e;
          absent++;
        }
        if (absent >= options.timeout / 300 && t.status === "complete")
          throw Error(lost);
      }
      await wait(300);
    }
    throw Error(absent ? lost : "Таймаут YouTube");
  }
  async function send(msg) {
    const read =
      msg.cmd === "library-captions" ||
      ["initial", "browse", "ready"].includes(msg.op);
    for (let n = 0; ; n++) {
      check(!stop(), "Отменено");
      try {
        const res = await post(msg);
        if (res != null) return res;
      } catch (e) {
        if (!disconnected(e)) throw e;
      }
      if (!read)
        throw Error(
          "Связь прервалась во время изменения. Проверьте результат в YouTube перед повтором.",
        );
      if (n >= 1) throw Error(lost);
      await wait(options.interval);
      options.retry?.("Восстановление связи с вкладкой");
      await ready();
    }
  }
  try {
    await browser.tabs.update(tab.id, { muted: true });
    await ready();
    return await fn(send);
  } catch (e) {
    if (disconnected(e)) throw Error(lost);
    throw e;
  } finally {
    const t = await browser.tabs.get(tab.id).catch(() => null);
    if (samePage(t?.url, target))
      await browser.tabs.remove(tab.id).catch(() => {});
  }
}
export function session(
  fn,
  stop = () => false,
  pageId = null,
  options = timing("normal"),
) {
  check(pageId === null || listID.test(pageId), "Некорректный ID");
  return working(
    pageId ? "playlist?list=" + pageId : "feed/playlists",
    async (send) => {
      async function call(op, fields = {}) {
        check(!stop(), "Отменено");
        const read = ["initial", "browse", "ready"].includes(op);
        const request = {
          cmd: "library-session",
          op,
          ...fields,
          timeout: options.timeout,
        };
        let r;
        for (let attempt = 0; ; attempt++) {
          if (attempt)
            options.retry?.("Временная ошибка чтения · повтор " + attempt);
          const delay = attempt
            ? Math.max(1800, options.interval)
            : options.interval;
          for (let remaining = delay; remaining > 0; remaining -= 500) {
            check(!stop(), "Отменено");
            await wait(Math.min(remaining, 500));
          }
          check(!stop(), "Отменено");
          r = await send(request);
          if (!read || r?.error !== "transient" || attempt >= options.retries)
            break;
        }
        if (r?.error === "transient")
          throw Error("Временная ошибка чтения YouTube");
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
          collect(
            (token) =>
              !token && pageId === id
                ? call("initial")
                : call("browse", { id, token }),
            false,
            stop,
            options.onPage,
          ),
        async full(id) {
          const p = await api.read(id);
          check(p.complete, p.error);
          return p;
        },
        async deletePlaylist(id) {
          check(/^PL[\w-]+$/.test(id), "Системный список защищён");
          const result = await call("delete", { id });
          check(
            result.status === "STATUS_SUCCEEDED" ||
              result.actions?.length ||
              result.command ||
              result.responseContext,
            "Нет подтверждения удаления",
          );
        },
        edit: (id, change) => call("edit", { id, change }),
        async create(title) {
          const id = (await call("create", { title })).playlistId;
          check(listID.test(id || ""));
          return id;
        },
      };
      return fn(api);
    },
    stop,
    options,
  );
}
export async function captions(id) {
  try {
    return await readCaptions(id);
  } catch (e) {
    if (e.message === lost) throw Error("connection");
    if (e.message === "Таймаут YouTube") throw Error("timeout");
    throw e;
  }
}
async function readCaptions(id) {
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
