import { manage } from "./manage.js";
import { get, write, restore } from "./db.js";
import { control, drain, enqueue, sync } from "./queue.js";
import { execute, destructive } from "./commands.js";
import { check, listID } from "./youtube.js";
let busy = false,
  stop = false,
  downloading = false;
// Firefox can close a message channel before a long scan finishes. Return an
// acknowledgement immediately and let the library poll this specific run.
let lastSync;
export async function dispatch({
  op,
  ids,
  plan,
  file,
  approved,
  management,
  runId,
}) {
  if (op === "sync-start") {
    check(!busy, "Дождитесь завершения операции");
    check(typeof runId === "string" && runId);
    const job = { runId, running: true };
    lastSync = job;
    dispatch({ op: "sync", ids, runId }).then(
      () => {
        job.running = false;
      },
      (e) => {
        job.running = false;
        job.error = e.message;
      },
    );
    return { running: true };
  }
  if (op === "sync-status")
    return lastSync?.runId === runId ? lastSync : { unknown: true };
  if (op === "stop") {
    stop = true;
    if (downloading) await control("cancelled");
    return;
  }
  if (op === "paused" || op === "cancelled") return control(op);
  if (op === "wake" && busy) return;
  check(!busy, "Дождитесь завершения операции");
  busy = true;
  stop = false;
  const report = (text) =>
    write({ meta: [{ id: "progress", text, time: Date.now() }] });
  try {
    const q = await get("meta", "queue");
    if (op === "wake" && q?.mode !== "running") return;
    if (op === "manage") {
      await report("Проверка плейлиста…");
      await manage(management, () => stop);
    } else if (op === "sync") {
      check(ids.every((id) => listID.test(id)));
      const warning = await sync(ids, () => stop, report, undefined, runId);
      if (warning && !stop) {
        await report(warning);
        return;
      }
    } else if (op === "restore") await restore(file);
    else if (op === "run" || op === "resume") {
      if (op === "resume")
        check(
          JSON.stringify(plan) ===
            JSON.stringify((await get("meta", "plan"))?.rest),
          "Очередь изменилась. Откройте план снова.",
        );
      check(
        plan?.actions?.length && (!plan.actions.some(destructive) || approved),
        "Нужно подтверждение",
      );
      await report("Выполняются команды…");
      await execute(plan, () => stop, op === "resume");
    } else {
      if (op === "start") {
        check(
          !["running", "paused"].includes(q?.mode) ||
            (await get("downloads")).every(
              (j) => !["queued", "loading"].includes(j.status),
            ),
          "Завершите или отмените предыдущую очередь",
        );
        await enqueue(ids);
      } else if (op === "continue") await control("running");
      else check(op === "wake");
      await report("Загрузка субтитров…");
      downloading = true;
      await drain();
    }
    await report(stop ? "Остановлено" : "Задача завершена");
  } catch (e) {
    const reason =
      {
        auth: "Проверьте вход в YouTube и доступ к списку",
        limit: "Лимит запросов YouTube. Повторите позже.",
      }[e.message] || e.message;
    await report(reason);
    throw Error(reason);
  } finally {
    busy = false;
    downloading = false;
  }
}
