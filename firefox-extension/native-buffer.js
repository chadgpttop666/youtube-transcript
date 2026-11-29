// Эксперимент над загрузчиком штатного плеера YouTube.
(() => {
  if (window.__yttNativeBuffer) return;

  const DEFAULT_TARGET_SECONDS = 300;
  const BUFFER_TARGETS = new Set([30, 60, 120, 180, DEFAULT_TARGET_SECONDS]);
  const MIB = 1024 * 1024;
  const bundleFields = new Map();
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
    const candidates = [...new Set(Object.values(window._yt_player || {}))].flatMap((entry) => {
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

  function findProvider(player, videoId) {
    const prototypes = new Set(Object.values(window._yt_player || {}).flatMap((entry) =>
      typeof entry === "function" && entry.prototype ? [entry.prototype] : []));
    const patched = [];
    let provider = null;
    try {
      for (const prototype of prototypes) {
        const descriptor = Object.getOwnPropertyDescriptor(prototype, "getVideoData");
        if (!descriptor?.writable || typeof descriptor.value !== "function" ||
            typeof prototype.pauseVideo !== "function" || typeof prototype.seekTo !== "function") continue;
        Object.defineProperty(prototype, "getVideoData", {
          ...descriptor,
          value(...args) {
            const data = descriptor.value.apply(this, args);
            if (data?.videoId === videoId && this.loader) provider = this;
            return data;
          },
        });
        patched.push([prototype, descriptor]);
      }
      if (patched.length) {
        player.getVideoData?.();
        if (!provider) player.getPlayerResponse?.();
      }
    } finally {
      for (const [prototype, descriptor] of patched) Object.defineProperty(prototype, "getVideoData", descriptor);
    }
    return provider;
  }

  function fieldsFromConstructor(policy) {
    const source = Function.prototype.toString.call(policy.constructor);
    if (!source.includes("html5_request_size_min_kb") ||
        !source.includes("html5_min_startup_buffered_media_duration_secs")) return null;
    const entries = [...source.matchAll(/\bthis\.([\w$]+)\s*=\s*(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|0x[\da-f]+)\s*[,;]/gi)];
    const fields = [120, 20 * MIB, 8 * MIB].map((initial) => {
      const matches = entries.filter(([, , value]) => Number(value) === initial);
      return matches.length === 1 ? matches[0][1] : null;
    });
    return fields.every(Boolean) ? fields : null;
  }

  function fieldsFromBundle(source) {
    const matches = source.matchAll(/\.info\.audio\s*\?\s*([\w$]+)\.policy\.([\w$]+)\s*:\s*\1\.policy\.([\w$]+)\s*\)\s*\/\s*\(/g);
    const fields = new Map();
    for (const match of matches) {
      // В формуле длительность получается делением лимита в байтах на битрейт.
      // Ниже та же функция ограничивает результат через Math.min.
      const expression = source.slice(match.index, match.index + 1100).split(/\breturn\b/, 1)[0];
      const caps = [...expression.matchAll(/Math\.min\(\s*[\w$]+\s*,\s*([\w$]+)\.policy\.([\w$]+)\s*\)/g)]
        .filter(([, owner]) => owner === match[1]);
      if (caps.length === 1) {
        const result = [caps[0][2], match[3], match[2]];
        if (new Set(result).size === result.length) fields.set(result.join(","), result);
      }
    }
    return fields.size === 1 ? fields.values().next().value : null;
  }

  function readBundleFields(player) {
    let configured;
    try { configured = player.getWebPlayerContextConfig?.()?.jsUrl; } catch {}
    const resources = [configured, ...Array.from(document.scripts || [], (script) => script.src),
      ...(window.performance?.getEntriesByType("resource") ?? []).map((resource) => resource.name)];
    for (const source of resources) {
      if (typeof source !== "string" || !source.includes("/s/player/")) continue;
      let url;
      try { url = new URL(source, location.origin); } catch { continue; }
      if (url.origin !== location.origin || !/^\/s\/player\/[\w-]+\/.*\/base\.js$/.test(url.pathname)) continue;
      if (!bundleFields.has(url.href)) {
        bundleFields.set(url.href, fetch(url.href, { credentials: "omit", signal: AbortSignal.timeout(6000) })
          .then((response) => response.ok ? response.text() : "")
          .then(fieldsFromBundle)
          .catch(() => null));
      }
      return bundleFields.get(url.href);
    }
    return null;
  }

  function patchSabr(loader, videoId, targetSeconds) {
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
        targetAudioReadaheadMs: Math.max(policy.targetAudioReadaheadMs, targetSeconds * 1000),
        targetVideoReadaheadMs: Math.max(policy.targetVideoReadaheadMs, targetSeconds * 1000),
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

  function patchLoader(loader, videoId, fields, targetSeconds) {
    const policy = loader.policy;
    if (!fields || !policy || !loader.audioTrack || !loader.videoTrack) return null;

    const limits = [targetSeconds, 96 * MIB, 16 * MIB];
    const changes = [];
    for (const [index, key] of fields.entries()) {
      const limit = limits[index];
      const descriptor = Object.getOwnPropertyDescriptor(policy, key);
      if (!descriptor?.writable || typeof descriptor.value !== "number") return null;
      const previous = descriptor.value;
      if (index !== 0 && (!Number.isFinite(previous) || previous <= 0)) return null;
      if (index === 0 ? previous !== limit : previous < limit) changes.push({ key, previous, limit });
    }
    const sabr = patchSabr(loader, videoId, targetSeconds);
    for (const { key, limit } of changes) policy[key] = limit;
    return () => {
      sabr?.restore();
      // При переполнении YouTube сам уменьшает размеры. Оставляем меньший лимит.
      for (const { key, previous, limit } of changes) {
        const current = policy[key];
        if (current === limit || (previous > 0 && previous < current && current < limit)) policy[key] = previous;
      }
    };
  }

  function pausedFill(loader, targetSeconds) {
    if (typeof loader.resume !== "function") return null;
    const resume = Function.prototype.toString.call(loader.resume);
    if (!resume.includes("isSuspended")) return null;
    const tick = resume.match(/\bthis\.([\w$]+)\(\)/)?.[1];
    if (!tick || typeof loader[tick] !== "function") return null;
    const prototype = Object.getPrototypeOf(loader);
    const suspends = Object.getOwnPropertyNames(prototype).filter((key) => key !== "constructor").map((key) =>
      Object.getOwnPropertyDescriptor(prototype, key)?.value).filter((method) => {
      if (typeof method !== "function") return false;
      const source = Function.prototype.toString.call(method);
      return /\bthis\.isSuspended\s*=\s*(?:!0|true)\b/.test(source) && source.includes(".stop()");
    });
    const suspend = suspends.length === 1 ? suspends[0] : null;
    let resumedVideo = null;
    return {
      update(video) {
        if (!video?.paused) {
          resumedVideo = null;
          return;
        }
        if (video.ended || video.seeking || !Number.isFinite(video.duration)) return;
        const goal = Math.min(targetSeconds, video.duration - video.currentTime);
        if (goal - bufferedAhead(video) < 1) return;
        if (loader.isSuspended === true) {
          if (!suspend) return;
          loader.resume();
          if (!loader.isSuspended) resumedVideo = video;
        } else {
          loader[tick]();
        }
      },
      restore() {
        if (resumedVideo?.paused && !loader.isSuspended) suspend.call(loader, false);
      },
    };
  }

  function restoreLoader(current) {
    const { fill, restore } = current;
    current.fill = current.restore = null;
    try {
      fill?.restore();
    } finally {
      restore?.();
    }
  }

  function stop() {
    if (!session) return;
    const previous = session;
    session = null;
    clearInterval(previous.timer);
    restoreLoader(previous);
  }

  async function update() {
    if (!session) return;
    if (watchVideoId() !== session.videoId) return stop();
    const current = session;
    if (current.updating) return;
    const player = document.getElementById("movie_player");
    if (!player || player.classList.contains("ad-showing")) return;
    current.updating = true;
    try {
      if (current.player !== player) {
        restoreLoader(current);
        current.loader = current.provider = current.application = null;
        current.player = player;
      }
      current.provider ||= findProvider(player, current.videoId);
      if (!current.provider && player.getDebugText) current.application ||= findApplication(player);
      const { app, contentMethod } = current.application || {};
      const provider = current.provider || app?.[contentMethod]();
      const data = provider?.getVideoData?.();
      if (!provider) {
        current.reason = "player";
        return;
      }
      const live = data?.isLivePlayback ?? data?.getPlayerResponse?.()?.videoDetails?.isLiveContent;
      if (!data || data.videoId !== current.videoId || data.isAd?.() === true || live !== false) return;

      const loader = provider.loader;
      if (!loader?.policy) return;
      if (loader !== current.loader) {
        restoreLoader(current);
        let fields = fieldsFromConstructor(loader.policy);
        if (!fields) {
          const lookup = readBundleFields(player);
          if (!lookup) {
            current.reason = "limits";
            return;
          }
          fields = await lookup;
          if (session !== current || provider.loader !== loader || watchVideoId() !== current.videoId ||
              document.getElementById("movie_player") !== player || player.classList.contains("ad-showing")) return;
        }
        current.loader = loader;
        current.restore = patchLoader(loader, current.videoId, fields, current.targetSeconds);
        current.fill = current.restore ? pausedFill(loader, current.targetSeconds) : null;
        current.reason = current.restore ? null : "limits";
      }
      current.fill?.update(player.querySelector("video.html5-main-video"));
    } catch {
      if (session === current) {
        restoreLoader(current);
        current.reason = "error";
      }
    } finally {
      current.updating = false;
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
      reason: session?.reason ?? null,
      bufferedSeconds: ad ? null : bufferedAhead(video),
      initialSeconds: session?.initialSeconds ?? null,
      targetSeconds: session?.targetSeconds ?? DEFAULT_TARGET_SECONDS,
    };
  }

  function setEnabled(enabled, requestedSeconds) {
    if (!enabled) stop();
    else {
      const videoId = watchVideoId();
      const targetSeconds = BUFFER_TARGETS.has(requestedSeconds) ? requestedSeconds : DEFAULT_TARGET_SECONDS;
      if (videoId && (session?.videoId !== videoId || session.targetSeconds !== targetSeconds)) {
        const initialSeconds = session?.videoId === videoId ? session.initialSeconds : status().bufferedSeconds;
        stop();
        session = { videoId, initialSeconds, targetSeconds };
        session.timer = setInterval(update, 1000);
        update();
      }
    }
    return status();
  }

  document.addEventListener("yt-navigate-start", stop);
  window.addEventListener("pagehide", stop);
  window.__yttNativeBuffer = { status, setEnabled };
})();
