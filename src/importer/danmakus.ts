import { createHash } from "node:crypto";
import { constants, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { AppDatabase } from "../db/client.js";
import { getChannelByUid, upsertChannel } from "../db/repositories/channels.js";
import { upsertSession } from "../db/repositories/sessions.js";
import type { ImportSummary, SessionSource, TitleHistoryEntry } from "../types.js";
import { formatShanghaiParts, normalizeHttpsUrl } from "../utils/time.js";

type Obj = Record<string, unknown>;
type ImportOptions = { streamerUid?: string; coversSourceDir?: string; coversTargetDir?: string; copyCovers?: boolean; maxItems?: number; nowIso?: string };
const obj = (value: unknown): Obj => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Obj : {};
const str = (value: unknown): string | null => typeof value === "string" && value.trim() ? value.trim() : typeof value === "number" && Number.isFinite(value) ? String(value) : null;
const text = (value: unknown): string | null => typeof value === "string" ? value : null;
const num = (value: unknown): number | null => {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return null;
  const n = Number(value); return Number.isFinite(n) ? n : null;
};
const timestamp = (value: unknown): number | null => {
  const n = num(value);
  if (n !== null) return Math.abs(n) <= 8.64e15 ? n : null;
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value); return Number.isFinite(parsed) ? parsed : null;
};
const extensions = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif"]);

function coverHash(url: string | null, options: ImportOptions): string | null {
  if (!url || options.copyCovers !== true || !options.coversSourceDir || !options.coversTargetDir) return null;
  const ext = path.extname(new URL(url).pathname).toLowerCase();
  if (!extensions.has(ext)) return null;
  const name = createHash("sha256").update(url).digest("hex").slice(0, 16) + ext;
  return existsSync(path.join(options.coversTargetDir, name)) ? name : null;
}
function history(item: Obj, start: number, title: string, area: string | null, parentArea: string | null): TitleHistoryEntry[] {
  const fallback = [{ title, area, parentArea, at: start }];
  if (Array.isArray(item.titleHistory)) {
    return item.titleHistory.flatMap(value => {
      const entry = obj(value); const at = timestamp(entry.at);
      return typeof entry.title === "string" && at !== null
        ? [{ title: entry.title, area: text(entry.area), parentArea: text(entry.parentArea), at }] : [];
    });
  }
  if (!Array.isArray(item.versions)) return fallback;
  const entries = item.versions.flatMap(value => {
    const version = obj(value); const live = version.live ? obj(version.live) : version;
    const at = timestamp(version.at ?? version.startMs ?? version.startDate ?? live.at ?? live.startMs ?? live.startDate) ?? start;
    return [{ title: text(live.title) ?? "", area: text(live.area), parentArea: text(live.parentArea), at }];
  }).sort((a, b) => a.at - b.at);
  const distinct = entries.filter((entry, index) => {
    const prev = entries[index - 1];
    return !prev || entry.title !== prev.title || entry.area !== prev.area || entry.parentArea !== prev.parentArea;
  });
  return distinct.length ? distinct : fallback;
}

export function importDanmakusPayload(appDb: AppDatabase, payload: unknown, options: ImportOptions = {}): ImportSummary {
  const root = obj(payload);
  const data = root.data && typeof root.data === "object" ? obj(root.data) : root;
  const channel = obj(data.channel);
  const list = Array.isArray(payload) ? payload : Array.isArray(data.lives) ? data.lives : Array.isArray(data.items) ? data.items : [];
  if (options.maxItems !== undefined && list.length > options.maxItems) throw new Error(`Exceeded max import limit ${options.maxItems}`);
  const summary: ImportSummary = { imported: 0, updated: 0, skipped: 0, coversCopied: 0, channelUid: null };
  if (options.copyCovers === true && options.coversSourceDir && options.coversTargetDir && existsSync(options.coversSourceDir)) {
    mkdirSync(options.coversTargetDir, { recursive: true });
    for (const entry of readdirSync(options.coversSourceDir, { withFileTypes: true })) {
      if (!entry.isFile() || !extensions.has(path.extname(entry.name).toLowerCase())) continue;
      try {
        copyFileSync(path.join(options.coversSourceDir, entry.name), path.join(options.coversTargetDir, entry.name), constants.COPYFILE_EXCL);
        summary.coversCopied++;
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
  }
  const nowIso = options.nowIso ?? new Date().toISOString();
  return appDb.transaction(() => {
    const db = appDb.db;
    const uid = str(channel.uId); const room = str(channel.roomId);
    if (uid && room) {
      const old = getChannelByUid(db, uid);
      const faceUrl = normalizeHttpsUrl(channel.faceUrl);
      upsertChannel(db, { uid, room_id: room, uname: text(channel.uName) ?? text(channel.uname) ?? old?.uname ?? "",
        face_url: faceUrl, face_hash: coverHash(faceUrl, options), enabled: old?.enabled ?? 1,
        tags_json: old?.tags_json ?? JSON.stringify(Array.isArray(channel.tags) ? channel.tags : []),
        meta_json: JSON.stringify({ ...channel, ...(data.fansHistory !== undefined ? { fansHistory: data.fansHistory } : {}) }),
        created_at: old?.created_at ?? nowIso, updated_at: nowIso });
      summary.channelUid = uid;
    }
    for (const value of list) {
      const item = obj(value);
      const liveId = typeof item.liveId === "string" ? item.liveId.trim() : "";
      const streamerUid = str(item.streamerUid ?? options.streamerUid ?? data.streamerUid ?? channel.uId);
      const start = timestamp(item.startMs ?? item.startDate);
      const stopValue = item.stopMs ?? item.stopDate;
      const stop = stopValue == null ? null : timestamp(stopValue);
      const finished = item.isFinish === true || item.isFinish === 1 || (item.isFinish === undefined && stop !== null);
      if (!liveId || !streamerUid || start === null || (stopValue != null && stop === null) || (stop !== null && stop < start) || (finished && stop === null)) {
        summary.skipped++; continue;
      }
      const title = text(item.title) ?? ""; const area = text(item.area); const parentArea = text(item.parentArea);
      const coverUrl = normalizeHttpsUrl(item.coverUrl);
      const source: SessionSource = item.source === "bili_poll" || item.source === "manual" || item.source === "danmakus" ? item.source : "danmakus";
      const { versions: _ignored, ...compactRaw } = item;
      const parts = formatShanghaiParts(start);
      const result = upsertSession(db, { live_id: liveId, source, streamer_uid: streamerUid, room_id: str(item.roomId ?? channel.roomId),
        title, title_history_json: JSON.stringify(history(item, start, title, area, parentArea)), parent_area: parentArea, area,
        cover_url: coverUrl, cover_hash: coverHash(coverUrl, options), start_ms: start, stop_ms: stop, last_seen_ms: stop ?? start,
        duration_sec: finished && stop !== null ? Math.max(0, Math.round((stop - start) / 1000)) : null,
        stream_date: parts.streamDate, start_time: parts.startTime, is_finish: finished ? 1 : 0,
        peak_online: num(item.peakOnline ?? item.maxOnlineCount), peak_watched: num(item.peakWatched),
        danmakus_count: num(item.danmakusCount), total_income: num(item.totalIncome), watch_count: num(item.watchCount),
        raw_json: JSON.stringify(compactRaw), created_at: nowIso, updated_at: nowIso });
      summary[result]++;
    }
    return summary;
  });
}

export function importDanmakusDirectory(appDb: AppDatabase, dirPath: string, options: { coversTargetDir?: string; copyCovers?: boolean } = {}): ImportSummary {
  const payload: unknown = JSON.parse(readFileSync(path.join(dirPath, "channel-raw.json"), "utf8"));
  return importDanmakusPayload(appDb, payload, { ...options, coversSourceDir: path.join(dirPath, "covers") });
}
