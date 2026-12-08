import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/api/app.js";
import { loadConfig } from "../src/config.js";
import { createDatabase } from "../src/db/client.js";
import { getDeliveryById, markDeliveryDead, markDeliveryRetry, markDeliverySucceeded } from "../src/db/repositories/webhooks.js";
import { getSessionByLiveId } from "../src/db/repositories/sessions.js";
import { importDanmakusPayload } from "../src/importer/danmakus.js";
import { reconcileRoomSnapshot } from "../src/tracker/reconciler.js";
import type { RoomSnapshot } from "../src/types.js";
import { WebhookDispatcher } from "../src/webhook/dispatcher.js";

const uid = "2132180406";
const roomId = "25034104";
const coverUrl = "https://i0.hdslb.com/bfs/live/api.jpg";
const faceUrl = "https://i0.hdslb.com/bfs/face/api.jpg";
const adminToken = "test-admin-key";
const publicKey = "test-public-key";
const channelsPath = "/api/v1/channels";
const livesPath = `${channelsPath}/${uid}/lives`;
const adminPath = "/api/v1/admin";
const now = Date.parse("2026-12-02T12:00:00Z");
const exact = Date.parse("2026-12-01T12:00:00Z");
const day = 86_400_000;
const poller = { lastPollAt: null, lastSuccessAt: null, consecutiveFailures: 0, currentIntervalMs: 45_000 };
const sample = { title: "Opening", area: "Music", parentArea: "Entertainment", online: 11, watched: 120 };

let appDb: ReturnType<typeof createDatabase>;
let temp: string;
let fixture: ReturnType<typeof createFixture>;

function createFixture(protectedApi = false) {
  const config = loadConfig({ DATA_DIR: temp, ADMIN_API_TOKEN: adminToken, PUBLIC_API_KEY: protectedApi ? publicKey : "" });
  const triggerPoll = vi.fn(async (target?: string) => ({
    polledChannels: 1, results: [{ uid: target ?? uid, roomId, liveStatus: 0, action: "none" }], errors: [],
  }));
  const resolveChannelByUid = vi.fn(async (target: string) => target === uid ? { roomId, uname: "Resolved", faceUrl } : null);
  const onDeliveryRetryRequested = vi.fn();
  const app = createApp({
    appDb, config, getPollerStatus: () => poller, triggerPoll, resolveChannelByUid, onDeliveryRetryRequested,
    importDanmakus: (payload, options) => importDanmakusPayload(appDb, payload, { ...options, copyCovers: config.downloadCovers }),
  });
  return { app, config, triggerPoll, resolveChannelByUid, onDeliveryRetryRequested };
}

beforeEach(() => {
  appDb = createDatabase(":memory:");
  temp = mkdtempSync(path.join(tmpdir(), "tracker-api-"));
  fixture = createFixture();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
});
afterEach(() => {
  vi.useRealTimers();
  appDb.close();
  rmSync(temp, { recursive: true, force: true });
});

function admin(method: string, route: string, body?: unknown) {
  const headers = new Headers({ Authorization: `Bearer ${adminToken}` });
  if (body !== undefined) headers.set("Content-Type", "application/json");
  return fixture.app.request(`${adminPath}${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

function historyRow(liveId: string, startMs: number, durationSec = 300, title = liveId) {
  return {
    liveId, startMs, stopMs: startMs + durationSec * 1000, title, roomId,
    area: "Music", parentArea: "Entertainment", coverUrl: coverUrl.replace("https:", "http:"),
    peakOnline: 15, watchCount: 150,
  };
}

function importHistory(lives: ReturnType<typeof historyRow>[]) {
  return importDanmakusPayload(appDb, {
    channel: { uId: uid, roomId, uName: "Streamer", faceUrl: faceUrl.replace("https:", "http:"), tags: ["vtuber"] }, lives,
  });
}

function startLive() {
  const startMs = now - 90_000;
  const snapshot: RoomSnapshot = {
    streamerUid: uid, roomId, liveStatus: 1, liveTimeMs: startMs, coverUrl, ...sample,
  };
  const first = reconcileRoomSnapshot(appDb, snapshot, { nowMs: startMs });
  return { liveId: first.liveId!, startMs, snapshot, event: first.events[0]! };
}

function deadLetterAfterThreeAttempts(id: number) {
  const stamp = new Date(now).toISOString();
  markDeliveryRetry(appDb.db, id, 1, now, "HTTP 401", stamp);
  markDeliveryRetry(appDb.db, id, 2, now, "HTTP 401", stamp);
  markDeliveryDead(appDb.db, id, 3, "HTTP 401", stamp);
}

async function getLives(query = "") {
  const response = await fixture.app.request(`${livesPath}${query}`);
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body).toMatchObject({ ok: true, items: expect.any(Array) });
  return body.items as Array<{ liveId: string }>;
}

describe("public API integration", () => {
  it("returns the full health schema with SQLite, live poller counters and webhook queue counts", async () => {
    importHistory([historyRow("historic", exact)]);
    const live = startLive();
    await admin("POST", "/webhooks", { id: "hook", name: "Primary", url: "https://receiver.example.test/ingest" });
    const dispatcher = new WebhookDispatcher({ appDb });
    dispatcher.dispatch([live.event, { ...live.event, event: "live_update" }]);
    const row = appDb.db.prepare("SELECT id FROM webhook_deliveries WHERE event_type='live_start'").get() as { id: number };
    deadLetterAfterThreeAttempts(row.id);

    const response = await fixture.app.request("/health");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({
      ok: true, service: "bili-live-tracker", timestamp: new Date(now).toISOString(),
      sqlite: { connected: true, latencyMs: expect.any(Number) },
      poller: { ...poller, enabledChannels: 1, activeStreams: 1 },
      webhooks: { pendingDeliveries: 1, deadLetterDeliveries: 1 },
    });
    expect(body.sqlite.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("returns channel stats and live status with HTTPS CDN assets and null local paths", async () => {
    importHistory([historyRow("historic", exact), historyRow("short", exact + 7_200_000, 299)]);
    const live = startLive();
    const response = await fixture.app.request(channelsPath);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, items: [{
      uid, roomId, uname: "Streamer", faceUrl, localFacePath: null, enabled: true, tags: ["vtuber"], isLiving: true,
      activeSession: expect.objectContaining({ liveId: live.liveId, coverUrl, localCoverPath: null, stopMs: null }),
      statsSummary: { totalSessions: 1, totalDurationSec: 300, lastStreamDate: "2026-12-01" },
    }] });
    reconcileRoomSnapshot(appDb, { ...live.snapshot, liveStatus: 0 }, { nowMs: now });
    const ended = await fixture.app.request(channelsPath);
    expect(await ended.json()).toMatchObject({ items: [{ isLiving: false, activeSession: null }] });
  });

  it("uses the Shanghai date window, exact date first, then startMs descending", async () => {
    importHistory([
      historyRow("before-window", exact - 2 * day), historyRow("previous", exact - day),
      historyRow("exact-earlier", exact - 3_600_000), historyRow("exact-later", exact),
      historyRow("next", exact + day), historyRow("after-window", exact + 2 * day),
    ]);
    expect((await getLives("?date=2026-12-01")).map(row => row.liveId)).toEqual([
      "exact-later", "exact-earlier", "next", "previous",
    ]);
    expect((await getLives("?date=2026-12-01&limit=2")).map(row => row.liveId)).toEqual(["exact-later", "exact-earlier"]);
  });

  it.each([["MUSIC NIGHT", "current"], ["2026-12-01", "current"], ["OlD ShOw", "history"], ["absent", null]])(
    "searches current title, date and historical titles (%s)", async (q, match) => {
      const historical = {
        ...historyRow("history", exact - day, 600, "Renamed"),
        titleHistory: [{ title: "Old Show", at: exact - day, area: "Music" }],
      };
      importHistory([historical, historyRow("current", exact, 600, "Music Night"), historyRow("unrelated", exact + day)]);
      expect((await getLives(`?q=${encodeURIComponent(q)}`)).map(row => row.liveId)).toEqual(match ? [match] : []);
    },
  );

  it("filters 299 s but keeps 300 s, and applies includeActive independently of includeShort", async () => {
    importHistory([historyRow("long", exact), historyRow("short", exact + 3_600_000, 299)]);
    const live = startLive();
    for (const [query, expectedIds] of [
      ["", ["long"]],
      ["?includeShort=0", ["long"]],
      ["?includeShort=1", ["short", "long"]],
      ["?includeActive=1&includeShort=0", [live.liveId, "long"]],
      ["?includeActive=1&includeShort=1", [live.liveId, "short", "long"]],
    ] as const) {
      expect((await getLives(query)).map(row => row.liveId)).toEqual(expectedIds);
    }
  });

  it("finds mixed-case Unicode text in both current and historical titles before applying the limit", async () => {
    const historical = {
      ...historyRow("historical-unicode", exact - day, 300, "Renamed"),
      titleHistory: [{ title: "Überraschung", area: "Music", at: exact - day }],
    };
    importHistory([
      historyRow("unrelated", exact + 3_600_000, 300, "Uber without an umlaut"),
      historyRow("current-unicode", exact, 300, "über den Wolken"),
      historical,
    ]);
    const q = encodeURIComponent("ÜbER");
    expect((await getLives(`?q=${q}`)).map(row => row.liveId)).toEqual(["current-unicode", "historical-unicode"]);
    expect((await getLives(`?q=${q}&limit=1`)).map(row => row.liveId)).toEqual(["current-unicode"]);
  });

  it("returns the exact compatible item shape and a detail response with ordered samples", async () => {
    const title = "Final title";
    importHistory([historyRow("archived", exact, 300, title)]);
    expect(await getLives()).toEqual([{
      liveId: "archived", streamerUid: uid, roomId, title, streamDate: "2026-12-01",
      startTime: "20:00", durationSec: 300, startMs: exact, stopMs: exact + 300_000,
      existingStreamId: null, source: "danmakus", parentArea: "Entertainment", area: "Music",
      coverUrl, localCoverPath: null, peakOnline: 15, watchCount: 150,
      titleHistory: [{ title, area: "Music", parentArea: "Entertainment", at: exact }],
    }]);
    const live = startLive();
    const changedAt = live.startMs + 45_000;
    reconcileRoomSnapshot(appDb, { ...live.snapshot, title: "Encore", online: 21, watched: 200 }, { nowMs: changedAt });
    const activeItems = await getLives("?includeActive=1");
    const response = await fixture.app.request(`${livesPath}/${encodeURIComponent(live.liveId)}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, item: { ...activeItems[0], samples: [
      { sampledAtMs: live.startMs, title: "Opening", parentArea: "Entertainment", area: "Music", onlineCount: 11, watchedCount: 120 },
      { sampledAtMs: changedAt, title: "Encore", parentArea: "Entertainment", area: "Music", onlineCount: 21, watchedCount: 200 },
    ] } });
    expect((await fixture.app.request(`${channelsPath}/42/lives/${encodeURIComponent(live.liveId)}`)).status).toBe(404);
    expect((await fixture.app.request(`${livesPath}/unknown`)).status).toBe(404);
  });

  it.each(["date=2026-02-30", "date=2026-2-1", "limit=not-a-number"])("rejects invalid query %s", async query => {
    expect((await fixture.app.request(`${livesPath}?${query}`)).status).toBe(400);
  });

  it("rejects invalid cover names, returns 404 for absent files, and serves a valid cover with immutable caching", async () => {
    for (const invalid of ["not-a-hash.jpg", "%2e%2e%2fcover.jpg", "1234567890ABCDEF.jpg"]) {
      const response = await fixture.app.request(`/covers/${invalid}`);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ ok: false, error: "Invalid cover filename" });
    }
    const fileName = "1234567890abcdef.png";
    const missing = await fixture.app.request(`/covers/${fileName}`);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ ok: false, error: "Cover not found" });
    const pngHeader = Buffer.from("89504e470d0a1a0a", "hex");
    mkdirSync(fixture.config.coversDir, { recursive: true });
    writeFileSync(path.join(fixture.config.coversDir, fileName), pngHeader);
    const found = await fixture.app.request(`/covers/${fileName}`);
    expect(found.status).toBe(200);
    expect(found.headers.get("Content-Type")).toBe("image/png");
    expect(found.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
    expect(Buffer.from(await found.arrayBuffer())).toEqual(pngHeader);
  });

  it("enforces PUBLIC_API_KEY on list and detail routes; accepts Bearer and query key", async () => {
    importHistory([historyRow("history", exact)]);
    const { app } = createFixture(true);
    for (const route of [channelsPath, livesPath, `${livesPath}/history`]) {
      expect((await app.request(route)).status).toBe(401);
      expect((await app.request(`${route}?key=wrong`, { headers: { Authorization: "Bearer wrong" } })).status).toBe(401);
      expect((await app.request(route, { headers: { Authorization: `Bearer ${publicKey}` } })).status).toBe(200);
      expect((await app.request(`${route}?key=${publicKey}`)).status).toBe(200);
    }
    expect((await app.request("/health")).status).toBe(200);
  });
});

describe("admin API integration", () => {
  it("requires valid Bearer authentication across all supported admin methods and routes", async () => {
    for (const [method, route] of [
      ["POST", "/channels"], ["PATCH", `/channels/${uid}`], ["DELETE", `/channels/${uid}`],
      ["GET", "/webhooks"], ["POST", "/webhooks"], ["DELETE", "/webhooks/test"],
      ["POST", "/webhooks/deliveries/1/retry"], ["POST", "/poll"], ["POST", "/import/danmakus"],
    ]) {
      const response = await fixture.app.request(`${adminPath}${route}?key=${adminToken}`, { method });
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ ok: false, error: "Unauthorized" });
    }
    expect((await fixture.app.request(`${adminPath}/webhooks`, { headers: { Authorization: "Bearer wrong" } })).status).toBe(401);
    expect(fixture.triggerPoll).not.toHaveBeenCalled();
    expect(fixture.resolveChannelByUid).not.toHaveBeenCalled();
  });

  it("creates, resolves, patches and deletes channels, retaining sessions unless purgeSessions=1", async () => {
    const explicit = await admin("POST", "/channels", { uid: 42, roomId: 9001, uname: "Explicit" });
    expect(explicit.status).toBe(200);
    expect(await explicit.json()).toMatchObject({ item: { uid: "42", room_id: "9001", uname: "Explicit" } });
    expect(fixture.resolveChannelByUid).not.toHaveBeenCalled();

    const auto = await admin("POST", "/channels", { uid, tags: ["before"] });
    expect(auto.status).toBe(200);
    expect(await auto.json()).toMatchObject({ ok: true, item: { uid, room_id: roomId, uname: "Resolved", face_url: faceUrl } });
    expect(fixture.resolveChannelByUid).toHaveBeenCalledExactlyOnceWith(uid);
    expect((await admin("POST", "/channels", { uid: "43" })).status).toBe(400);
    expect((await admin("POST", "/channels", { uid: "invalid", roomId })).status).toBe(400);
    const live = startLive();
    const patched = await admin("PATCH", `/channels/${uid}`, { enabled: false, uname: "Updated", tags: ["after"], meta: { note: "paused" } });
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({ ok: true, item: {
      uname: "Updated", enabled: 0, tags_json: '["after"]', meta_json: '{"note":"paused"}', room_id: roomId,
    } });
    const deleted = await admin("DELETE", `/channels/${uid}`);
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ ok: true, deleted: true, purgedSessions: 0 });
    expect(getSessionByLiveId(appDb.db, live.liveId)).toBeDefined();
    expect((await admin("PATCH", `/channels/${uid}`, { enabled: true })).status).toBe(404);
    expect((await admin("POST", "/channels", { uid, roomId })).status).toBe(200);
    const purged = await admin("DELETE", `/channels/${uid}?purgeSessions=1`);
    expect(purged.status).toBe(200);
    expect(await purged.json()).toEqual({ ok: true, deleted: true, purgedSessions: 1 });
    expect(getSessionByLiveId(appDb.db, live.liveId)).toBeUndefined();
    expect(appDb.db.prepare("SELECT COUNT(*) AS n FROM session_samples").get()).toEqual({ n: 0 });
    expect((await admin("DELETE", `/channels/${uid}`)).status).toBe(404);
  });

  it("creates, lists, updates and deletes webhook subscriptions without leaking the auth token", async () => {
    const secret = "abcd-private-token-wxyz";
    const request = { id: "primary", name: "Original", url: "https://receiver.example.test/ingest", authToken: secret, events: ["live_end"] };
    const create = await admin("POST", "/webhooks", request);
    expect(create.status).toBe(200);
    const created = await create.json();
    expect(created).toMatchObject({ ok: true, item: { id: "primary", hasAuthToken: true, authTokenMasked: "abcd...wxyz" } });
    expect(created.item).not.toHaveProperty("auth_token");
    expect(JSON.stringify(created)).not.toContain(secret);
    expect((await admin("POST", "/webhooks", { name: "Invalid", url: "ftp://archive.example.test" })).status).toBe(400);

    const updated = await admin("POST", "/webhooks", { id: request.id, name: "Updated", url: request.url, enabled: false });
    expect(updated.status).toBe(200);
    const listing = await admin("GET", "/webhooks");
    expect(listing.status).toBe(200);
    const body = await listing.json();
    expect(body).toMatchObject({ ok: true, items: [{
      id: request.id, name: "Updated", enabled: 0, events_json: '["live_end"]',
      hasAuthToken: true, authTokenMasked: "abcd...wxyz", pendingDeliveries: 0, deadLetterDeliveries: 0,
    }] });
    expect(body.items[0]).not.toHaveProperty("auth_token");
    expect(JSON.stringify(body)).not.toContain(secret);
    expect((await admin("DELETE", `/webhooks/${request.id}`)).status).toBe(200);
    expect(await (await admin("GET", "/webhooks")).json()).toEqual({ ok: true, items: [] });
    expect((await admin("DELETE", `/webhooks/${request.id}`)).status).toBe(404);
  });

  it("resets dead/retrying deliveries immediately, rejects invalid IDs and won't reset a successful delivery", async () => {
    expect((await admin("POST", "/webhooks", { id: "primary", name: "Primary", url: "https://receiver.example.test/ingest" })).status).toBe(200);
    const live = startLive();
    const dispatcher = new WebhookDispatcher({ appDb });
    expect(dispatcher.dispatch([live.event, { ...live.event, event: "live_update" }, { ...live.event, liveId: "already-sent" }])).toBe(3);
    const rows = appDb.db.prepare("SELECT id FROM webhook_deliveries ORDER BY id").all() as Array<{ id: number }>;
    const [dead, retrying, sent] = rows.map(row => row.id) as [number, number, number];
    const stamp = new Date(now).toISOString();
    deadLetterAfterThreeAttempts(dead);
    markDeliveryRetry(appDb.db, retrying, 1, now + 15_000, "HTTP 502", stamp);
    markDeliverySucceeded(appDb.db, sent, 1, stamp);
    for (const id of [dead, retrying]) {
      const response = await admin("POST", `/webhooks/deliveries/${id}/retry`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true, deliveryId: id });
      expect(getDeliveryById(appDb.db, id)).toMatchObject({
        status: "pending", attempts: 0, last_error: null, next_retry_at: now,
      });
    }
    expect((await admin("POST", `/webhooks/deliveries/${sent}/retry`)).status).toBe(409);
    expect((await admin("POST", "/webhooks/deliveries/1x/retry")).status).toBe(400);
    expect((await admin("POST", "/webhooks/deliveries/9999/retry")).status).toBe(404);
    expect(fixture.onDeliveryRetryRequested).toHaveBeenCalledTimes(2);
  });

  it("triggers a manual poll for a requested channel or all channels", async () => {
    for (const query of [`?uid=${uid}`, ""]) {
      const response = await admin("POST", `/poll${query}`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        ok: true, polledChannels: 1, results: [{ uid, roomId, liveStatus: 0, action: "none" }], errors: [],
      });
    }
    expect(fixture.triggerPoll.mock.calls).toEqual([[uid], [undefined]]);
  });

  it("imports Danmakus payloads idempotently with a hard 2,000-item limit and no local covers", async () => {
    const lives = Array.from({ length: 2000 }, (_, i) => historyRow(`history-${i}`, exact));
    const oversized = await admin("POST", "/import/danmakus", { streamerUid: uid, items: [...lives, historyRow("excess", exact)] });
    expect(oversized.status).toBe(400);
    expect(await oversized.json()).toEqual({ ok: false, error: expect.stringContaining("2000") });
    expect(appDb.db.prepare("SELECT COUNT(*) AS n FROM live_sessions").get()).toEqual({ n: 0 });

    const accepted = await admin("POST", "/import/danmakus", { streamerUid: uid, items: lives });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ ok: true, imported: 2000, updated: 0, skipped: 0, coversCopied: 0, channelUid: null });
    expect((await getLives("?limit=500")).length).toBe(200);
    const repeat = await admin("POST", "/import/danmakus", { streamerUid: uid, items: [lives[0]] });
    expect(repeat.status).toBe(200);
    expect(await repeat.json()).toEqual({ ok: true, imported: 0, updated: 1, skipped: 0, coversCopied: 0, channelUid: null });
    const detail = await fixture.app.request(`${livesPath}/history-0`);
    expect(await detail.json()).toMatchObject({ item: { source: "danmakus", coverUrl, localCoverPath: null } });
    const malformed = await fixture.app.request(`${adminPath}/import/danmakus`, {
      method: "POST", headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" }, body: "{",
    });
    expect(malformed.status).toBe(400);
  });

  it("serves SVG, ICO, and Apple touch icon favicons without authentication", async () => {
    const protectedApp = createFixture(true).app;
    const svgRes = await protectedApp.request("/favicon.svg");
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get("content-type")).toContain("image/svg+xml");
    expect(svgRes.headers.get("cache-control")).toBe("public, max-age=86400");
    expect(await svgRes.text()).toBe(readFileSync(path.resolve("assets/icon.svg"), "utf8"));

    const icoRes = await protectedApp.request("/favicon.ico");
    expect(icoRes.status).toBe(200);
    expect(icoRes.headers.get("content-type")).toContain("image/x-icon");
    expect(Buffer.from(await icoRes.arrayBuffer())).toEqual(readFileSync(path.resolve("assets/favicon.ico")));

    const appleRes = await protectedApp.request("/apple-touch-icon.png");
    expect(appleRes.status).toBe(200);
    expect(appleRes.headers.get("content-type")).toContain("image/png");
    expect(Buffer.from(await appleRes.arrayBuffer())).toEqual(readFileSync(path.resolve("assets/apple-touch-icon.png")));
  });
});
