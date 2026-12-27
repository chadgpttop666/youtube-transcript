// Мост между боковой панелью расширения и page.js, который живёт внутри страницы YouTube.
const pending = new Map();

const pageCommands = new Set(["library-captions", "info", "transcript", "buffer-status", "buffer-set"]);

window.addEventListener("message", (e) => {
  if (e.origin !== location.origin || e.source !== window || e.data?.__ytt !== "res") return;
  const done = pending.get(e.data.id);
  if (!done) return;
  pending.delete(e.data.id);
  done({ ok: e.data.ok, result: e.data.result, error: e.data.error });
});

browser.runtime.onMessage.addListener((msg) => {
  if (!pageCommands.has(msg?.cmd)) return undefined; // dub-* — для dub.js
  return new Promise((resolve) => {
    const id = crypto.randomUUID();
    const timer = setTimeout(() => {
      pending.delete(id);
      resolve({ ok: false, error: "страница YouTube не ответила — обнови её (F5)" });
    }, 30000);
    pending.set(id, (res) => {
      clearTimeout(timer);
      // JSON-круг снимает обёртки Firefox (Xray) с объектов, пришедших со страницы
      resolve(JSON.parse(JSON.stringify(res)));
    });
    window.postMessage({ __ytt: "req", id, cmd: msg.cmd, args: msg.args }, location.origin);
  });
});
