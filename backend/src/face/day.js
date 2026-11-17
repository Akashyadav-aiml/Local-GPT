// The Face unlock "day": it starts at resetHour:00 in timeZone (05:00
// Asia/Kolkata by default) and is named by the local date it starts on.

const formatters = new Map();

function formatter(timeZone) {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/** Local wall-clock offset of timeZone at `now`, in ms (IST → +19800000). */
function offsetMs(now, timeZone) {
  const parts = {};
  for (const p of formatter(timeZone).formatToParts(new Date(now))) parts[p.type] = p.value;
  const local = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return local - Math.floor(now / 1000) * 1000;
}

/** "YYYY-MM-DD" naming the Face unlock day that contains `now`. */
export function dayKey(now, { timeZone, resetHour }) {
  const shifted = now + offsetMs(now, timeZone) - resetHour * 3_600_000;
  return new Date(shifted).toISOString().slice(0, 10);
}

/** UTC ms at which the Face unlock day containing `now` began. */
export function dayStart(now, cfg) {
  const localStart = Date.parse(`${dayKey(now, cfg)}T00:00:00Z`) + cfg.resetHour * 3_600_000;
  return localStart - offsetMs(now, cfg.timeZone);
}

export function previousDayKey(now, cfg) {
  return dayKey(dayStart(now, cfg) - 1, cfg);
}
