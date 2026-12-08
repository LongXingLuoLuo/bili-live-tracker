import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/api/app.js";
import { loadConfig } from "../src/config.js";
import { createDatabase } from "../src/db/client.js";
import { resetDeliveryForRetry, upsertSubscription, type WebhookDeliveryRow } from "../src/db/repositories/webhooks.js";
import type { TrackerWebhookEvent } from "../src/types.js";
import { WebhookDispatcher } from "../src/webhook/dispatcher.js";
import { WebhookWorker } from "../src/webhook/worker.js";

const startMs = Date.parse("2026-12-01T10:00:00Z");
const streamerUid = "2132180406";
const roomId = "25034104";
const liveId = `bili:${roomId}:${startMs / 1000}`;
const coverUrl = "https://i0.hdslb.com/bfs/live/webhook.jpg";
const token = "test-webhook-token";
const endpoint = (id: string) => `https://${id}.example.test/api/ingest/live-webhook`;
let appDb: ReturnType<typeof createDatabase>;
let dispatcher: WebhookDispatcher;
let now: number;

beforeEach(() => {
  appDb = createDatabase(":memory:");
  now = startMs + 15_000;
  dispatcher = new WebhookDispatcher({ appDb, now: () => now });
});
afterEach(() => appDb.close());

function subscribe(id: string, events = ["live_start", "live_update", "live_end"], uid: string | null = null, enabled = true) {
  const stamp = new Date(now).toISOString();
  upsertSubscription(appDb.db, {
    id, name: id, streamer_uid: uid, url: endpoint(id), auth_token: token, format: "generic",
    events_json: JSON.stringify(events), enabled: Number(enabled), created_at: stamp, updated_at: stamp,
  });
}

function event(kind: TrackerWebhookEvent["event"], overrides: Partial<TrackerWebhookEvent> = {}): TrackerWebhookEvent {
  return {
    event: kind, eventMs: now, liveId, streamerUid, roomId, title: "Opening",
    area: "Music", parentArea: "Entertainment", coverUrl, startMs,
    stopMs: kind === "live_end" ? now - 5_000 : null, ...overrides,
  };
}

function deliveries(subscription: string): WebhookDeliveryRow[] {
  return appDb.db.prepare("SELECT * FROM webhook_deliveries WHERE subscription_id = ? ORDER BY id")
    .all(subscription) as unknown as WebhookDeliveryRow[];
}
function createWorker(fetcher: typeof fetch) { return new WebhookWorker({ appDb, fetcher, now: () => now }); }
const success = () => new Response(null, { status: 204 });

describe("Webhook outbox and delivery worker", () => {
  it("sends the exact generic wire payload and headers for all three live events", async () => {
    subscribe("primary", ["live_start", "live_update", "live_end"], streamerUid);
    subscribe("other-streamer", ["live_start", "live_update", "live_end"], "1");
    subscribe("disabled", ["live_start", "live_update", "live_end"], null, false);
    const fetcher = vi.fn<typeof fetch>(async () => success());
    const worker = createWorker(fetcher);
    const startedAt = now;
    expect(dispatcher.dispatch([event("live_start")])).toBe(1);
    expect(await worker.processOnce()).toBe(1);
    now += 60_000;
    const updatedAt = now;
    expect(dispatcher.dispatch([event("live_update", { title: "Updated", area: "Talk" })])).toBe(1);
    expect(await worker.processOnce()).toBe(1);
    now += 600_000;
    expect(dispatcher.dispatch([event("live_end", { title: "Updated", area: "Talk" })])).toBe(1);
    expect(await worker.processOnce()).toBe(1);

    const payloads = fetcher.mock.calls.map(([url, init]) => {
      expect(url).toBe(endpoint("primary"));
      expect(init?.method).toBe("POST");
      const headers = new Headers(init?.headers);
      expect(Object.fromEntries(headers)).toEqual({
        authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": "bili-live-tracker/1.0",
      });
      return JSON.parse(String(init?.body)) as unknown;
    });
    const common = { liveId, streamerUid, roomId, parentArea: "Entertainment", coverUrl, startMs, service: "bili-live-tracker" };
    expect(payloads).toEqual([
      { ...common, event: "live_start", eventMs: startedAt, title: "Opening", area: "Music", stopMs: null },
      { ...common, event: "live_update", eventMs: updatedAt, title: "Updated", area: "Talk", stopMs: null },
      { ...common, event: "live_end", eventMs: now, title: "Updated", area: "Talk", stopMs: now - 5_000 },
    ]);
    expect(deliveries("primary").map(row => [row.status, row.attempts])).toEqual([
      ["succeeded", 1], ["succeeded", 1], ["succeeded", 1],
    ]);
  });

  it("holds a later delivery behind a retrying head without blocking another subscription", async () => {
    subscribe("slow");
    subscribe("independent", ["live_update"]);
    const fetcher = vi.fn<typeof fetch>()
      .mockImplementationOnce(async () => new Response("Gateway unavailable", { status: 502 }))
      .mockImplementation(async () => success());
    const worker = createWorker(fetcher);
    dispatcher.dispatch([event("live_start")]);
    expect(await worker.processOnce()).toBe(1);
    expect(deliveries("slow")[0]).toMatchObject({ status: "retrying", next_retry_at: now + 15_000 });
    now += 1_000;
    dispatcher.dispatch([event("live_update")]);
    expect(await worker.processOnce()).toBe(1);
    expect(deliveries("slow").map(row => row.status)).toEqual(["retrying", "pending"]);
    expect(deliveries("independent")[0]).toMatchObject({ status: "succeeded", attempts: 1 });
    expect(await worker.processOnce()).toBe(0);
    now += 14_000;
    expect(await worker.processOnce()).toBe(1);
    expect(deliveries("slow").map(row => row.status)).toEqual(["succeeded", "pending"]);
    expect(await worker.processOnce()).toBe(1);
    expect(deliveries("slow").map(row => row.status)).toEqual(["succeeded", "succeeded"]);
    expect(fetcher.mock.calls.map(([url, init]) => [url, JSON.parse(String(init?.body)).event])).toEqual([
      [endpoint("slow"), "live_start"], [endpoint("independent"), "live_update"],
      [endpoint("slow"), "live_start"], [endpoint("slow"), "live_update"],
    ]);
  });

  it("cancels pending and retrying updates only for the live_end subscription and live ID", async () => {
    subscribe("primary");
    subscribe("updates-only", ["live_update"]);
    const fetcher = vi.fn<typeof fetch>(async url => String(url) === endpoint("primary")
      ? new Response(null, { status: 502 }) : success());
    const worker = createWorker(fetcher);
    dispatcher.dispatch([event("live_update")]);
    expect(await worker.processOnce()).toBe(2);
    expect(deliveries("primary")[0]).toMatchObject({ status: "retrying", attempts: 1 });
    now += 1_000;
    dispatcher.dispatch([event("live_update"), event("live_update", { liveId: "other-live" })]);
    expect(deliveries("primary").map(row => row.status)).toEqual(["retrying", "pending", "pending"]);
    expect(dispatcher.dispatch([event("live_end")])).toBe(1);
    expect(deliveries("primary").map(row => [row.live_id, row.event_type, row.status, row.attempts])).toEqual([
      [liveId, "live_update", "cancelled", 1], [liveId, "live_update", "cancelled", 0],
      ["other-live", "live_update", "pending", 0], [liveId, "live_end", "pending", 0],
    ]);
    expect(deliveries("updates-only").map(row => row.status)).toEqual(["succeeded", "pending", "pending"]);
  });

  it("refuses to retry a dead update superseded by a newer live_end, at the repository and Admin API", async () => {
    subscribe("primary");
    dispatcher.dispatch([event("live_update")]);
    const worker = createWorker(vi.fn<typeof fetch>(async () => new Response(null, { status: 401 })));
    expect(await worker.processOnce()).toBe(1);
    now += 15_000;
    expect(await worker.processOnce()).toBe(1);
    now += 60_000;
    expect(await worker.processOnce()).toBe(1);
    const dead = deliveries("primary")[0]!;
    expect(dead).toMatchObject({ event_type: "live_update", status: "dead", attempts: 3 });
    expect(dispatcher.dispatch([event("live_end")])).toBe(1);
    const end = deliveries("primary")[1]!;
    expect(end).toMatchObject({ event_type: "live_end", status: "pending", live_id: dead.live_id });
    expect(end.id).toBeGreaterThan(dead.id);

    expect(resetDeliveryForRetry(appDb.db, dead.id, now, new Date(now).toISOString())).toBe(0);
    const adminToken = "test-admin";
    const onDeliveryRetryRequested = vi.fn();
    const app = createApp({
      appDb, config: loadConfig({ ADMIN_API_TOKEN: adminToken }), getPollerStatus: vi.fn(),
      triggerPoll: vi.fn(), resolveChannelByUid: vi.fn(), importDanmakus: vi.fn(), onDeliveryRetryRequested,
    });
    const response = await app.request(`/api/v1/admin/webhooks/deliveries/${dead.id}/retry`, {
      method: "POST", headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ ok: false, error: "Delivery cannot be retried" });
    expect(deliveries("primary")).toEqual([dead, end]);
    expect(onDeliveryRetryRequested).not.toHaveBeenCalled();
  });

  it("drains the in-flight HTTP delivery and persists its success before stop resolves", async () => {
    subscribe("primary");
    dispatcher.dispatch([event("live_start")]);
    let finishRequest!: (response: Response) => void;
    const pendingResponse = new Promise<Response>(resolve => { finishRequest = resolve; });
    const fetcher = vi.fn<typeof fetch>(() => pendingResponse);
    const worker = createWorker(fetcher);
    const processing = worker.processOnce();
    const stopping = Promise.resolve(worker.stop()).then(() => deliveries("primary")[0]);
    try {
      expect(fetcher).toHaveBeenCalledTimes(1);
      const first = await Promise.race([
        stopping.then(() => "stopped"),
        new Promise<string>(resolve => { setImmediate(() => resolve("request still pending")); }),
      ]);
      expect(first).toBe("request still pending");
      expect(deliveries("primary")[0]).toMatchObject({ status: "pending", attempts: 0 });
    } finally {
      finishRequest(success());
      await Promise.all([processing, stopping]);
    }
    expect(await stopping).toMatchObject({ status: "succeeded", attempts: 1, last_error: null });
    expect(await processing).toBe(1);
  });

  it("retries HTTP 502 using the 15 s → 1 min → 5 min ladder and succeeds when the downstream recovers", async () => {
    subscribe("primary");
    dispatcher.dispatch([event("live_start")]);
    const fetcher = vi.fn<typeof fetch>()
      .mockImplementation(async () => new Response("Bad gateway", { status: 502 }));
    const worker = createWorker(fetcher);
    for (const [i, delay] of [15_000, 60_000, 300_000].entries()) {
      expect(await worker.processOnce()).toBe(1);
      expect(deliveries("primary")[0]).toMatchObject({
        status: "retrying", attempts: i + 1, next_retry_at: now + delay, last_error: "HTTP 502: Bad gateway",
      });
      now += delay - 1;
      expect(await worker.processOnce()).toBe(0);
      now += 1;
    }
    fetcher.mockImplementationOnce(async () => success());
    expect(await worker.processOnce()).toBe(1);
    expect(deliveries("primary")[0]).toMatchObject({ status: "succeeded", attempts: 4, last_error: null });
    expect(await worker.processOnce()).toBe(0);
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it.each([
    { http: 401, delays: [15_000, 60_000] },
    { http: 502, delays: [15_000, 60_000, 300_000, 900_000, 3_600_000, 10_800_000, 21_600_000] },
  ])("dead-letters HTTP $http at the correct attempt cap", async ({ http, delays }) => {
    subscribe("primary");
    dispatcher.dispatch([event("live_start")]);
    const fetcher = vi.fn<typeof fetch>(async () => new Response(null, { status: http }));
    const worker = createWorker(fetcher);
    for (const [i, delay] of delays.entries()) {
      expect(await worker.processOnce()).toBe(1);
      expect(deliveries("primary")[0]).toMatchObject({ status: "retrying", attempts: i + 1, next_retry_at: now + delay });
      now += delay;
    }
    expect(await worker.processOnce()).toBe(1);
    expect(deliveries("primary")[0]).toMatchObject({ status: "dead", attempts: delays.length + 1, last_error: `HTTP ${http}` });
    now += 86_400_000;
    expect(await worker.processOnce()).toBe(0);
    expect(fetcher).toHaveBeenCalledTimes(delays.length + 1);
  });
});
