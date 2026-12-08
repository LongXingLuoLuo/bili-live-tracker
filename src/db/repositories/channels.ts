import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { toLiveSessionDto, type LiveSessionRow } from "./sessions.js";
import type { LiveSessionDto } from "../../types.js";

export interface ChannelRow {
  uid: string; room_id: string; uname: string; face_url: string | null; face_hash: string | null;
  enabled: number; tags_json: string; meta_json: string; created_at: string; updated_at: string;
}
export interface ChannelDto {
  uid: string; roomId: string; uname: string; faceUrl: string | null; localFacePath: string | null;
  enabled: boolean; tags: string[]; isLiving: boolean; activeSession: LiveSessionDto | null;
  statsSummary: { totalSessions: number; totalDurationSec: number; lastStreamDate: string | null };
}
const cols = ["uid", "room_id", "uname", "face_url", "face_hash", "enabled", "tags_json", "meta_json", "created_at", "updated_at"] as const;
export function upsertChannel(db: DatabaseSync, row: ChannelRow): void {
  db.prepare(`INSERT INTO channels (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")}) ON CONFLICT(uid) DO UPDATE SET ${cols.filter(k => k !== "uid" && k !== "created_at").map(k => `${k}=excluded.${k}`).join(",")}`).run(...cols.map(k => row[k]));
}
export function updateChannel(db: DatabaseSync, uid: string, changes: Partial<Omit<ChannelRow, "uid">>): void {
  const keys = cols.filter((k): k is Exclude<typeof k, "uid"> => k !== "uid").filter(k => Object.hasOwn(changes, k) && changes[k] !== undefined);
  if (keys.length) db.prepare(`UPDATE channels SET ${keys.map(k => `${k}=?`).join(",")} WHERE uid=?`).run(...keys.map(k => changes[k] as SQLInputValue), uid);
}
export function getChannelByUid(db: DatabaseSync, uid: string): ChannelRow | undefined {
  return db.prepare("SELECT * FROM channels WHERE uid=?").get(uid) as unknown as ChannelRow | undefined;
}
export function getChannelByRoomId(db: DatabaseSync, roomId: string): ChannelRow | undefined {
  return db.prepare("SELECT * FROM channels WHERE room_id=?").get(roomId) as unknown as ChannelRow | undefined;
}
export function listChannels(db: DatabaseSync): ChannelRow[] { return db.prepare("SELECT * FROM channels ORDER BY uid").all() as unknown as ChannelRow[]; }
export function listEnabledChannels(db: DatabaseSync): ChannelRow[] { return db.prepare("SELECT * FROM channels WHERE enabled=1 ORDER BY uid").all() as unknown as ChannelRow[]; }
export function countEnabledChannels(db: DatabaseSync): number { return (db.prepare("SELECT COUNT(*) AS n FROM channels WHERE enabled=1").get() as { n: number }).n; }
export function deleteChannel(db: DatabaseSync, uid: string): number { return Number(db.prepare("DELETE FROM channels WHERE uid=?").run(uid).changes); }
export function listChannelsWithSummary(db: DatabaseSync): ChannelDto[] {
  const active = db.prepare("SELECT * FROM live_sessions WHERE streamer_uid=? AND is_finish=0 ORDER BY start_ms DESC LIMIT 1");
  const stats = db.prepare("SELECT COUNT(*) AS totalSessions, COALESCE(SUM(duration_sec),0) AS totalDurationSec, MAX(stream_date) AS lastStreamDate FROM live_sessions WHERE streamer_uid=? AND is_finish=1 AND duration_sec>=300");
  return listChannels(db).map(row => {
    let tags: string[] = [];
    try { const parsed: unknown = JSON.parse(row.tags_json); if (Array.isArray(parsed)) tags = parsed.filter((v): v is string => typeof v === "string"); } catch { /* invalid stored JSON */ }
    const session = active.get(row.uid) as unknown as LiveSessionRow | undefined;
    return { uid: row.uid, roomId: row.room_id, uname: row.uname, faceUrl: row.face_url,
      localFacePath: row.face_hash ? `/covers/${row.face_hash}` : null, enabled: row.enabled === 1, tags,
      isLiving: !!session, activeSession: session ? toLiveSessionDto(session) : null,
      statsSummary: stats.get(row.uid) as unknown as ChannelDto["statsSummary"] };
  });
}
