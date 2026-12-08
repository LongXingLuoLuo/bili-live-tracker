import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { LiveSessionDto, SessionSource } from "../../types.js";
import { parseTitleHistory } from "../../utils/time.js";

export interface LiveSessionRow {
  live_id: string; source: SessionSource; streamer_uid: string; room_id: string | null;
  title: string; title_history_json: string; parent_area: string | null; area: string | null;
  cover_url: string | null; cover_hash: string | null; start_ms: number; stop_ms: number | null;
  last_seen_ms: number | null; duration_sec: number | null; stream_date: string; start_time: string;
  is_finish: number; peak_online: number | null; peak_watched: number | null;
  danmakus_count: number | null; total_income: number | null; watch_count: number | null;
  raw_json: string | null; created_at: string; updated_at: string;
}
const columns = ["live_id", "source", "streamer_uid", "room_id", "title", "title_history_json", "parent_area", "area", "cover_url", "cover_hash", "start_ms", "stop_ms", "last_seen_ms", "duration_sec", "stream_date", "start_time", "is_finish", "peak_online", "peak_watched", "danmakus_count", "total_income", "watch_count", "raw_json", "created_at", "updated_at"] as const;
export function toLiveSessionDto(row: LiveSessionRow): LiveSessionDto {
  return { liveId: row.live_id, streamerUid: row.streamer_uid, roomId: row.room_id, title: row.title,
    streamDate: row.stream_date, startTime: row.start_time, durationSec: row.duration_sec,
    startMs: row.start_ms, stopMs: row.stop_ms, existingStreamId: null, source: row.source,
    parentArea: row.parent_area, area: row.area, coverUrl: row.cover_url,
    localCoverPath: row.cover_hash ? `/covers/${row.cover_hash}` : null, peakOnline: row.peak_online,
    watchCount: row.watch_count, titleHistory: parseTitleHistory(row.title_history_json) };
}
export function getSessionByLiveId(db: DatabaseSync, id: string): LiveSessionRow | undefined {
  return db.prepare("SELECT * FROM live_sessions WHERE live_id = ?").get(id) as unknown as LiveSessionRow | undefined;
}
export function getSessionByUidAndLiveId(db: DatabaseSync, uid: string, id: string): LiveSessionRow | undefined {
  return db.prepare("SELECT * FROM live_sessions WHERE streamer_uid = ? AND live_id = ?").get(uid, id) as unknown as LiveSessionRow | undefined;
}
export function findActiveSessionsByUid(db: DatabaseSync, uid: string): LiveSessionRow[] {
  return db.prepare("SELECT * FROM live_sessions WHERE streamer_uid = ? AND is_finish = 0 ORDER BY start_ms DESC").all(uid) as unknown as LiveSessionRow[];
}
export function findLatestFinishedSessionByUid(db: DatabaseSync, uid: string): LiveSessionRow | undefined {
  return db.prepare("SELECT * FROM live_sessions WHERE streamer_uid = ? AND is_finish = 1 AND stop_ms IS NOT NULL ORDER BY stop_ms DESC LIMIT 1").get(uid) as unknown as LiveSessionRow | undefined;
}
export function countActiveSessions(db: DatabaseSync): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM live_sessions WHERE is_finish = 0").get() as { n: number }).n;
}
export function insertSession(db: DatabaseSync, row: LiveSessionRow): void {
  db.prepare(`INSERT INTO live_sessions (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`).run(...columns.map(k => row[k]));
}
export function updateSession(db: DatabaseSync, id: string, changes: Partial<Omit<LiveSessionRow, "live_id">>): void {
  const keys = columns.filter((k): k is Exclude<typeof k, "live_id"> => k !== "live_id").filter(k => Object.hasOwn(changes, k) && changes[k] !== undefined);
  if (!keys.length) return;
  db.prepare(`UPDATE live_sessions SET ${keys.map(k => `${k} = ?`).join(",")} WHERE live_id = ?`).run(...keys.map(k => changes[k] as SQLInputValue), id);
}
export function upsertSession(db: DatabaseSync, row: LiveSessionRow): "imported" | "updated" {
  const exists = !!getSessionByLiveId(db, row.live_id);
  db.prepare(`INSERT INTO live_sessions (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})
    ON CONFLICT(live_id) DO UPDATE SET ${columns.filter(k => k !== "live_id" && k !== "created_at").map(k => `${k} = excluded.${k}`).join(",")}`).run(...columns.map(k => row[k]));
  return exists ? "updated" : "imported";
}
export interface QueryChannelLivesParams { uid: string; date?: string; q?: string; includeShort?: boolean; includeActive?: boolean; limit?: number }
export function queryChannelLives(db: DatabaseSync, params: QueryChannelLivesParams): LiveSessionDto[] {
  const where = ["streamer_uid = ?"]; const values: SQLInputValue[] = [params.uid];
  if (!params.includeActive) where.push("is_finish = 1");
  if (!params.includeShort) where.push("(is_finish = 0 OR duration_sec >= 300)");
  if (params.date) {
    const ms = Date.parse(`${params.date}T00:00:00Z`);
    if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== params.date) throw new RangeError("Invalid date");
    where.push("stream_date BETWEEN ? AND ?");
    values.push(new Date(ms - 86400000).toISOString().slice(0, 10), new Date(ms + 86400000).toISOString().slice(0, 10));
  }
  const order = params.date ? "CASE WHEN stream_date = ? THEN 0 ELSE 1 END, start_ms DESC" : "start_ms DESC";
  if (params.date) values.push(params.date);
  const limit = Number.isFinite(params.limit) ? Math.min(200, Math.max(1, Math.trunc(params.limit!))) : 50;
  if (params.q) {
    const needle = params.q.toLowerCase();
    const rows = db.prepare(`SELECT * FROM live_sessions WHERE ${where.join(" AND ")} ORDER BY ${order}`).all(...values) as unknown as LiveSessionRow[];
    return rows.filter(row => row.title.toLowerCase().includes(needle) ||
      row.stream_date.toLowerCase().includes(needle) ||
      parseTitleHistory(row.title_history_json).some(h => h.title.toLowerCase().includes(needle)))
      .slice(0, limit).map(toLiveSessionDto);
  }
  values.push(limit);
  return (db.prepare(`SELECT * FROM live_sessions WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT ?`).all(...values) as unknown as LiveSessionRow[]).map(toLiveSessionDto);
}
export function deleteSessionsByUid(db: DatabaseSync, uid: string): number {
  return Number(db.prepare("DELETE FROM live_sessions WHERE streamer_uid = ?").run(uid).changes);
}
