// Только из фоновой страницы. В DOM и postMessage нет команд изменения библиотеки.
(() => {
  const origin = "https://www.youtube.com";
  async function request({ op, id, token, change, title, timeout }) {
    if (location.origin !== origin) throw Error("auth");
    const cfg = window.wrappedJSObject.ytcfg;
    if (cfg?.get("LOGGED_IN") == null) throw Error("transient");
    if (!cfg.get("LOGGED_IN")) throw Error("auth");
    if (op === "ready") return true;
    if (op === "initial" && !window.wrappedJSObject.ytInitialData)
      throw Error("transient");
    if (op === "initial")
      return JSON.parse(JSON.stringify(window.wrappedJSObject.ytInitialData));
    const context = JSON.parse(JSON.stringify(cfg.get("INNERTUBE_CONTEXT")));
    const headers = {
      "Content-Type": "application/json",
      "X-Youtube-Client-Name": String(
        cfg.get("INNERTUBE_CONTEXT_CLIENT_NAME") || 1,
      ),
      "X-Youtube-Client-Version": context.client.clientVersion,
      "X-Goog-AuthUser": String(cfg.get("SESSION_INDEX") || 0),
      "X-Origin": origin,
    };
    const channel = cfg.get("DELEGATED_SESSION_ID");
    if (channel) headers["X-Goog-PageId"] = channel;
    // Стандартная авторизация веб-клиента. Подпись живёт только в запросе на тот же origin.
    const sid = document.cookie.match(
      /(?:^|; )(?:SAPISID|__Secure-3PAPISID)=([^;]+)/,
    )?.[1];
    if (!sid) throw Error("auth");
    const now = Math.floor(Date.now() / 1000);
    const digest = await crypto.subtle.digest(
      "SHA-1",
      new TextEncoder().encode([now, sid, origin].join(" ")),
    );
    headers.Authorization =
      "SAPISIDHASH " +
      now +
      "_" +
      Array.from(new Uint8Array(digest), (n) =>
        n.toString(16).padStart(2, "0"),
      ).join("");
    let path, body;
    if (op === "browse") {
      path = "browse";
      body = token ? { continuation: token } : { browseId: "VL" + id };
    } else if (op === "edit") {
      path = "browse/edit_playlist";
      body = { playlistId: id, actions: [change] };
    } else if (op === "delete" && /^PL[\w-]+$/.test(id)) {
      path = "playlist/delete";
      body = { playlistId: id };
    } else if (op === "create") {
      path = "playlist/create";
      body = { title, privacyStatus: "PRIVATE", videoIds: [] };
    } else throw Error("command");
    const res = await fetch(
      origin + "/youtubei/v1/" + path + "?prettyPrint=false",
      {
        method: "POST",
        credentials: "include",
        redirect: "error",
        headers,
        body: JSON.stringify({ context, ...body }),
        signal: AbortSignal.timeout(
          op === "browse" && timeout === 90000 ? 90000 : 30000,
        ),
      },
    );
    if (res.status >= 500 || res.status === 408) throw Error("transient");
    if (!res.ok)
      throw Error(
        res.status === 429
          ? "limit"
          : [401, 403].includes(res.status)
            ? "auth"
            : "HTTP " + res.status,
      );
    const data = await res.json();
    if (data.error || (data.status && data.status !== "STATUS_SUCCEEDED"))
      throw Error("YouTube отклонил запрос");
    return data;
  }
  browser.runtime.onMessage.addListener((m, s) => {
    if (m?.cmd !== "library-session" || s.id !== browser.runtime.id || s.tab)
      return;
    if (m.op === "ping") {
      return Promise.resolve({
        ready: document.readyState !== "loading",
        url: location.href,
      });
    }
    return request(m).then(
      (data) => ({ data }),
      (e) => ({
        error: ["limit", "auth", "transient"].includes(e.message)
          ? e.message
          : ["TimeoutError", "NetworkError", "TypeError"].includes(e.name)
            ? "transient"
            : "Ошибка запроса YouTube",
      }),
    );
  });
})();
