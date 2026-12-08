import { createHash } from "node:crypto";
import { BILI_USER_AGENT, formatCookieHeader } from "./auth.js";
import type { BiliAuthCredentials, BiliVideoCandidate, BiliCollectionItem, BiliReplyItem, BiliVideoViewResult, CookieState } from "./types.js";

const MIXIN = [46,47,18,2,53,8,23,32,15,50,10,31,58,3,45,35,27,43,5,49,33,9,42,19,29,28,14,39,12,38,41,13,37,48,7,16,24,55,40,61,26,17,0,1,60,51,30,4,22,25,54,21,56,59,6,63,57,62,11,36,20,34,44,52];
export function encodeWbiParams(params: Record<string, string | number>, imgKey: string, subKey: string, wts = Math.round(Date.now() / 1000)): string {
  const keys = imgKey + subKey;
  const mixin = MIXIN.map(index => keys[index] || "").join("").slice(0, 32);
  const all = { ...params, wts };
  const query = Object.keys(all).sort().map(key => `${encodeURIComponent(key)}=${encodeURIComponent(String(all[key as keyof typeof all]).replace(/[!'()*]/g, ""))}`).join("&");
  return `${query}&w_rid=${createHash("md5").update(query + mixin).digest("hex")}`;
}

export class BiliRiskControlError extends Error {
  constructor(public endpoint: string, public status?: number, public code?: number) {
    super(`Bilibili risk control at ${endpoint}${status ? ` HTTP ${status}` : ""}${code !== undefined ? ` code ${code}` : ""}`);
    this.name = "BiliRiskControlError";
  }
}
type Json = Record<string, any>;
type Options = {
  credentials?: BiliAuthCredentials | null;
  getCredentials?: () => BiliAuthCredentials | null;
  minDelayMs?: number;
  maxDelayMs?: number;
  timeoutMs?: number;
  circuitCooldownSec?: number;
  userAgent?: string;
  onRiskControl?: (error: BiliRiskControlError) => void;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  randomImpl?: () => number;
  nowImpl?: () => number;
};
const duration = (value: unknown): number => typeof value === "number" ? value : String(value || "0").split(":").reduce((n, part) => n * 60 + (Number(part) || 0), 0);
const wbiKey = (url: unknown): string => typeof url === "string" ? url.split("/").pop()?.split("?")[0]?.replace(/\.[^.]+$/, "") || "" : "";
const clean = (value: unknown): string => String(value || "").replace(/<[^>]*>/g, "").replace(/&(?:amp|lt|gt|quot|apos|#39|nbsp|#x[0-9a-f]+|#\d+);/gi, entity => {
  const known: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": "\"", "&apos;": "'", "&#39;": "'", "&nbsp;": " " };
  if (known[entity.toLowerCase()]) return known[entity.toLowerCase()];
  const num = entity.startsWith("&#x") ? parseInt(entity.slice(3, -1), 16) : parseInt(entity.slice(2, -1), 10);
  return Number.isFinite(num) && num <= 0x10ffff ? String.fromCodePoint(num) : entity;
});
function candidate(item: Json, sourceType: string, mid = ""): BiliVideoCandidate {
  return { bvid: String(item.bvid || ""), aid: item.aid, title: clean(item.title), desc: item.desc || item.description || "", pic: item.pic || item.cover || "", pubdate: Number(item.pubdate ?? item.ctime ?? 0), durationSec: duration(item.duration ?? item.length), uploaderUid: String(item.owner?.mid ?? item.mid ?? item.author?.mid ?? mid), uploaderName: String(item.owner?.name ?? (typeof item.author === "string" ? item.author : item.author?.name) ?? ""), sourceType };
}

export class BiliGatewayClient {
  private queue: Promise<void> = Promise.resolve();
  private hasRequested = false;
  private globalCircuitUntil = 0;
  private replyCircuitUntil = 0;
  private replyFailures = 0;
  private keys?: { img: string; sub: string; at: number };
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly now: () => number;
  private min: number;
  private max: number;
  private timeoutMs: number;
  private circuitCooldownMs: number;
  private userAgent: string;
  constructor(private readonly options: Options = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleepImpl ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.random = options.randomImpl ?? Math.random;
    this.now = options.nowImpl ?? Date.now;
    this.min = Math.max(0, options.minDelayMs ?? 3000);
    this.max = Math.max(this.min, options.maxDelayMs ?? 5000);
    this.timeoutMs = options.timeoutMs ?? 15000;
    this.circuitCooldownMs = (options.circuitCooldownSec ?? 1800) * 1000;
    this.userAgent = options.userAgent ?? BILI_USER_AGENT;
  }
  updateOptions(options: { minDelayMs?: number; maxDelayMs?: number; timeoutMs?: number; circuitCooldownSec?: number; userAgent?: string }): void {
    const nextMin = options.minDelayMs !== undefined ? Math.max(0, options.minDelayMs) : this.min;
    const nextMax = options.maxDelayMs !== undefined ? Math.max(0, options.maxDelayMs) : this.max;
    this.min = nextMin;
    this.max = Math.max(this.min, nextMax);
    if (options.timeoutMs !== undefined) this.timeoutMs = options.timeoutMs;
    if (options.circuitCooldownSec !== undefined) this.circuitCooldownMs = options.circuitCooldownSec * 1000;
    if (options.userAgent !== undefined) this.userAgent = options.userAgent;
  }
  getCooldownRemainingSec(): number {
    const now = this.now();
    if (!this.globalCircuitUntil || now >= this.globalCircuitUntil) {
      this.globalCircuitUntil = 0;
      return 0;
    }
    return Math.ceil((this.globalCircuitUntil - now) / 1000);
  }

  isGlobalCircuitTripped(): boolean {
    return this.getCooldownRemainingSec() > 0;
  }

  isReplyCircuitTripped(): boolean {
    if (!this.replyCircuitUntil) return false;
    if (this.now() < this.replyCircuitUntil) return true;
    this.replyCircuitUntil = 0;
    this.replyFailures = 0;
    return false;
  }

  setWbiKeys(imgKey: string, subKey: string): void {
    this.keys = { img: imgKey, sub: subKey, at: this.now() };
  }

  private getCredentials(): BiliAuthCredentials | null {
    return this.options.getCredentials ? this.options.getCredentials() : this.options.credentials ?? null;
  }

  private async request(endpoint: string, params: Record<string, string | number> = {}, mid?: string, signed = false, reply = false): Promise<Json | null> {
    if (this.isGlobalCircuitTripped()) throw new BiliRiskControlError(endpoint);
    if (reply && this.isReplyCircuitTripped()) return null;

    const task = this.queue.then(async () => {
      if (this.isGlobalCircuitTripped()) throw new BiliRiskControlError(endpoint);
      if (reply && this.isReplyCircuitTripped()) return null;

      let keys = this.keys;
      if (signed && (!keys || this.now() - keys.at >= 86_400_000)) {
        const nav = await this.fetchRequest("/x/web-interface/nav", "", undefined, false);
        const img = wbiKey(nav?.data?.wbi_img?.img_url);
        const sub = wbiKey(nav?.data?.wbi_img?.sub_url);
        if (!img || !sub) throw new Error("Missing WBI keys");
        this.setWbiKeys(img, sub);
        keys = this.keys;
      }

      const query = signed && keys
        ? encodeWbiParams(params, keys.img, keys.sub, Math.round(this.now() / 1000))
        : new URLSearchParams(Object.entries(params).map(([key, value]) => [key, String(value)])).toString();
      try {
        return await this.fetchRequest(endpoint, query, mid, reply);
      } catch (error) {
        if (reply) this.replyFailures = 0;
        throw error;
      }
    });
    this.queue = task.then(() => undefined, () => undefined);
    return task;
  }

  private async fetchRequest(endpoint: string, query: string, mid: string | undefined, reply: boolean): Promise<Json | null> {
    if (this.hasRequested) await this.sleep(this.min + Math.floor(this.random() * (this.max - this.min + 1)));
    this.hasRequested = true;
    const headers: Record<string, string> = {
      "User-Agent": this.userAgent,
      Referer: mid ? `https://space.bilibili.com/${mid}/` : "https://www.bilibili.com/",
      Accept: "application/json",
    };
    const cookie = formatCookieHeader(this.getCredentials());
    if (cookie) headers.Cookie = cookie;
    const url = `https://api.bilibili.com${endpoint}${query ? `?${query}` : ""}`;
    const response = await this.fetchImpl(url, { headers, signal: AbortSignal.timeout(this.timeoutMs) });
    if (response.status === 412 || response.status === 429) return this.handleRiskControl(endpoint, reply, response.status);
    if (!response.ok) throw new Error(`Bilibili ${endpoint} HTTP ${response.status}`);

    const body = await response.json() as Json;
    if (body.code === -352 || body.code === -412 || (reply && body.code === -403)) {
      return this.handleRiskControl(endpoint, reply, undefined, body.code);
    }
    if (reply) this.replyFailures = 0;
    return body;
  }

  private handleRiskControl(endpoint: string, reply: boolean, status?: number, code?: number): null {
    if (reply) {
      this.replyFailures += 1;
      if (this.replyFailures >= 2) this.replyCircuitUntil = this.now() + this.circuitCooldownMs;
      return null;
    }

    const error = new BiliRiskControlError(endpoint, status, code);
    this.globalCircuitUntil = this.now() + this.circuitCooldownMs;
    this.options.onRiskControl?.(error);
    throw error;
  }

  private data(body: Json | null, endpoint: string): Json {
    if (!body || body.code !== 0) throw new Error(`Bilibili ${endpoint}: ${body?.message || body?.code}`);
    return body.data || {};
  }
  async checkAuth(): Promise<{ state: CookieState; message?: string; uname?: string; mid?: number; wbiImgUrl?: string; wbiSubUrl?: string }> {
    if (!this.getCredentials()?.SESSDATA) return { state: "none" };
    const body = await this.request("/x/web-interface/nav");
    const data = body?.data;
    const img = wbiKey(data?.wbi_img?.img_url), sub = wbiKey(data?.wbi_img?.sub_url);
    if (img && sub) this.setWbiKeys(img, sub);
    if (body?.code === 0 && data?.isLogin === true) return { state: "valid", uname: data.uname, mid: data.mid, wbiImgUrl: data.wbi_img?.img_url, wbiSubUrl: data.wbi_img?.sub_url };
    if (body?.code === -101 || data?.isLogin === false) return { state: "expired", message: body?.message || "Login expired" };
    return { state: "error", message: body?.message || `Bilibili code ${body?.code}` };
  }
  async getSeasonsSeriesList(mid: string, pageNum = 1, pageSize = 20): Promise<BiliCollectionItem[]> {
    const data = this.data(await this.request("/x/polymer/web-space/seasons_series_list", { mid, page_num: pageNum, page_size: pageSize }, mid), "seasons_series_list");
    const lists = data.items_lists;
    return ([["season", lists?.seasons_list ?? lists?.seasons ?? []], ["series", lists?.series_list ?? lists?.series ?? []]] as const).flatMap(([kind, items]) => items.map((item: Json) => ({ kind, id: Number(item.meta?.season_id ?? item.meta?.series_id ?? item.season_id ?? item.series_id), name: item.meta?.name ?? item.name ?? "", total: Number(item.meta?.total ?? item.total ?? 0) })));
  }
  async getSeasonArchivesList(mid: string, seasonId: number, pageNum = 1, pageSize = 30): Promise<BiliVideoCandidate[]> {
    const data = this.data(await this.request("/x/polymer/web-space/seasons_archives_list", { mid, season_id: seasonId, page_num: pageNum, page_size: pageSize }, mid), "seasons_archives_list");
    return (data.archives || []).map((item: Json) => candidate(item, "season", mid));
  }
  async getSeriesArchives(mid: string, seriesId: number, pageNum = 1, pageSize = 30): Promise<BiliVideoCandidate[]> {
    const data = this.data(await this.request("/x/series/archives", { mid, series_id: seriesId, pn: pageNum, ps: pageSize }, mid), "series/archives");
    return (data.archives || []).map((item: Json) => candidate(item, "series", mid));
  }
  async searchSpaceArchives(mid: string, pageNum = 1, pageSize = 30): Promise<BiliVideoCandidate[]> {
    const data = this.data(await this.request("/x/space/wbi/arc/search", { mid, pn: pageNum, ps: pageSize }, mid, true), "space/search");
    return (data.list?.vlist || []).map((item: Json) => candidate(item, "space", mid));
  }
  async searchVideos(keyword: string, page = 1, order: "pubdate" | "totalrank" | "click" = "pubdate"): Promise<BiliVideoCandidate[]> {
    const data = this.data(await this.request("/x/web-interface/wbi/search/type", { search_type: "video", keyword, page, order }, undefined, true), "search/type");
    return (data.result || []).map((item: Json) => candidate(item, "search"));
  }
  async getVideoView(bvid: string, options: { includeTags?: boolean } = {}): Promise<BiliVideoViewResult> {
    const body = await this.request("/x/web-interface/view", { bvid });
    if (body && [-404, 62002, 62004].includes(body.code)) return { status: "broken", code: body.code, message: body.message || "" };
    if (body?.code === 0 && (!body.data || typeof body.data !== "object" || Array.isArray(body.data) || typeof body.data.bvid !== "string" || !body.data.bvid.trim() || !Number.isSafeInteger(body.data.aid) || body.data.aid <= 0)) throw new Error("Invalid Bilibili video detail");
    const data = this.data(body, "view");
    let tags: string[] = [];
    if (options.includeTags) {
      try {
        const tagBody = await this.request("/x/tag/archive/tags", { bvid });
        if (tagBody?.code === 0 && Array.isArray(tagBody.data)) tags = tagBody.data.map((tag: Json) => String(tag.tag_name || "")).filter(Boolean);
      } catch (error) { if (error instanceof BiliRiskControlError) throw error; }
    }
    return { status: "ok", detail: { bvid: data.bvid || bvid, aid: Number(data.aid || 0), title: data.title || "", desc: data.desc || "", coverUrl: data.pic || "", pubdate: Number(data.pubdate || 0), durationSec: duration(data.duration), uploaderUid: String(data.owner?.mid ?? ""), uploaderName: data.owner?.name || "", views: Number(data.stat?.view || 0), like: Number(data.stat?.like || 0), coin: Number(data.stat?.coin || 0), favorite: Number(data.stat?.favorite || 0), pages: (data.pages || []).map((p: Json) => ({ page: p.page, part: p.part, durationSec: duration(p.duration) })), tags } };
  }
  async getReplyMain(aid: number, ps = 10): Promise<{ topReplies: BiliReplyItem[]; hotReplies: BiliReplyItem[] } | null> {
    const body = await this.request("/x/v2/reply/wbi/main", { type: 1, oid: aid, mode: 3, ps }, undefined, true, true);
    if (!body || body.code !== 0) return null;
    const data = this.data(body, "reply");
    const convert = (item: Json, isTop: boolean): BiliReplyItem => ({ rpid: String(item.rpid_str ?? item.rpid ?? ""), uid: String(item.mid ?? item.member?.mid ?? ""), uname: item.member?.uname || "", message: item.content?.message || "", like: Number(item.like || 0), isTop });
    const top = [...(data.top?.upper ? [data.top.upper] : []), ...(data.top_replies || [])];
    const unique = new Map<string, BiliReplyItem>();
    top.forEach(item => { const reply = convert(item, true); unique.set(reply.rpid, reply); });
    return { topReplies: [...unique.values()], hotReplies: (data.replies || []).map((item: Json) => convert(item, false)) };
  }
}
