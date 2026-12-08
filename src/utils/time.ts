import type { TitleHistoryEntry } from "../types.js";

export function formatShanghaiParts(ms: number): { streamDate: string; startTime: string } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(ms)
      .map((x) => [x.type, x.value]),
  );
  return {
    streamDate: `${parts.year}-${parts.month}-${parts.day}`,
    startTime: `${parts.hour}:${parts.minute}`,
  };
}
export function normalizeHttpsUrl(url: unknown): string | null {
  if (typeof url !== "string" || !url.trim()) return null;
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    parsed.protocol = "https:";
    return parsed.href;
  } catch { return null; }
}
export function parseTitleHistory(json: string): TitleHistoryEntry[] {
  try {
    const value: unknown = JSON.parse(json);
    if (!Array.isArray(value)) return [];
    return value.filter((x): x is TitleHistoryEntry => x !== null && typeof x === "object" &&
      typeof x.title === "string" && (x.area === null || typeof x.area === "string") &&
      (x.parentArea === undefined || x.parentArea === null || typeof x.parentArea === "string") &&
      typeof x.at === "number");
  } catch { return []; }
}
