export const speeds = {
  normal: "Обычный · 0,65 с",
  slow3: "Медленный · 3 с",
  slow4: "Медленный · 4 с",
  slow5: "Медленный · 5 с",
};
export function timing(value) {
  const mode = Object.hasOwn(speeds, value) ? value : "slow4";
  return mode === "normal"
    ? { mode, interval: 650, timeout: 30000, retries: 1 }
    : {
        mode,
        interval: Number(mode.slice(-1)) * 1000,
        timeout: 90000,
        retries: 3,
      };
}
