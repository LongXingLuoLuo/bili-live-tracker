import { normalizeHttpsUrl } from "../utils/time.js";
import type { BatchStatusItem, RoomInfoDetail } from "./types.js";

export class BiliApiError extends Error {
  constructor(message: string, public status?: number, public code?: number) { super(message); this.name = "BiliApiError"; }
}
export class BiliRateLimitError extends Error {
  constructor(message: string, public status?: number, public code?: number) { super(message); this.name = "BiliRateLimitError"; }
}
export function parseBilibiliLiveTime(value: unknown): number | null {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? value * 1000 : null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) || value.startsWith("0000-")) return null;
  const ms = Date.parse(value.replace(" ", "T") + "+08:00");
  if (!Number.isFinite(ms)) return null;
  return new Date(ms + 8 * 3600000).toISOString().slice(0, 19).replace("T", " ") === value ? ms : null;
}
const record = (v: unknown): Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const text = (v: unknown): string => typeof v === "string" ? v : "";
const nullableText = (v: unknown): string | null => text(v) || null;
const num = (v: unknown): number | null => typeof v === "number" && Number.isFinite(v) ? v : null;
const id = (v: unknown): string => typeof v === "string" || typeof v === "number" ? String(v) : "";
const validStatus = (v: unknown): v is number => v === 0 || v === 1 || v === 2;
const validRoomId = (v: unknown): boolean => /^\d+$/.test(id(v));
const DEFAULT_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
export class BilibiliClient {
  private timeoutMs: number;
  private fetcher: typeof fetch;
  private batchDelayMs: number;
  private userAgent: string;
  constructor(options: { timeoutMs?: number; fetcher?: typeof fetch; batchDelayMs?: number; userAgent?: string } = {}) {
    this.timeoutMs = options.timeoutMs ?? 8000;
    this.fetcher = options.fetcher ?? fetch;
    this.batchDelayMs = options.batchDelayMs ?? 500;
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
  }
  updateOptions(options: { timeoutMs?: number; batchDelayMs?: number; userAgent?: string }): void {
    if (options.timeoutMs !== undefined) this.timeoutMs = options.timeoutMs;
    if (options.batchDelayMs !== undefined) this.batchDelayMs = options.batchDelayMs;
    if (options.userAgent !== undefined) this.userAgent = options.userAgent;
  }
  private async request(url: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
    const baseHeaders = { "User-Agent": this.userAgent, Referer: "https://live.bilibili.com/", Accept: "application/json, text/plain, */*" };
    const response = await this.fetcher(url, { ...init, headers: { ...baseHeaders, ...init.headers }, signal: AbortSignal.timeout(this.timeoutMs) });
    if (response.status === 412 || response.status === 429) throw new BiliRateLimitError(`Bilibili HTTP ${response.status}`, response.status);
    if (!response.ok) throw new BiliApiError(`Bilibili HTTP ${response.status}`, response.status);
    const body = record(await response.json());
    const code = num(body.code);
    if (code === -412) throw new BiliRateLimitError("Bilibili rate limited request", response.status, code);
    if (code !== 0) throw new BiliApiError(`Bilibili API code ${String(body.code)}`, response.status, code ?? undefined);
    return record(body.data);
  }
  async fetchStatusByUids(uids: string[]): Promise<Map<string, BatchStatusItem>> {
    const unique = [...new Set(uids.filter(uid => /^\d+$/.test(uid) && Number.isSafeInteger(Number(uid))).map(uid => String(Number(uid))))];
    const result = new Map<string, BatchStatusItem>();
    for (let i = 0; i < unique.length; i += 50) {
      if (i) await new Promise<void>(resolve => setTimeout(resolve, this.batchDelayMs));
      const data = await this.request("https://api.live.bilibili.com/room/v1/Room/get_status_info_by_uids", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ uids: unique.slice(i, i + 50).map(Number) }) });
      for (const [key, value] of Object.entries(data)) {
        const d = record(value); const uid = id(d.uid) || key;
        if (!validStatus(d.live_status) || !validRoomId(d.room_id)) continue;
        result.set(uid, { uid, roomId: id(d.room_id), liveStatus: d.live_status, title: text(d.title), uname: text(d.uname), faceUrl: normalizeHttpsUrl(d.face), coverUrl: normalizeHttpsUrl(d.cover_from_user) ?? normalizeHttpsUrl(d.keyframe), area: nullableText(d.area_v2_name), parentArea: nullableText(d.area_v2_parent_name), liveTimeMs: typeof d.live_time === "number" && d.live_time > 0 ? d.live_time * 1000 : parseBilibiliLiveTime(d.live_time), online: num(d.online), raw: d });
      }
    }
    return result;
  }
  async fetchRoomInfo(roomId: string): Promise<RoomInfoDetail> {
    const d = await this.request(`https://api.live.bilibili.com/room/v1/Room/get_info?room_id=${encodeURIComponent(roomId)}`);
    if (!validStatus(d.live_status) || !validRoomId(d.room_id) || !id(d.uid).trim()) throw new BiliApiError("Invalid Bilibili room info payload");
    return { uid: id(d.uid), roomId: id(d.room_id), liveStatus: d.live_status, title: text(d.title), area: nullableText(d.area_name), parentArea: nullableText(d.parent_area_name), coverUrl: normalizeHttpsUrl(d.user_cover) ?? normalizeHttpsUrl(d.cover_from_user) ?? normalizeHttpsUrl(d.keyframe), liveTimeMs: parseBilibiliLiveTime(d.live_time), online: num(d.online), watched: num(record(d.watched_show).num), raw: d };
  }
}
