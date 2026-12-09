/** The platform's hard calling window in the lead's local time: 08:00 (inclusive) to 20:00 (exclusive). */
export const HARD_WINDOW_START_HOUR = 8;
export const HARD_WINDOW_END_HOUR = 20;

export function isValidTimezone(value: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export function localHour(at: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    hourCycle: "h23",
  }).formatToParts(at);
  return Number(parts.find((part) => part.type === "hour")?.value ?? "0");
}

export function isInsideHardWindow(at: Date, timeZone: string) {
  const hour = localHour(at, timeZone);
  return hour >= HARD_WINDOW_START_HOUR && hour < HARD_WINDOW_END_HOUR;
}
