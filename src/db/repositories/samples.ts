import type { DatabaseSync } from "node:sqlite";
export interface SessionSampleRow {
  id: number; live_id: string; sampled_at_ms: number; title: string; parent_area: string | null;
  area: string | null; online_count: number | null; watched_count: number | null;
}
export function insertSample(db: DatabaseSync, row: Omit<SessionSampleRow, "id">): number {
  return Number(db.prepare("INSERT INTO session_samples (live_id,sampled_at_ms,title,parent_area,area,online_count,watched_count) VALUES (?,?,?,?,?,?,?)").run(row.live_id,row.sampled_at_ms,row.title,row.parent_area,row.area,row.online_count,row.watched_count).lastInsertRowid);
}
export function getLatestSampleAtMs(db: DatabaseSync, liveId: string): number | null {
  return (db.prepare("SELECT MAX(sampled_at_ms) AS value FROM session_samples WHERE live_id=?").get(liveId) as { value: number | null }).value;
}
export function listSamplesByLiveId(db: DatabaseSync, liveId: string): SessionSampleRow[] {
  return db.prepare("SELECT * FROM session_samples WHERE live_id=? ORDER BY sampled_at_ms ASC, id ASC").all(liveId) as unknown as SessionSampleRow[];
}
