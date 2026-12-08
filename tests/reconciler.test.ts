import { existsSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BilibiliClient, BiliRateLimitError, parseBilibiliLiveTime } from "../src/bili/client.js";
import { loadConfig } from "../src/config.js";
import { createDatabase } from "../src/db/client.js";
import { deleteChannel, getChannelByUid, listChannelsWithSummary, upsertChannel } from "../src/db/repositories/channels.js";
import { listSamplesByLiveId } from "../src/db/repositories/samples.js";
import { getSessionByLiveId } from "../src/db/repositories/sessions.js";
import { upsertSubscription } from "../src/db/repositories/webhooks.js";
import { reconcileRoomSnapshot } from "../src/tracker/reconciler.js";
import { TrackerScheduler } from "../src/tracker/scheduler.js";
import type { RoomSnapshot } from "../src/types.js";
import { WebhookDispatcher } from "../src/webhook/dispatcher.js";

const start = Date.parse("2026-12-01T10:00:00Z");
const firstSeen = start + 360_000;
const uid = "2132180406";
const room = "25034104";
const id = `bili:${room}:${start / 1000}`;
const cover = "https://i0.hdslb.com/bfs/live/cover.jpg";
const face = "https://i0.hdslb.com/bfs/face/avatar.jpg";
const snapshot: RoomSnapshot = {
  streamerUid: uid, roomId: room, liveStatus: 1, liveTimeMs: start,
  title: "Opening", area: "Music", parentArea: "Entertainment",
  coverUrl: cover.replace("https:", "http:"), online: 9, watched: 100,
};

let appDb: ReturnType<typeof createDatabase>;
beforeEach(() => { appDb = createDatabase(":memory:"); });
afterEach(() => { vi.unstubAllGlobals(); appDb.close(); });

function reconcile(nowMs = firstSeen, changes: Partial<RoomSnapshot> = {}) {
  return reconcileRoomSnapshot(appDb, { ...snapshot, ...changes }, { nowMs });
}

function seedChannel(id: string, roomId: string, enabled = true) {
  const stamp = new Date(start).toISOString();
  upsertChannel(appDb.db, {
    uid: id, room_id: roomId, uname: "", face_url: null, face_hash: null,
    enabled: Number(enabled), tags_json: "[]", meta_json: "{}", created_at: stamp, updated_at: stamp,
  });
}

describe("room snapshot reconciliation (SQLite)", () => {
  it("persists the deterministic live ID, initial title history and sample and emits live_start", () => {
    expect(reconcile()).toEqual({
      action: "created", liveId: id, sampleInserted: true,
      events: [{
        event: "live_start", eventMs: firstSeen, liveId: id, streamerUid: uid, roomId: room,
        title: "Opening", area: "Music", parentArea: "Entertainment", coverUrl: cover, startMs: start, stopMs: null,
      }],
    });
    const row = getSessionByLiveId(appDb.db, id)!;
    expect(row).toMatchObject({
      source: "bili_poll", start_ms: start, stop_ms: null, duration_sec: null,
      is_finish: 0, last_seen_ms: firstSeen, cover_url: cover, cover_hash: null,
      stream_date: "2026-12-01", start_time: "18:00",
    });
    expect(JSON.parse(row.title_history_json)).toEqual([{ title: "Opening", area: "Music", parentArea: "Entertainment", at: firstSeen }]);
    expect(listSamplesByLiveId(appDb.db, id)).toEqual([expect.objectContaining({
      live_id: id, sampled_at_ms: firstSeen, title: "Opening", area: "Music",
      parent_area: "Entertainment", online_count: 9, watched_count: 100,
    })]);
  });

  it.each([599_999, 600_000])("merges a reconnection after %i ms even if Bilibili reports a new start time", gap => {
    reconcile();
    const stopMs = firstSeen + 45_000;
    expect(reconcile(stopMs, { liveStatus: 0 }).action).toBe("finished");
    const nowMs = stopMs + gap;
    expect(reconcile(nowMs, { liveTimeMs: nowMs })).toEqual({
      action: "updated", liveId: id, sampleInserted: true,
      events: [expect.objectContaining({ event: "live_update", liveId: id, startMs: start, stopMs: null })],
    });
    expect(appDb.db.prepare("SELECT live_id FROM live_sessions").all()).toEqual([{ live_id: id }]);
    expect(getSessionByLiveId(appDb.db, id)).toMatchObject({
      is_finish: 0, start_ms: start, stop_ms: null, duration_sec: null, last_seen_ms: nowMs,
    });
  });

  it("starts a separate session when a new reported start falls outside the merge window", () => {
    reconcile();
    const stopMs = firstSeen + 45_000;
    reconcile(stopMs, { liveStatus: 0 });
    const newStart = stopMs + 600_001;
    const result = reconcile(newStart, { liveTimeMs: newStart });
    expect(result).toMatchObject({ action: "created", liveId: `bili:${room}:${Math.floor(newStart / 1000)}` });
    expect(result.liveId).not.toBe(id);
    expect(getSessionByLiveId(appDb.db, id)).toMatchObject({ is_finish: 1, stop_ms: stopMs });
  });

  it("ends the stale active session and opens the newly reported stream after a long outage", () => {
    const hour = 3_600_000;
    const lastSeen = start + hour;
    const startB = start + 7 * hour;
    const resumedAt = start + 8 * hour;
    const idB = `bili:${room}:${startB / 1000}`;
    reconcile(start);
    reconcile(lastSeen);
    expect(getSessionByLiveId(appDb.db, id)).toMatchObject({ is_finish: 0, last_seen_ms: lastSeen });

    expect(reconcile(resumedAt, { liveTimeMs: startB, title: "Stream B" })).toEqual({
      action: "created", liveId: idB, sampleInserted: true,
      events: [
        expect.objectContaining({ event: "live_end", liveId: id, startMs: start, stopMs: lastSeen, eventMs: resumedAt }),
        expect.objectContaining({ event: "live_start", liveId: idB, startMs: startB, stopMs: null, eventMs: resumedAt }),
      ],
    });
    expect(getSessionByLiveId(appDb.db, id)).toMatchObject({
      title: "Opening", is_finish: 1, start_ms: start, stop_ms: lastSeen, duration_sec: 3600,
    });
    expect(getSessionByLiveId(appDb.db, idB)).toMatchObject({
      title: "Stream B", is_finish: 0, start_ms: startB, stop_ms: null, last_seen_ms: resumedAt,
    });
  });

  it.each([
    { title: "New title" }, { area: "Gaming" }, { parentArea: "Games" },
  ])("appends history, samples immediately and emits live_update for %j", changes => {
    reconcile();
    const at = firstSeen + 45_000;
    const { title, area, parentArea } = { ...snapshot, ...changes };
    expect(reconcile(at, changes)).toMatchObject({
      action: "updated", liveId: id, sampleInserted: true,
      events: [expect.objectContaining({ event: "live_update", eventMs: at, title, area, parentArea, stopMs: null })],
    });
    expect(JSON.parse(getSessionByLiveId(appDb.db, id)!.title_history_json)).toEqual([
      { title: "Opening", area: "Music", parentArea: "Entertainment", at: firstSeen },
      { title, area, parentArea, at },
    ]);
    expect(listSamplesByLiveId(appDb.db, id)).toEqual([
      expect.objectContaining({ sampled_at_ms: firstSeen }),
      expect.objectContaining({ sampled_at_ms: at, title, area, parent_area: parentArea }),
    ]);
  });

  it("does not duplicate samples within 180 s but tracks peaks even on unsampled polls", () => {
    reconcile();
    expect(reconcile(firstSeen + 45_000, { online: 31, watched: 300 })).toMatchObject({ sampleInserted: false, events: [] });
    expect(reconcile(firstSeen + 179_999, { online: 10, watched: null })).toMatchObject({ sampleInserted: false, events: [] });
    expect(listSamplesByLiveId(appDb.db, id)).toHaveLength(1);
    expect(getSessionByLiveId(appDb.db, id)).toMatchObject({ peak_online: 31, peak_watched: 300, watch_count: 300 });
    expect(reconcile(firstSeen + 180_000, { online: 16, watched: 325 })).toMatchObject({ sampleInserted: true, events: [] });
    expect(listSamplesByLiveId(appDb.db, id)).toEqual([
      expect.objectContaining({ sampled_at_ms: firstSeen, online_count: 9, watched_count: 100 }),
      expect.objectContaining({ sampled_at_ms: firstSeen + 180_000, online_count: 16, watched_count: 325 }),
    ]);
    expect(getSessionByLiveId(appDb.db, id)).toMatchObject({ peak_online: 31, peak_watched: 325, watch_count: 325 });
  });

  it.each([
    [45_000, true], [300_000, true], [300_001, false], [3_600_000, false],
  ])("finishes after an offline observation gap of %i ms (uses now: %s)", (gap, useNow) => {
    reconcile();
    const lastSeen = firstSeen + 45_000;
    reconcile(lastSeen);
    const nowMs = lastSeen + gap;
    const stopMs = useNow ? nowMs : lastSeen;
    expect(reconcile(nowMs, { liveStatus: 0 })).toMatchObject({
      action: "finished", liveId: id, sampleInserted: false,
      events: [expect.objectContaining({ event: "live_end", eventMs: nowMs, stopMs, liveId: id })],
    });
    expect(getSessionByLiveId(appDb.db, id)).toMatchObject({
      is_finish: 1, stop_ms: stopMs, last_seen_ms: lastSeen, duration_sec: (stopMs - start) / 1000,
    });
    expect(reconcile(nowMs + 45_000, { liveStatus: 0 })).toEqual({ action: "none", events: [], sampleInserted: false });
  });
});

const batchPath = "/room/v1/Room/get_status_info_by_uids";
const detailPath = "/room/v1/Room/get_info";
const upstream = (data: unknown) => Response.json({ code: 0, data });
const batchData = {
  [uid]: {
    uid: Number(uid), room_id: Number(room), live_status: 1, title: "Opening", uname: "Streamer",
    cover_from_user: cover.replace("https:", "http:"), face: face.replace("https:", "http:"),
    live_time: start / 1000, online: 9, area_v2_name: "Music", area_v2_parent_name: "Entertainment",
  },
  "42": { uid: 42, room_id: 9001, live_status: 0, uname: "Offline" },
};
const detailData = { uid: Number(uid), room_id: Number(room), live_status: 1, title: "Opening", watched_show: { num: 130 } };

describe("Bilibili client and tracker scheduler", () => {
  it("chunks numeric UIDs into POST batches of 50 and drops duplicates and invalid IDs", async () => {
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const { uids } = JSON.parse(String(init?.body)) as { uids: number[] };
      return upstream(Object.fromEntries(uids.map(n => [n, { uid: n, room_id: n + 100, live_status: 0 }])));
    });
    const client = new BilibiliClient({ fetcher, batchDelayMs: 0 });
    const uids = Array.from({ length: 52 }, (_, i) => String(i + 1));
    const result = await client.fetchStatusByUids([...uids, "001", "bad", "9007199254740992"]);
    expect(result.size).toBe(52);
    expect(result.get("52")).toMatchObject({ uid: "52", roomId: "152", liveStatus: 0 });
    expect(fetcher.mock.calls.map(([url, init]) => [
      new URL(String(url)).pathname, init?.method, JSON.parse(String(init?.body)).uids,
    ])).toEqual([[batchPath, "POST", uids.slice(0, 50).map(Number)], [batchPath, "POST", [51, 52]]]);
    await expect(client.fetchStatusByUids([])).resolves.toEqual(new Map());
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("skips malformed batch entries without treating them as valid offline statuses", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => upstream({
      ...batchData,
      "43": { uid: 43, room_id: 9002, live_status: null },
      "44": { uid: 44, room_id: 9003, live_status: 99 },
      "45": { uid: 45, room_id: 9004 },
      "46": { uid: 46, live_status: 1 },
    }));
    const client = new BilibiliClient({ fetcher });
    const statuses = await client.fetchStatusByUids([uid, "42", "43", "44", "45", "46"]);
    expect([...statuses.keys()].sort()).toEqual([uid, "42"]);
    expect(statuses.get(uid)).toMatchObject({ roomId: room, liveStatus: 1 });
    expect(statuses.get("42")).toMatchObject({ roomId: "9001", liveStatus: 0 });
  });

  it("parses Shanghai wall time and rejects impossible dates and zero sentinels", () => {
    expect(parseBilibiliLiveTime("2026-12-01 18:00:00")).toBe(start);
    expect(parseBilibiliLiveTime(start / 1000)).toBe(start);
    for (const input of ["0000-00-00 00:00:00", "2026-02-30 18:00:00", 0, 1.5, null]) {
      expect(parseBilibiliLiveTime(input)).toBeNull();
    }
  });

  it("requests detail only for live rooms when needed and never downloads avatars/covers by default", async () => {
    seedChannel(uid, room);
    seedChannel("42", "9001");
    seedChannel("43", "9002", false);
    const target = mkdtempSync(path.join(tmpdir(), "tracker-poll-"));
    try {
      const config = loadConfig({ DATA_DIR: target });
      expect(config.downloadCovers).toBe(false);
      expect(loadConfig({ DOWNLOAD_COVERS: "false" }).downloadCovers).toBe(false);
      const cdnFetcher = vi.fn<typeof fetch>(async () => new Response("image"));
      vi.stubGlobal("fetch", cdnFetcher);
      let omitStart = false;
      const fetcher = vi.fn<typeof fetch>(async input => {
        const url = new URL(String(input));
        if (url.pathname === batchPath) return upstream(omitStart
          ? { ...batchData, [uid]: { ...batchData[uid], live_time: 0 } } : batchData);
        if (url.pathname === detailPath && url.searchParams.get("room_id") === room) {
          return upstream({ ...detailData, live_time: "2026-12-01 18:00:00" });
        }
        throw new Error(`Unexpected request: ${url}`);
      });
      const onEvents = vi.fn();
      let now = firstSeen;
      const scheduler = new TrackerScheduler({ appDb, config, biliClient: new BilibiliClient({ fetcher }), now: () => now, onEvents });
      expect(await scheduler.pollOnce()).toEqual({
        polledChannels: 2, errors: [], results: [
          { uid, roomId: room, liveStatus: 1, action: "created", liveId: id },
          { uid: "42", roomId: "9001", liveStatus: 0, action: "none" },
        ],
      });
      expect(fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([batchPath, detailPath]);
      expect(JSON.parse(String(fetcher.mock.calls[0]![1]?.body))).toEqual({ uids: [Number(uid), 42] });
      now += 179_999;
      expect((await scheduler.pollOnce()).errors).toEqual([]);
      expect(fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([batchPath, detailPath, batchPath]);
      now += 1;
      expect((await scheduler.pollOnce()).errors).toEqual([]);
      expect(listSamplesByLiveId(appDb.db, id).map(s => s.watched_count)).toEqual([130, 130]);
      omitStart = true;
      now += 1;
      expect((await scheduler.pollOnce()).errors).toEqual([]);
      expect(fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
        batchPath, detailPath, batchPath, batchPath, detailPath, batchPath, detailPath,
      ]);
      expect(onEvents).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ event: "live_start", coverUrl: cover })]);
      expect(listChannelsWithSummary(appDb.db)[0]).toMatchObject({
        uid, faceUrl: face, localFacePath: null, activeSession: { coverUrl: cover, localCoverPath: null, watchCount: 130 },
      });
      expect(cdnFetcher).not.toHaveBeenCalled();
      expect(existsSync(config.coversDir)).toBe(false);
    } finally { rmSync(target, { recursive: true, force: true }); }
  });

  it("classifies HTTP 412 and API -412, backs off after failures, and resets after success", async () => {
    seedChannel("42", "9001");
    const httpLimit = () => new Response(null, { status: 412 });
    const apiLimit = () => Response.json({ code: -412 });
    const fetcher = vi.fn<typeof fetch>()
      .mockImplementationOnce(async () => httpLimit())
      .mockImplementationOnce(async () => apiLimit())
      .mockImplementationOnce(async () => httpLimit())
      .mockImplementationOnce(async () => apiLimit())
      .mockImplementation(async () => upstream({ "42": batchData["42"] }));
    const biliClient = new BilibiliClient({ fetcher });
    const httpError = biliClient.fetchStatusByUids(["42"]);
    await expect(httpError).rejects.toBeInstanceOf(BiliRateLimitError);
    await expect(httpError).rejects.toMatchObject({ status: 412 });
    const apiError = biliClient.fetchStatusByUids(["42"]);
    await expect(apiError).rejects.toBeInstanceOf(BiliRateLimitError);
    await expect(apiError).rejects.toMatchObject({ status: 200, code: -412 });
    let now = firstSeen;
    const scheduler = new TrackerScheduler({ appDb, config: loadConfig({}), biliClient, now: () => now });
    expect((await scheduler.pollOnce()).errors).toEqual(["BiliRateLimitError: Bilibili HTTP 412"]);
    expect(scheduler.getStatus()).toMatchObject({ consecutiveFailures: 1, currentIntervalMs: 90_000, lastSuccessAt: null });
    now += 90_000;
    expect((await scheduler.pollOnce()).errors).toEqual(["BiliRateLimitError: Bilibili rate limited request"]);
    expect(scheduler.getStatus()).toMatchObject({ consecutiveFailures: 2, currentIntervalMs: 180_000, lastSuccessAt: null });
    now += 180_000;
    expect((await scheduler.pollOnce()).errors).toEqual([]);
    expect(scheduler.getStatus()).toEqual({
      consecutiveFailures: 0, currentIntervalMs: 45_000,
      lastPollAt: new Date(now).toISOString(), lastSuccessAt: new Date(now).toISOString(),
    });
  });

  it.each([
    { reason: "HTTP 412", response: () => new Response(null, { status: 412 }), error: "BiliRateLimitError: Bilibili HTTP 412" },
    { reason: "business code -400", response: () => Response.json({ code: -400 }), error: "BiliApiError: Bilibili API code -400" },
  ])("stops further detail calls after $reason but reconciles the batch snapshots", async ({ response, error }) => {
    seedChannel(uid, room);
    seedChannel("42", "9001");
    const fetcher = vi.fn<typeof fetch>()
      .mockImplementationOnce(async () => upstream({
        ...batchData, "42": { ...batchData["42"], live_status: 1, live_time: start / 1000 },
      }))
      .mockImplementation(async () => response());
    const scheduler = new TrackerScheduler({
      appDb, config: loadConfig({}), biliClient: new BilibiliClient({ fetcher }), now: () => firstSeen,
    });
    const result = await scheduler.pollOnce();
    expect(result.results.map(item => item.action)).toEqual(["created", "created"]);
    expect(result.errors).toEqual([`Room ${room}: ${error}`]);
    expect(fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([batchPath, detailPath]);
    expect(scheduler.getStatus()).toMatchObject({ currentIntervalMs: 90_000, consecutiveFailures: 1 });
  });

  it("rolls back the session, sample and outbox if onEvents throws, without invoking onAfterCommit", async () => {
    seedChannel(uid, room);
    const stamp = new Date(firstSeen).toISOString();
    upsertSubscription(appDb.db, {
      id: "primary", name: "Primary", streamer_uid: uid, url: "https://example.test/ingest",
      auth_token: null, format: "generic", events_json: '["live_start"]',
      enabled: 1, created_at: stamp, updated_at: stamp,
    });
    const fetcher = vi.fn<typeof fetch>(async url => upstream(
      new URL(String(url)).pathname === batchPath ? batchData : detailData,
    ));
    const dispatcher = new WebhookDispatcher({ appDb, now: () => firstSeen });
    const enqueue = vi.spyOn(dispatcher, "dispatch");
    const onAfterCommit = vi.fn();
    const scheduler = new TrackerScheduler({
      appDb, config: loadConfig({}), biliClient: new BilibiliClient({ fetcher }), now: () => firstSeen,
      onEvents: events => {
        dispatcher.dispatch(events);
        throw new Error("outbox enqueue failed");
      },
      onAfterCommit,
    });

    expect(await scheduler.pollOnce()).toEqual({
      polledChannels: 1, results: [], errors: [`Channel ${uid}: Error: outbox enqueue failed`],
    });
    expect(enqueue).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ event: "live_start", liveId: id })]);
    expect(enqueue).toHaveReturnedWith(1);
    expect(getSessionByLiveId(appDb.db, id)).toBeUndefined();
    expect(listSamplesByLiveId(appDb.db, id)).toEqual([]);
    expect(appDb.db.prepare("SELECT id FROM webhook_deliveries").all()).toEqual([]);
    expect(onAfterCommit).not.toHaveBeenCalled();
  });

  it("does not recreate or reconcile a channel deleted while the batch request is in flight", async () => {
    seedChannel(uid, room);
    let releaseBatch!: (response: Response) => void;
    const pendingBatch = new Promise<Response>(resolve => { releaseBatch = resolve; });
    const fetcher = vi.fn<typeof fetch>(input => new URL(String(input)).pathname === batchPath
      ? pendingBatch : Promise.resolve(upstream(detailData)));
    const onEvents = vi.fn();
    const scheduler = new TrackerScheduler({
      appDb, config: loadConfig({}), biliClient: new BilibiliClient({ fetcher }), now: () => firstSeen, onEvents,
    });

    const poll = scheduler.pollOnce();
    const requestStarted = fetcher.mock.calls.length;
    const deleted = deleteChannel(appDb.db, uid);
    releaseBatch(upstream(batchData));
    const summary = await poll;

    expect(requestStarted).toBe(1);
    expect(deleted).toBe(1);
    expect(summary).toEqual({ polledChannels: 1, results: [], errors: [] });
    expect(getChannelByUid(appDb.db, uid)).toBeUndefined();
    expect(appDb.db.prepare("SELECT live_id FROM live_sessions WHERE streamer_uid = ?").all(uid)).toEqual([]);
    expect(onEvents).not.toHaveBeenCalled();
  });
});
