// Эксперимент над загрузчиком штатного плеера YouTube.
(() => {
  if (window.__yttNativeBuffer) return;

  const TARGET_SECONDS = 300;
  const MIB = 1024 * 1024;
  let session = null;

  function watchVideoId() {
    return location.pathname === "/watch" ? new URLSearchParams(location.search).get("v") : null;
  }

  function bufferedAhead(video) {
    if (!video || video.seeking) return null;
    const time = video.currentTime;
    const ranges = video.buffered;
    for (let i = 0; i < ranges.length; i++) {
      if (ranges.start(i) <= time && time < ranges.end(i)) return ranges.end(i) - time;
    }
    return 0;
  }

  function findApplication(player) {
    // Стабильное имя диагностического метода привязано к обёртке. Внутри
    // она вызывает метод приложения, через который можно получить его this.
    const candidates = Object.values(window._yt_player || {}).flatMap((entry) => {
      if (typeof entry !== "function" || !entry.prototype) return [];
      const descriptor = Object.getOwnPropertyDescriptor(entry.prototype, "getDebugText");
      if (typeof descriptor?.value !== "function" || !descriptor.writable) return [];
      const source = Function.prototype.toString.call(descriptor.value);
      if (!source.includes("debug_playbackQuality") || !source.includes("debug_date")) return [];
      const contentMethod = source.match(/this\.([\w$]+)\(\)\.[\w$]+\(/)?.[1];
      return contentMethod ? [{ prototype: entry.prototype, descriptor, contentMethod }] : [];
    });
    if (candidates.length !== 1) return null;

    const { prototype, descriptor, contentMethod } = candidates[0];
    let app;
    Object.defineProperty(prototype, "getDebugText", { ...descriptor, value() { app = this; return ""; } });
    try {
      player.getDebugText();
    } finally {
      Object.defineProperty(prototype, "getDebugText", descriptor);
    }
    return typeof app?.[contentMethod] === "function" ? { app, contentMethod } : null;
  }

  function patchSabr(loader, videoId) {
    const candidates = Object.values(loader).filter((value) =>
      value?.loader === loader && value.policy === loader.policy && value.audioTrack === loader.audioTrack &&
      value.videoTrack === loader.videoTrack);
    const methods = candidates.flatMap((controller) => {
      const prototype = Object.getPrototypeOf(controller);
      return Object.getOwnPropertyNames(prototype).flatMap((key) => {
        const method = Object.getOwnPropertyDescriptor(prototype, key)?.value;
        if (key === "constructor" || typeof method !== "function") return [];
        const source = Function.prototype.toString.call(method);
        if (!source.includes("playbackCookie") || !source.includes("backoffTimeMs")) return [];
        const slot = source.match(/^[^{]+\{\s*this\.([\w$]+)\s*=\s*[\w$]+\b/)?.[1];
        return slot ? [{ controller, key, method, slot }] : [];
      });
    });
    if (methods.length !== 1) return null;

    const { controller, key, method, slot } = methods[0];
    const storedPolicy = Object.getOwnPropertyDescriptor(controller, slot);
    if (Object.hasOwn(controller, key) || !Object.isExtensible(controller) ||
        (storedPolicy && !storedPolicy.writable)) return null;
    let original;
    let raised;
    function expand(policy) {
      if ((policy?.videoId && policy.videoId !== videoId) ||
          !Number.isFinite(policy?.targetAudioReadaheadMs) || policy.targetAudioReadaheadMs <= 0 ||
          !Number.isFinite(policy?.targetVideoReadaheadMs) || policy.targetVideoReadaheadMs <= 0) return policy;
      original = policy;
      raised = {
        ...policy,
        targetAudioReadaheadMs: Math.max(policy.targetAudioReadaheadMs, TARGET_SECONDS * 1000),
        targetVideoReadaheadMs: Math.max(policy.targetVideoReadaheadMs, TARGET_SECONDS * 1000),
      };
      return raised;
    }
    function receive(policy, ...args) {
      return method.call(this, expand(policy), ...args);
    }
    Object.defineProperty(controller, key, { configurable: true, writable: true, value: receive });
    const current = controller[slot];
    if (current !== undefined) controller[slot] = expand(current);
    return {
      restore() {
        if (controller[key] === receive) delete controller[key];
        if (raised && controller[slot] === raised) controller[slot] = original;
      },
    };
  }

  function patchLoader(loader, videoId) {
    const policy = loader.policy;
    if (!policy || !loader.audioTrack || !loader.videoTrack) return null;
    const source = Function.prototype.toString.call(policy.constructor);
    if (!source.includes("html5_request_size_min_kb") ||
        !source.includes("html5_min_startup_buffered_media_duration_secs")) return null;

    // Имена полей минифицируются. Узнаём их по значениям по умолчанию в
    // конструкторе загрузчика, а записываем только в проверенные поля экземпляра.
    const fields = [...source.matchAll(/\bthis\.([\w$]+)\s*=\s*(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*[,;]/g)];
    const changes = [];
    for (const [initial, limit] of [[120, TARGET_SECONDS], [20 * MIB, 96 * MIB], [8 * MIB, 16 * MIB]]) {
      const matches = fields.filter(([, , value]) => Number(value) === initial);
      if (matches.length !== 1) return null;
      const key = matches[0][1];
      const descriptor = Object.getOwnPropertyDescriptor(policy, key);
      if (!descriptor?.writable || !Number.isFinite(descriptor.value) || descriptor.value <= 0) return null;
      const previous = descriptor.value;
      if (previous < limit) changes.push({ key, previous, limit });
    }
    const sabr = patchSabr(loader, videoId);
    for (const { key, limit } of changes) policy[key] = limit;
    return () => {
      sabr?.restore();
      // При переполнении YouTube сам уменьшает размеры. Оставляем меньший лимит.
      for (const { key, previous } of changes) {
        if (Number.isFinite(policy[key]) && policy[key] > previous) policy[key] = previous;
      }
    };
  }

  function stop() {
    if (!session) return;
    const previous = session;
    session = null;
    clearInterval(previous.timer);
    previous.restore?.();
  }

  function update() {
    if (!session) return;
    if (watchVideoId() !== session.videoId) return stop();
    const player = document.getElementById("movie_player");
    if (!player?.getDebugText || player.classList.contains("ad-showing")) return;

    if (session.player !== player) {
      session.restore?.();
      session.restore = null;
      session.loader = null;
      session.application = null;
      session.player = player;
    }
    try {
      session.application ||= findApplication(player);
      const { app, contentMethod } = session.application || {};
      const provider = app?.[contentMethod]();
      const data = provider?.getVideoData?.();
      if (!data || data.videoId !== session.videoId || data.isAd?.() !== false || data.isLivePlayback !== false) return;

      const loader = provider.loader;
      if (!loader || loader === session.loader) return;
      session.restore?.();
      session.restore = null;
      session.loader = loader;
      session.restore = patchLoader(loader, session.videoId);
    } catch {
      stop();
    }
  }

  function status() {
    const player = document.getElementById("movie_player");
    const ad = player?.classList.contains("ad-showing");
    const video = player?.querySelector("video.html5-main-video");
    return {
      available: !!watchVideoId(),
      enabled: !!session,
      applied: !!session?.restore,
      bufferedSeconds: ad ? null : bufferedAhead(video),
      initialSeconds: session?.initialSeconds ?? null,
      targetSeconds: TARGET_SECONDS,
    };
  }

  function setEnabled(enabled) {
    if (!enabled) stop();
    else if (!session && watchVideoId()) {
      session = { videoId: watchVideoId(), initialSeconds: status().bufferedSeconds };
      session.timer = setInterval(update, 1000);
      update();
    }
    return status();
  }

  document.addEventListener("yt-navigate-start", stop);
  window.addEventListener("pagehide", stop);
  window.__yttNativeBuffer = { status, setEnabled };
})();
