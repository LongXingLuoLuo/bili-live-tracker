import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  ALERT_COOLDOWN_MS, BiliGatewayClient, BiliRiskControlError, SmtpAlertNotifier,
  checkBiliAuth, encodeWbiParams, formatCookieHeader, loadBiliAuth, saveBiliAuth,
  type BiliAuthCredentials,
} from "../src/gateway/index.js";

const keys = ["7cd084941338484aae1ad9425b84077c", "4932caff0ff746eab6f01bf08b70ac45"] as const;
const credentials: BiliAuthCredentials = {
  SESSDATA: "session%2Cvalue", bili_jct: "csrf", DedeUserID: "7", buvid3: "device3",
  buvid4: "device4", refresh_token: "refresh", updatedAt: "2026-12-08T00:00:00Z",
};
const cookie = "SESSDATA=session%2Cvalue; bili_jct=csrf; DedeUserID=7; buvid3=device3; buvid4=device4";
const video = (bvid = "BV1") => Response.json({ code: 0, data: { bvid, aid: 42 } });

describe("Bilibili credentials", () => {
  it("loads missing credentials as null and round-trips a replacement without temp files", () => {
    const temp = mkdtempSync(join(tmpdir(), "bili-gateway-auth-"));
    try {
      const file = join(temp, "nested", "auth.json");
      expect(loadBiliAuth(file)).toBeNull();
      saveBiliAuth(file, credentials);
      expect(loadBiliAuth(file)).toEqual(credentials);
      const replacement = { ...credentials, SESSDATA: "new-session" };
      saveBiliAuth(file, replacement);
      expect(loadBiliAuth(file)).toEqual(replacement);
      expect(readdirSync(join(temp, "nested"))).toEqual(["auth.json"]);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it("formats only nonempty cookie fields", () => {
    expect(formatCookieHeader(credentials)).toBe(cookie);
    expect(formatCookieHeader({ ...credentials, buvid3: "", buvid4: "" }))
      .toBe("SESSDATA=session%2Cvalue; bili_jct=csrf; DedeUserID=7");
    expect(formatCookieHeader(null)).toBeUndefined();
  });

  it("checks nav with the cookie and returns the account and signing keys", async () => {
    const wbi_img = { img_url: `https://example.test/${keys[0]}.png`, sub_url: `https://example.test/${keys[1]}.png` };
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
      code: 0, data: { isLogin: true, mid: 7, uname: "tester", wbi_img },
    }));
    expect(await checkBiliAuth(credentials, fetchImpl)).toEqual({
      state: "valid", mid: 7, uname: "tester", wbiImgUrl: wbi_img.img_url, wbiSubUrl: wbi_img.sub_url,
    });
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith("https://api.bilibili.com/x/web-interface/nav",
      expect.objectContaining({ headers: expect.objectContaining({ Cookie: cookie }) }));
  });

  it("skips nav without credentials", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    expect(await checkBiliAuth(null, fetchImpl)).toEqual({ state: "none" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    { label: "expired", reply: () => Response.json({ code: -101, message: "Login expired" }), expected: { state: "expired", message: "Login expired" } },
    { label: "error", reply: () => Response.json({ code: 0 }, { status: 500 }), expected: { state: "error", message: "HTTP 500" } },
    { label: "412 risk control", reply: () => new Response(null, { status: 412 }), expected: { state: "error", message: "HTTP 412", riskControl: true } },
  ])("reports $label", async ({ reply, expected }) => {
    expect(await checkBiliAuth(credentials, async () => reply())).toEqual(expected);
  });
});

describe("Bilibili client", () => {
  it("matches the WBI signature vector regardless of input order and sanitizes values", () => {
    const expected = "bar=514&baz=1919810&foo=114&wts=1702204169&w_rid=6149fdadf571698ca7e6a567265cd0ee";
    expect(encodeWbiParams({ foo: 114, bar: 514, baz: 1919810 }, ...keys, 1702204169)).toBe(expected);
    expect(encodeWbiParams({ baz: 1919810, bar: 514, foo: 114 }, ...keys, 1702204169)).toBe(expected);
    expect(encodeWbiParams({ z: "a!'()*b", a: "x y" }, ...keys, 1))
      .toBe(encodeWbiParams({ a: "x y", z: "ab" }, ...keys, 1));
  });

  it("serializes different endpoints and waits within the configured bounds", async () => {
    let now = 0;
    const timeline: Array<[string, number]> = [];
    const minDelayMs = 30;
    const maxDelayMs = 50;
    const fetchImpl = vi.fn<typeof fetch>(async input => {
      const path = new URL(String(input)).pathname;
      timeline.push([`start ${path}`, now]);
      await Promise.resolve();
      now += 7;
      timeline.push([`end ${path}`, now]);
      return path.endsWith("/view") ? video() : Response.json({ code: 0, data: {} });
    });
    const client = new BiliGatewayClient({
      fetchImpl, minDelayMs, maxDelayMs,
      sleepImpl: async ms => { now += ms; },
      randomImpl: vi.fn(() => 0.5).mockReturnValueOnce(0).mockReturnValueOnce(0.999),
    });
    client.setWbiKeys(...keys);
    await Promise.all([client.getVideoView("BV1"), client.getSeasonsSeriesList("7"),
      client.getReplyMain(42), client.getVideoView("BV2")]);
    const paths = ["/x/web-interface/view", "/x/polymer/web-space/seasons_series_list", "/x/v2/reply/wbi/main", "/x/web-interface/view"];
    expect(timeline.map(([event]) => event)).toEqual(paths.flatMap(path => [`start ${path}`, `end ${path}`]));
    const elapsed = paths.slice(1).map((_, index) => timeline[2 * index + 2][1] - timeline[2 * index + 1][1]);
    expect(elapsed).toEqual([minDelayMs, maxDelayMs, 40]);
  });

  it.each([
    { label: "HTTP 412", risk: () => new Response(null, { status: 412 }), status: 412 },
    { label: "HTTP 429", risk: () => new Response(null, { status: 429 }), status: 429 },
    { label: "code -352", risk: () => Response.json({ code: -352 }), code: -352 },
  ])("trips the global circuit on $label and recovers after cooldown", async ({ risk, status, code }) => {
    let now = 0;
    const fetchImpl = vi.fn<typeof fetch>(async () => video()).mockImplementationOnce(async () => risk());
    const onRiskControl = vi.fn();
    const client = new BiliGatewayClient({
      fetchImpl, onRiskControl, nowImpl: () => now, sleepImpl: async () => {}, circuitCooldownSec: 5,
    });
    const first = client.getVideoView("BV1");
    const queued = client.getVideoView("BV2");
    await Promise.all([
      expect(first).rejects.toBeInstanceOf(BiliRiskControlError),
      expect(first).rejects.toMatchObject({ endpoint: "/x/web-interface/view", status, code }),
      expect(queued).rejects.toBeInstanceOf(BiliRiskControlError),
    ]);
    expect(client.isGlobalCircuitTripped()).toBe(true);
    expect(client.getCooldownRemainingSec()).toBe(5);
    await expect(client.getSeasonsSeriesList("7")).rejects.toBeInstanceOf(BiliRiskControlError);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(onRiskControl).toHaveBeenCalledOnce();

    now += 5_001;
    expect(client.isGlobalCircuitTripped()).toBe(false);
    expect(client.getCooldownRemainingSec()).toBe(0);
    await expect(client.getVideoView("BV1")).resolves.toMatchObject({ status: "ok" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([
    { label: "-403", risk: () => Response.json({ code: -403 }) },
    { label: "HTTP 412", risk: () => new Response(null, { status: 412 }) },
    { label: "-352", risk: () => Response.json({ code: -352 }) },
  ])("isolates two consecutive reply failures ($label) and recovers", async ({ risk }) => {
    let now = 0;
    const fetchImpl = vi.fn<typeof fetch>(async input => new URL(String(input)).pathname.endsWith("/view")
      ? video() : Response.json({ code: 0, data: { replies: [] } }));
    fetchImpl.mockImplementationOnce(async () => risk()).mockImplementationOnce(async () => risk());
    const onRiskControl = vi.fn();
    const client = new BiliGatewayClient({
      fetchImpl, onRiskControl, nowImpl: () => now, sleepImpl: async () => {}, circuitCooldownSec: 5,
    });
    client.setWbiKeys(...keys);
    expect(await client.getReplyMain(42)).toBeNull();
    expect(client.isReplyCircuitTripped()).toBe(false);
    expect(await client.getReplyMain(42)).toBeNull();
    expect(client.isReplyCircuitTripped()).toBe(true);
    expect(client.isGlobalCircuitTripped()).toBe(false);
    expect(onRiskControl).not.toHaveBeenCalled();
    expect(await client.getReplyMain(42)).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await expect(client.getVideoView("BV1")).resolves.toMatchObject({ status: "ok" });

    now += 5_001;
    expect(client.isReplyCircuitTripped()).toBe(false);
    expect(await client.getReplyMain(42)).toEqual({ topReplies: [], hotReplies: [] });
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it.each([
    { label: "ordinary Bilibili error", response: () => Response.json({ code: 12002 }) },
    { label: "HTTP 500", response: () => new Response(null, { status: 500 }), error: "HTTP 500" },
  ])("does not combine reply risk failures separated by $label", async ({ response, error }) => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ code: -403 }))
      .mockResolvedValueOnce(response())
      .mockResolvedValueOnce(Response.json({ code: -352 }));
    const client = new BiliGatewayClient({ fetchImpl, sleepImpl: async () => {} });
    client.setWbiKeys(...keys);
    expect(await client.getReplyMain(42)).toBeNull();
    const ordinaryFailure = client.getReplyMain(42);
    if (error) await expect(ordinaryFailure).rejects.toThrow(error);
    else await expect(ordinaryFailure).resolves.toBeNull();
    expect(await client.getReplyMain(42)).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(client.isReplyCircuitTripped()).toBe(false);
  });

  it.each([-404, 62002, 62004])("recognizes broken video code %i", async code => {
    const client = new BiliGatewayClient({ fetchImpl: async () => Response.json({ code, message: "Gone" }) });
    expect(await client.getVideoView("BV1")).toEqual({ status: "broken", code, message: "Gone" });
  });
});

describe("SMTP alerts", () => {
  const options = { host: "", port: 465, secure: true, user: "", pass: "", from: "gateway@example.test", to: "ops@example.test" };

  it("skips alerts without a configured transport", async () => {
    const notifier = new SmtpAlertNotifier(options);
    expect(notifier.isConfigured()).toBe(false);
    expect(await notifier.sendAlert("cookie_expired", "Expired", "Log in")).toEqual({ sent: false, skippedReason: "not_configured" });
  });

  it("delivers the message and applies cooldown per category", async () => {
    let now = 0;
    const sendMail = vi.fn(async () => {});
    const notifier = new SmtpAlertNotifier({ ...options, transport: { sendMail }, nowImpl: () => now });
    expect(notifier.isConfigured()).toBe(true);
    expect(await notifier.sendAlert("cookie_expired", "Expired", "Log in")).toEqual({ sent: true });
    expect(sendMail).toHaveBeenCalledExactlyOnceWith({ from: options.from, to: options.to, subject: "Expired", text: "Log in" });
    now += ALERT_COOLDOWN_MS.cookie_expired - 1;
    expect(await notifier.sendAlert("cookie_expired", "Duplicate", "Log in")).toEqual({ sent: false, skippedReason: "cooldown" });
    expect(sendMail).toHaveBeenCalledOnce();
    expect(await notifier.sendAlert("risk_control", "Risk", "HTTP 412")).toEqual({ sent: true });
    now++;
    expect(await notifier.sendAlert("cookie_expired", "Expired", "Log in")).toEqual({ sent: true });
    expect(sendMail).toHaveBeenCalledTimes(3);
  });

  it("returns a send error and allows an immediate retry", async () => {
    const error = new Error("SMTP unavailable");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const sendMail = vi.fn(async () => {}).mockRejectedValueOnce(error);
      const notifier = new SmtpAlertNotifier({ ...options, transport: { sendMail } });
      expect(await notifier.sendAlert("risk_control", "Risk", "HTTP 412")).toEqual({ sent: false, skippedReason: "error" });
      expect(warn).toHaveBeenCalledWith("SMTP alert failed:", error);
      expect(await notifier.sendAlert("risk_control", "Risk", "HTTP 412")).toEqual({ sent: true });
      expect(sendMail).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });
});
