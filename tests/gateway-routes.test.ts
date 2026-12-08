import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/api/app.js";
import { isBiliGatewayEnabled, loadBiliGatewayConfig, loadConfig } from "../src/config.js";
import { createDatabase } from "../src/db/client.js";
import { BiliGatewayService, SmtpAlertNotifier, type BiliAuthCredentials } from "../src/gateway/index.js";

const token = "gateway-test-token";
const credentials: BiliAuthCredentials = {
  SESSDATA: "session", bili_jct: "csrf", DedeUserID: "7", buvid3: "", buvid4: "",
  refresh_token: "", updatedAt: "2026-12-08T00:00:00Z",
};
const start = Date.parse(credentials.updatedAt);
const navPath = "/x/web-interface/nav";
const viewPath = "/x/web-interface/view";
const replyPath = "/x/v2/reply/wbi/main";
const tagPath = "/x/tag/archive/tags";
const collectionPath = "/x/polymer/web-space/seasons_series_list";
const spacePath = "/x/space/wbi/arc/search";
const searchPath = "/x/web-interface/wbi/search/type";
const collections = [
  { kind: "season", id: 11, name: "Season", total: 2 },
  { kind: "series", id: 12, name: "Series", total: 3 },
];
const archive = {
  bvid: "BV1", aid: 42, title: "<em>Clip</em> &amp; highlights", desc: "Description",
  pic: "https://example.test/cover.jpg", pubdate: 123, length: "1:25", owner: { mid: 7, name: "tester" },
};
const candidate = (sourceType: string) => ({
  bvid: "BV1", aid: 42, title: "Clip & highlights", desc: archive.desc, pic: archive.pic, pubdate: 123,
  durationSec: 85, uploaderUid: "7", uploaderName: "tester", sourceType,
});
const account = { mid: 7, uname: "tester" };
const success = (data: unknown) => Response.json({ code: 0, data });
const broken = (code: number) => Response.json({ code, message: "Video unavailable" });
const view = (bvid: string) => success({
  ...archive, bvid, title: "Clip", duration: 85, stat: { view: 10, like: 3, coin: 2, favorite: 1 },
  pages: [{ page: 1, part: "Intro", duration: 85 }],
});
const cachedStatus = {
  ok: true, cookieState: "valid", globalCircuitOpen: false, replyCircuitOpen: false, cooldownRemainingSec: 0,
};

let appDb: ReturnType<typeof createDatabase>;
beforeEach(() => { appDb = createDatabase(":memory:"); });
afterEach(() => { appDb.close(); });

function makeApp(biliGateway?: Parameters<typeof createApp>[0]["biliGateway"]) {
  return createApp({
    appDb, config: loadConfig({}), ...(biliGateway ? { biliGateway } : {}),
    getPollerStatus: () => ({ lastPollAt: null, lastSuccessAt: null, consecutiveFailures: 0, currentIntervalMs: 45_000 }),
    async triggerPoll() { throw new Error("Unexpected poll"); },
    async resolveChannelByUid() { throw new Error("Unexpected channel resolution"); },
    importDanmakus() { throw new Error("Unexpected import"); },
  });
}

function fixture() {
  let now = start;
  const fetchImpl = vi.fn<typeof fetch>(async input => {
    const url = new URL(String(input));
    switch (url.pathname) {
      case navPath:
        return success({ isLogin: true, ...account, wbi_img: {
          img_url: "https://example.test/7cd084941338484aae1ad9425b84077c.png",
          sub_url: "https://example.test/4932caff0ff746eab6f01bf08b70ac45.png",
        } });
      case collectionPath:
        return success({ items_lists: {
          seasons_list: [{ meta: { season_id: 11, name: "Season", total: 2 } }],
          series_list: [{ meta: { series_id: 12, name: "Series", total: 3 } }],
        } });
      case "/x/polymer/web-space/seasons_archives_list":
      case "/x/series/archives":
        return success({ archives: [archive] });
      case spacePath:
        return success({ list: { vlist: [archive] } });
      case searchPath:
        return success({ result: [archive] });
      case viewPath:
        return view(url.searchParams.get("bvid") ?? "");
      case tagPath:
        return success([{ tag_name: "music" }]);
      case replyPath:
        return success({ replies: [{ rpid: 99, member: { mid: 8, uname: "viewer" }, content: { message: "Nice" }, like: 2 }] });
      default:
        throw new Error(`Unexpected upstream endpoint ${url.pathname}`);
    }
  });
  const sendMail = vi.fn(async () => {});
  const notifier = new SmtpAlertNotifier({
    host: "", port: 465, secure: true, user: "", pass: "", from: "gateway@example.test", to: "ops@example.test",
    transport: { sendMail }, nowImpl: () => now,
  });
  const service = new BiliGatewayService({
    credentials, notifier, fetchImpl, circuitCooldownSec: 5, nowImpl: () => now, sleepImpl: async () => {},
  });
  const app = makeApp({ token, service });
  const calls = () => fetchImpl.mock.calls.map(([input]) => new URL(String(input)));
  const get = (path: string) => app.request(`/api/bili${path}`, { headers: { Authorization: `Bearer ${token}` } });
  const postRaw = (body: string) => app.request("/api/bili/videos/availability", {
    method: "POST", body, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  });
  return {
    app, get, postRaw, fetchImpl, sendMail, calls, advance: (ms: number) => { now += ms; },
    availability: (bvids: string[]) => postRaw(JSON.stringify({ bvids })),
  };
}

async function json(response: Response | Promise<Response>, status = 200) {
  const result = await response;
  expect(result.status).toBe(status);
  return result.json();
}

const invalidParams = { ok: false, code: "INVALID_PARAMS", error: expect.any(String) };
const riskControl = {
  ok: false, code: "RISK_CONTROL_OPEN", error: expect.any(String), retryAfterSec: 5, cookieState: "valid",
};
const availabilityItem = (bvid: string, availability: "active" | "broken") => ({
  bvid, availability, checkedAt: new Date(start).toISOString(),
});

describe("Bili Gateway routes", () => {
  it.each([
    { BILI_GATEWAY_CIRCUIT_COOLDOWN_SEC: "0" },
    { ALERT_SMTP_PORT: "invalid" },
  ])("isolates invalid Gateway settings %j from tracker config and the enable flag", invalid => {
    const env = { ...invalid, BILI_GATEWAY_ENABLED: "true" };
    expect(loadConfig(env)).toEqual(loadConfig({}));
    expect(loadConfig(env)).toMatchObject({ pollIntervalMs: 45_000, biliAuthFile: "./data/bili-auth.json" });
    expect(isBiliGatewayEnabled(env)).toBe(true);
    expect(isBiliGatewayEnabled({ ...invalid, BILI_GATEWAY_ENABLED: "1" })).toBe(true);
    expect(isBiliGatewayEnabled(invalid)).toBe(false);
    expect(() => loadBiliGatewayConfig(env)).toThrow();
  });

  it("does not mount Gateway routes when disabled", async () => {
    await json(makeApp().request("/api/bili/status"), 404);
  });

  it.each([undefined, "Bearer wrong"])("rejects authorization %s before contacting upstream", async authorization => {
    const { app, fetchImpl } = fixture();
    const headers = authorization ? { Authorization: authorization } : undefined;
    expect(await json(app.request("/api/bili/status?refreshAuth=true", { headers }), 401))
      .toEqual({ ok: false, code: "UNAUTHORIZED", error: "Unauthorized" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("reads cached status until explicitly refreshed and caches the returned account", async () => {
    const { get, fetchImpl, calls } = fixture();
    expect(await json(get("/status"))).toEqual(cachedStatus);
    expect(fetchImpl).not.toHaveBeenCalled();
    const refreshed = { ...cachedStatus, account };
    expect(await json(get("/status?refreshAuth=true"))).toEqual(refreshed);
    expect(await json(get("/status?refreshAuth=false"))).toEqual(refreshed);
    expect(calls().map(url => url.pathname)).toEqual([navPath]);
    expect(new Headers(fetchImpl.mock.calls[0][1]?.headers).get("Cookie")).toContain("SESSDATA=session");
  });

  it("caches expiration, clears the account and sends the cookie-expired alert", async () => {
    const { get, fetchImpl, sendMail, calls } = fixture();
    expect(await json(get("/status?refreshAuth=true"))).toMatchObject({ account });
    fetchImpl.mockResolvedValueOnce(Response.json({ code: -101, message: "Log in again" }));
    const expired = { ...cachedStatus, cookieState: "expired" };
    expect(await json(get("/status?refreshAuth=true"))).toEqual(expired);
    expect(await json(get("/status"))).toEqual(expired);
    expect(calls().map(url => url.pathname)).toEqual([navPath, navPath]);
    expect(sendMail).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      subject: "Bilibili cookie expired", text: "Log in again",
    }));
  });

  it("lists season and series collections", async () => {
    const { get, calls } = fixture();
    expect(await json(get("/up/7/collections?page=2&pageSize=50"))).toEqual({ ok: true, items: collections });
    expect(calls().map(url => url.pathname)).toEqual([collectionPath]);
    expect(Object.fromEntries(calls()[0].searchParams)).toEqual({ mid: "7", page_num: "2", page_size: "50" });
  });

  it.each([
    { kind: "season", id: 11, endpoint: "/x/polymer/web-space/seasons_archives_list", query: { season_id: "11", page_num: "2", page_size: "5" } },
    { kind: "series", id: 12, endpoint: "/x/series/archives", query: { series_id: "12", pn: "2", ps: "5" } },
  ])("lists video candidates from a $kind", async ({ kind, id, endpoint, query }) => {
    const { get, calls } = fixture();
    expect(await json(get(`/up/7/collections/${kind}/${id}/videos?page=2&pageSize=5`)))
      .toEqual({ ok: true, items: [candidate(kind)] });
    expect(calls().map(url => url.pathname)).toEqual([endpoint]);
    expect(Object.fromEntries(calls()[0].searchParams)).toEqual({ mid: "7", ...query });
  });

  it("lists signed uploader videos", async () => {
    const { get, calls } = fixture();
    expect(await json(get("/up/7/videos?page=3&pageSize=8"))).toEqual({ ok: true, items: [candidate("space")] });
    expect(calls().map(url => url.pathname)).toEqual([navPath, spacePath]);
    expect(Object.fromEntries(calls()[1].searchParams)).toEqual({
      mid: "7", pn: "3", ps: "8", wts: String(start / 1000), w_rid: expect.stringMatching(/^[a-f0-9]{32}$/),
    });
  });

  it("searches using keyword, page and order", async () => {
    const { get, calls } = fixture();
    expect(await json(get("/search/videos?keyword=%20live%20clip%20&page=2&order=click")))
      .toEqual({ ok: true, items: [candidate("search")] });
    expect(calls().map(url => url.pathname)).toEqual([navPath, searchPath]);
    expect(Object.fromEntries(calls()[1].searchParams)).toMatchObject({
      keyword: "live clip", page: "2", order: "click", search_type: "video",
    });
  });

  it.each([
    "/status?refreshAuth=yes", "/status?refreshAuth=", "/up/abc/collections", "/up/7/collections?pageSize=51",
    "/up/7/collections/playlist/11/videos", "/search/videos?page=2", "/search/videos?keyword=clip&order=invalid",
    "/video/av42", "/video/BV1?replyPageSize=21",
  ])("rejects invalid query or path %s before contacting upstream", async path => {
    const { get, fetchImpl } = fixture();
    expect(await json(get(path), 400)).toEqual(invalidParams);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("returns video detail with requested tags and replies", async () => {
    const { get, calls } = fixture();
    expect(await json(get("/video/BV1?includeTags=true&includeReplies=true&replyPageSize=4"))).toEqual({
      ok: true, status: "ok", replyCircuitOpen: false,
      detail: {
        bvid: "BV1", aid: 42, title: "Clip", desc: archive.desc, coverUrl: archive.pic, pubdate: 123,
        durationSec: 85, uploaderUid: "7", uploaderName: "tester", views: 10, like: 3, coin: 2, favorite: 1,
        pages: [{ page: 1, part: "Intro", durationSec: 85 }], tags: ["music"],
      },
      replies: { topReplies: [], hotReplies: [{ rpid: "99", uid: "8", uname: "viewer", message: "Nice", like: 2, isTop: false }] },
    });
    expect(calls().map(url => url.pathname)).toEqual([viewPath, tagPath, navPath, replyPath]);
    expect(Object.fromEntries(calls()[3].searchParams)).toMatchObject({ oid: "42", ps: "4" });
  });

  it.each([-404, 62002, 62004])("returns broken video code %i as HTTP 200", async code => {
    const { get, fetchImpl, calls } = fixture();
    fetchImpl.mockResolvedValueOnce(broken(code));
    expect(await json(get("/video/BV1?includeTags=true&includeReplies=true")))
      .toEqual({ ok: true, status: "broken", code, message: "Video unavailable" });
    expect(calls().map(url => url.pathname)).toEqual([viewPath]);
  });

  it("keeps serving details while the isolated reply circuit is open", async () => {
    const { get, fetchImpl, calls } = fixture();
    const respond = fetchImpl.getMockImplementation()!;
    fetchImpl.mockImplementation((input, init) => new URL(String(input)).pathname === replyPath
      ? Promise.resolve(Response.json({ code: -403 })) : respond(input, init));
    const path = "/video/BV1?includeReplies=true";
    expect(await json(get(path))).toMatchObject({ ok: true, status: "ok", replies: null, replyCircuitOpen: false });
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await json(get(path))).toMatchObject({
        ok: true, status: "ok", detail: { bvid: "BV1", aid: 42 }, replies: null, replyCircuitOpen: true,
      });
    }
    expect(calls().map(url => url.pathname)).toEqual([viewPath, navPath, replyPath, viewPath, replyPath, viewPath]);
    expect(await json(get("/status"))).toEqual({ ...cachedStatus, replyCircuitOpen: true });
  });

  it("deduplicates availability checks and runs them in input order without overlap", async () => {
    const { availability, fetchImpl, calls } = fixture();
    const events: string[] = [];
    fetchImpl.mockImplementation(async input => {
      const bvid = new URL(String(input)).searchParams.get("bvid") ?? "";
      events.push(`start ${bvid}`);
      await Promise.resolve();
      events.push(`end ${bvid}`);
      return bvid === "BV1" ? view(bvid) : broken(62002);
    });
    expect(await json(availability(["BV1", "BV2", "BV1"]))).toEqual({
      ok: true, items: [availabilityItem("BV1", "active"), availabilityItem("BV2", "broken")], riskControlTriggered: false,
    });
    expect(events).toEqual(["start BV1", "end BV1", "start BV2", "end BV2"]);
    expect(calls().map(url => url.pathname)).toEqual([viewPath, viewPath]);
  });

  it("accepts 51 repeated BVIDs and checks the video once", async () => {
    const { availability, fetchImpl } = fixture();
    expect(await json(availability(Array.from({ length: 51 }, () => "BV1")))).toEqual({
      ok: true, items: [availabilityItem("BV1", "active")], riskControlTriggered: false,
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it.each([
    ["51 distinct BVIDs", JSON.stringify({ bvids: Array.from({ length: 51 }, (_, i) => `BV${i}`) })],
    ["over 500 raw entries", JSON.stringify({ bvids: Array.from({ length: 501 }, () => "BV1") })],
    ["invalid JSON", "{"], ["wrong shape", "{}"], ["invalid BVID", '{"bvids":["av42"]}'],
  ])("rejects availability payload with %s", async (_label, body) => {
    const { postRaw, fetchImpl } = fixture();
    expect(await json(postRaw(body), 400)).toEqual(invalidParams);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("returns 502 when every availability check gets an upstream HTTP 500", async () => {
    const { availability, fetchImpl, calls } = fixture();
    fetchImpl.mockImplementation(async () => new Response(null, { status: 500 }));
    expect(await json(availability(["BV1", "BV2"]), 502)).toEqual({
      ok: false, code: "UPSTREAM_ERROR", error: expect.stringContaining("HTTP 500"),
    });
    expect(calls().map(url => url.searchParams.get("bvid"))).toEqual(["BV1", "BV2"]);
  });

  it("returns successful availability items after a partial upstream failure", async () => {
    const { availability, fetchImpl } = fixture();
    fetchImpl.mockResolvedValueOnce(new Response(null, { status: 500 }));
    expect(await json(availability(["BV1", "BV2"]))).toEqual({
      ok: true, items: [availabilityItem("BV2", "active")], riskControlTriggered: false,
    });
  });

  it("returns partial availability on a mid-batch trip and rejects the next batch at entry", async () => {
    const { availability, fetchImpl, calls } = fixture();
    fetchImpl.mockResolvedValueOnce(view("BV1")).mockResolvedValueOnce(new Response(null, { status: 412 }));
    expect(await json(availability(["BV1", "BV2", "BV3"]))).toEqual({
      ok: true, items: [availabilityItem("BV1", "active")], riskControlTriggered: true,
    });
    expect(await json(availability(["BV3"]), 503)).toEqual(riskControl);
    expect(calls().map(url => url.searchParams.get("bvid"))).toEqual(["BV1", "BV2"]);
  });

  it.each([
    { label: "HTTP 412", path: "/status?refreshAuth=true", endpoint: navPath, reply: () => new Response(null, { status: 412 }) },
    { label: "HTTP 429", path: "/up/7/collections", endpoint: collectionPath, reply: () => new Response(null, { status: 429 }) },
    { label: "code -352", path: "/video/BV1", endpoint: viewPath, reply: () => Response.json({ code: -352 }) },
  ])("reports $label as 503, exposes cached status and recovers after cooldown", async ({ path, endpoint, reply }) => {
    const { app, get, fetchImpl, calls, advance } = fixture();
    fetchImpl.mockResolvedValueOnce(reply());
    expect(await json(get(path), 503)).toEqual({ ...riskControl, error: expect.stringContaining(endpoint) });
    expect(await json(get("/video/BV1"), 503)).toEqual(riskControl);
    expect(await json(get("/status"))).toEqual({ ...cachedStatus, globalCircuitOpen: true, cooldownRemainingSec: 5 });
    expect(await json(app.request("/health"))).toMatchObject({ ok: true, biliGateway: { enabled: true, globalCircuitOpen: true } });
    expect(await json(app.request("/api/v1/channels"))).toEqual({ ok: true, items: [] });
    expect(calls().map(url => url.pathname)).toEqual([endpoint]);

    advance(5_001);
    expect(await json(get("/status"))).toEqual(cachedStatus);
    expect(await json(get("/video/BV1"))).toMatchObject({ ok: true, status: "ok" });
    expect(calls().map(url => url.pathname)).toEqual([endpoint, viewPath]);
  });

  it("keeps tracker routes healthy after an upstream Gateway error", async () => {
    const { app, get, fetchImpl } = fixture();
    fetchImpl.mockResolvedValueOnce(new Response(null, { status: 500 }));
    expect(await json(get("/video/BV1"), 502)).toEqual({
      ok: false, code: "UPSTREAM_ERROR", error: expect.stringContaining("HTTP 500"),
    });
    expect(await json(app.request("/health"))).toMatchObject({ ok: true, biliGateway: { globalCircuitOpen: false } });
    expect(await json(app.request("/api/v1/channels"))).toEqual({ ok: true, items: [] });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
});
