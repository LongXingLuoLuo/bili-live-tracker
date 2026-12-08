import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { computeCoverFileName } from "../src/bili/covers.js";
import { createDatabase } from "../src/db/client.js";
import { getChannelByUid, listChannelsWithSummary } from "../src/db/repositories/channels.js";
import { getSessionByLiveId, queryChannelLives, toLiveSessionDto } from "../src/db/repositories/sessions.js";
import { importDanmakusDirectory, importDanmakusPayload } from "../src/importer/danmakus.js";

const uid = "2132180406";
const roomId = "25034104";
const liveId = "ef95de62-55e8-47b6-9a62-8161bd472fd2";
const startMs = Date.parse("2026-12-01T16:30:00.000Z");
const cover = "https://i0.hdslb.com/bfs/live/import.jpg";
const face = "https://i0.hdslb.com/bfs/face/import.png";
const channel = { uId: uid, roomId, uName: "Streamer", faceUrl: face.replace("https:", "http:") };
const live = {
  liveId, title: "Closing", area: "Chat", parentArea: "Entertainment",
  startDate: new Date(startMs).toISOString(), stopMs: startMs + 300_000,
  coverUrl: cover.replace("https:", "http:"), watchCount: 1200, maxOnlineCount: 239,
  versions: [
    { at: startMs + 90_000, live: { title: "Closing", area: "Chat", parentArea: "Entertainment" } },
    { at: startMs + 45_000, live: { title: "Opening", area: "Music", parentArea: "Entertainment" } },
    { at: startMs, live: { title: "Opening", area: "Music", parentArea: "Entertainment" } },
    { at: startMs + 60_000, live: { title: "Opening", area: "Talk", parentArea: "Entertainment" } },
  ],
};
const payload = { data: { channel, lives: [live] } };
const backup = process.env.DANMAKUS_TEST_BACKUP_DIR ?? "";

let appDb: ReturnType<typeof createDatabase>;
beforeEach(() => { appDb = createDatabase(":memory:"); });
afterEach(() => appDb.close());

describe("Danmakus import (SQLite)", () => {
  it("preserves native UUIDs and creation times, replaces mutable data on re-import and removes versions from raw JSON", () => {
    const firstStamp = "2026-12-02T00:00:00.000Z";
    const secondStamp = "2026-12-03T00:00:00.000Z";
    expect(importDanmakusPayload(appDb, payload, { nowIso: firstStamp })).toEqual({
      imported: 1, updated: 0, skipped: 0, coversCopied: 0, channelUid: uid,
    });
    const first = getSessionByLiveId(appDb.db, liveId)!;
    expect(first).toMatchObject({
      live_id: liveId, source: "danmakus", streamer_uid: uid, room_id: roomId,
      cover_url: cover, watch_count: 1200, peak_online: 239, start_ms: startMs,
      stop_ms: startMs + 300_000, duration_sec: 300, stream_date: "2026-12-02", start_time: "00:30",
      created_at: firstStamp, updated_at: firstStamp,
    });
    const { versions: _versions, ...expectedRaw } = live;
    expect(JSON.parse(first.raw_json!)).toEqual(expectedRaw);
    expect(toLiveSessionDto(first).titleHistory).toEqual([
      { title: "Opening", area: "Music", parentArea: "Entertainment", at: startMs },
      { title: "Opening", area: "Talk", parentArea: "Entertainment", at: startMs + 60_000 },
      { title: "Closing", area: "Chat", parentArea: "Entertainment", at: startMs + 90_000 },
    ]);

    const changed = { ...live, title: "Fixed title", watchCount: 1500 };
    expect(importDanmakusPayload(appDb, { data: { channel, lives: [changed] } }, { nowIso: secondStamp })).toEqual({
      imported: 0, updated: 1, skipped: 0, coversCopied: 0, channelUid: uid,
    });
    expect(appDb.db.prepare("SELECT live_id FROM live_sessions").all()).toEqual([{ live_id: liveId }]);
    expect(getSessionByLiveId(appDb.db, liveId)).toMatchObject({
      title: "Fixed title", watch_count: 1500, created_at: firstStamp, updated_at: secondStamp,
    });
    expect(getChannelByUid(appDb.db, uid)).toMatchObject({ created_at: firstStamp, updated_at: secondStamp });
  });

  it("copies zero files and serves HTTPS URLs with null local paths when copyCovers is omitted", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tracker-import-"));
    try {
      const source = path.join(dir, "backup");
      const coversTargetDir = path.join(dir, "target-covers");
      mkdirSync(path.join(source, "covers"), { recursive: true });
      writeFileSync(path.join(source, "channel-raw.json"), JSON.stringify(payload));
      for (const url of [face, cover]) {
        writeFileSync(path.join(source, "covers", computeCoverFileName(url)), "would be copied if opted in");
      }

      expect(importDanmakusDirectory(appDb, source, { coversTargetDir })).toMatchObject({ imported: 1, coversCopied: 0 });
      expect(existsSync(coversTargetDir)).toBe(false);
      expect(getSessionByLiveId(appDb.db, liveId)).toMatchObject({ cover_hash: null, cover_url: cover });
      expect(getChannelByUid(appDb.db, uid)).toMatchObject({ face_hash: null, face_url: face });
      expect(queryChannelLives(appDb.db, { uid })[0]).toMatchObject({ coverUrl: cover, localCoverPath: null });
      expect(listChannelsWithSummary(appDb.db)[0]).toMatchObject({ faceUrl: face, localFacePath: null });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("deduplicates only adjacent Danmakus versions and preserves a reverted title", () => {
    const versions = ["A", "A", "B", "B", "A"].map((title, index) => ({
      at: startMs + index * 1000,
      live: { title, area: "Music", parentArea: "Entertainment" },
    }));
    expect(importDanmakusPayload(appDb, { data: { channel, lives: [{ ...live, title: "A", versions }] } }))
      .toMatchObject({ imported: 1, skipped: 0 });
    const row = getSessionByLiveId(appDb.db, liveId)!;
    expect(toLiveSessionDto(row).titleHistory).toEqual([0, 2, 4].map(index => ({
      ...versions[index]!.live, at: versions[index]!.at,
    })));
  });

  it("skips invalid rows but accepts valid active and finished rows in the same input", () => {
    const summary = importDanmakusPayload(appDb, { items: [
      { ...live, streamerUid: uid },
      { ...live, liveId: "active", stopMs: null, streamerUid: uid },
      { ...live, liveId: "" },
      { ...live, liveId: "no-uid" },
      { ...live, liveId: "bad-start", streamerUid: uid, startDate: "not-a-date" },
      { ...live, liveId: "bad-stop", streamerUid: uid, stopMs: "not-a-date" },
      { ...live, liveId: "negative-duration", streamerUid: uid, stopMs: startMs - 1 },
      { ...live, liveId: "finished-without-stop", streamerUid: uid, stopMs: null, isFinish: true },
    ] });
    expect(summary).toEqual({ imported: 2, updated: 0, skipped: 6, coversCopied: 0, channelUid: null });
    expect(getSessionByLiveId(appDb.db, "active")).toMatchObject({ is_finish: 0, duration_sec: null });
  });

  it.skipIf(!existsSync(backup))("imports all 1,016 real backup rows, keeps 1,009 non-short sessions and is idempotent", () => {
    expect(importDanmakusDirectory(appDb, backup)).toEqual({
      imported: 1016, updated: 0, skipped: 0, coversCopied: 0, channelUid: uid,
    });
    expect(importDanmakusDirectory(appDb, backup)).toEqual({
      imported: 0, updated: 1016, skipped: 0, coversCopied: 0, channelUid: uid,
    });
    expect(appDb.db.prepare(`SELECT COUNT(*) AS total,
      COUNT(*) FILTER (WHERE is_finish = 1 AND duration_sec >= 300) AS non_short,
      COUNT(*) FILTER (WHERE json_type(raw_json, '$.versions') IS NOT NULL) AS has_versions,
      COUNT(cover_hash) AS local_covers
      FROM live_sessions WHERE streamer_uid = ?`).get(uid)).toEqual({
      total: 1016, non_short: 1009, has_versions: 0, local_covers: 0,
    });
    const items = queryChannelLives(appDb.db, { uid, includeShort: false, limit: 200 });
    expect(items).toHaveLength(200);
    expect(items.every(item => item.durationSec! >= 300 && item.localCoverPath === null)).toBe(true);
    const withCover = items.filter(item => item.coverUrl !== null);
    expect(withCover.length).toBeGreaterThan(0);
    expect(withCover.every(item => item.coverUrl!.startsWith("https://"))).toBe(true);
    expect(listChannelsWithSummary(appDb.db)[0]?.localFacePath).toBeNull();
  });
});
