import type { AppDatabase } from "../db/client.js";
import { findActiveSessionsByUid, findLatestFinishedSessionByUid, getSessionByLiveId, insertSession, updateSession, type LiveSessionRow } from "../db/repositories/sessions.js";
import { getLatestSampleAtMs, insertSample } from "../db/repositories/samples.js";
import type { RoomSnapshot, TrackerWebhookEvent } from "../types.js";
import { formatShanghaiParts, normalizeHttpsUrl, parseTitleHistory } from "../utils/time.js";

export interface ReconcileOptions { nowMs?: number; mergeWindowMs?: number; offlineGraceMs?: number; sampleIntervalMs?: number }
export interface ReconcileResult { action: "created" | "updated" | "finished" | "none"; liveId?: string; events: TrackerWebhookEvent[]; sampleInserted: boolean }
const maxNullable = (a: number | null, b: number | null): number | null => a === null ? b : b === null ? a : Math.max(a, b);
function event(row: LiveSessionRow, kind: TrackerWebhookEvent["event"], now: number): TrackerWebhookEvent {
  return { event: kind, eventMs: now, liveId: row.live_id, streamerUid: row.streamer_uid, roomId: row.room_id, title: row.title, area: row.area, parentArea: row.parent_area, coverUrl: row.cover_url, startMs: row.start_ms, stopMs: row.stop_ms };
}
export function reconcileRoomSnapshot(appDb: AppDatabase, snapshot: RoomSnapshot, options: ReconcileOptions = {}): ReconcileResult {
  return appDb.transaction(() => {
    const db = appDb.db, now = options.nowMs ?? Date.now(), stamp = new Date(now).toISOString();
    if (snapshot.liveStatus !== 1) {
      const rows = findActiveSessionsByUid(db, snapshot.streamerUid);
      const events = rows.map(row => {
        const stop = row.last_seen_ms !== null && now - row.last_seen_ms <= (options.offlineGraceMs ?? 300000) ? Math.max(now, row.start_ms) : Math.max(row.last_seen_ms ?? now, row.start_ms);
        updateSession(db, row.live_id, { is_finish: 1, stop_ms: stop, duration_sec: Math.max(0, Math.round((stop - row.start_ms) / 1000)), updated_at: stamp });
        return event({ ...row, stop_ms: stop }, "live_end", now);
      });
      return rows.length ? { action: "finished", liveId: rows[0]!.live_id, events, sampleInserted: false } : { action: "none", events: [], sampleInserted: false };
    }
    const start = snapshot.liveTimeMs ?? now, candidate = `bili:${snapshot.roomId}:${Math.floor(start / 1000)}`;
    const events: TrackerWebhookEvent[] = [];
    let row = getSessionByLiveId(db, candidate);
    const active = row ? undefined : findActiveSessionsByUid(db, snapshot.streamerUid)[0];
    let separated = false;
    if (active) {
      if (snapshot.liveTimeMs !== null && active.last_seen_ms !== null && snapshot.liveTimeMs > active.last_seen_ms && snapshot.liveTimeMs - active.last_seen_ms > (options.mergeWindowMs ?? 600000)) {
        const stop = Math.max(active.last_seen_ms, active.start_ms);
        updateSession(db, active.live_id, { is_finish: 1, stop_ms: stop, duration_sec: Math.max(0, Math.round((stop - active.start_ms) / 1000)), updated_at: stamp });
        events.push(event({ ...active, stop_ms: stop }, "live_end", now));
        separated = true;
      } else row = active;
    }
    if (!row && !separated) {
      const finished = findLatestFinishedSessionByUid(db, snapshot.streamerUid);
      if (finished?.stop_ms !== null && finished?.stop_ms !== undefined && now >= finished.stop_ms && now - finished.stop_ms <= (options.mergeWindowMs ?? 600000)) row = finished;
    }
    if (!row) {
      const parts = formatShanghaiParts(start);
      row = { live_id: candidate, source: snapshot.source ?? "bili_poll", streamer_uid: snapshot.streamerUid, room_id: snapshot.roomId, title: snapshot.title, title_history_json: JSON.stringify([{ title: snapshot.title, area: snapshot.area, parentArea: snapshot.parentArea, at: now }]), parent_area: snapshot.parentArea, area: snapshot.area, cover_url: normalizeHttpsUrl(snapshot.coverUrl), cover_hash: null, start_ms: start, stop_ms: null, last_seen_ms: now, duration_sec: null, stream_date: parts.streamDate, start_time: parts.startTime, is_finish: 0, peak_online: snapshot.online, peak_watched: snapshot.watched, danmakus_count: null, total_income: null, watch_count: snapshot.watched, raw_json: null, created_at: stamp, updated_at: stamp };
      insertSession(db, row);
      insertSample(db, { live_id: row.live_id, sampled_at_ms: now, title: row.title, area: row.area, parent_area: row.parent_area, online_count: snapshot.online, watched_count: snapshot.watched });
      return { action: "created", liveId: row.live_id, events: [...events, event(row, "live_start", now)], sampleInserted: true };
    }
    const wasFinished = row.is_finish === 1;
    const title = snapshot.title || row.title, area = snapshot.area ?? row.area, parent = snapshot.parentArea ?? row.parent_area;
    const cover = normalizeHttpsUrl(snapshot.coverUrl) ?? row.cover_url;
    const history = parseTitleHistory(row.title_history_json), last = history.at(-1);
    const changed = !last || last.title !== title || (last.area ?? null) !== area || (last.parentArea ?? null) !== parent;
    if (changed) history.push({ title, area, parentArea: parent, at: now });
    const peakWatched = maxNullable(row.peak_watched, snapshot.watched);
    const changes: Partial<LiveSessionRow> = { title, area, parent_area: parent, cover_url: cover, cover_hash: cover === row.cover_url ? row.cover_hash : null, title_history_json: JSON.stringify(history), peak_online: maxNullable(row.peak_online, snapshot.online), peak_watched: peakWatched, watch_count: peakWatched ?? row.watch_count, last_seen_ms: now, is_finish: 0, stop_ms: null, duration_sec: null, updated_at: stamp };
    updateSession(db, row.live_id, changes); row = { ...row, ...changes };
    const latest = getLatestSampleAtMs(db, row.live_id);
    const sampleInserted = changed || wasFinished || latest === null || now - latest >= (options.sampleIntervalMs ?? 180000);
    if (sampleInserted) insertSample(db, { live_id: row.live_id, sampled_at_ms: now, title, area, parent_area: parent, online_count: snapshot.online, watched_count: snapshot.watched });
    return { action: "updated", liveId: row.live_id, events: changed || wasFinished ? [event(row, "live_update", now)] : [], sampleInserted };
  });
}
