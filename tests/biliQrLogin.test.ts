import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/api/app.js";
import { loadConfig } from "../src/config.js";
import { createDatabase } from "../src/db/client.js";
import { BiliQrLoginManager, loadBiliAuth, saveBiliAuth } from "../src/gateway/index.js";
import { importDanmakusPayload } from "../src/importer/danmakus.js";

const adminToken = "test-admin-qr-token";
const poller = { lastPollAt: null, lastSuccessAt: null, consecutiveFailures: 0, currentIntervalMs: 45_000 };

let appDb: ReturnType<typeof createDatabase>;
let tempDir: string;

beforeEach(() => {
  appDb = createDatabase(":memory:");
  tempDir = mkdtempSync(path.join(tmpdir(), "tracker-qr-"));
});

afterEach(() => {
  appDb.close();
  rmSync(tempDir, { recursive: true, force: true });
});

function buildFixture(overrides: Partial<ConstructorParameters<typeof BiliQrLoginManager>[0]> = {}) {
  const config = loadConfig({ DATA_DIR: tempDir, ADMIN_API_TOKEN: adminToken });
  let clock = Date.parse("2026-12-09T03:00:00Z");
  const onAuthSaved = vi.fn();
  const qrManager = new BiliQrLoginManager({
    authFile: config.biliAuthFile,
    nowImpl: () => clock,
    onAuthSaved,
    generateQrImpl: vi.fn(async () => ({
      url: "https://passport.bilibili.com/h5-app/passport/login/scan?navhide=1&qrcode_key=mock-key",
      qrcodeKey: "mock-key",
    })),
    pollQrImpl: vi.fn(async () => ({ status: "waiting" as const, message: "未扫码" })),
    checkAuthImpl: vi.fn(async (creds) => (
      creds?.SESSDATA
        ? { state: "valid" as const, uname: "测试账号", mid: 123456 }
        : { state: "none" as const }
    )),
    ...overrides,
  });

  const app = createApp({
    appDb,
    config,
    biliQrLogin: qrManager,
    getPollerStatus: () => poller,
    triggerPoll: async () => ({ polledChannels: 0, results: [], errors: [] }),
    resolveChannelByUid: async () => null,
    importDanmakus: (payload, options) => importDanmakusPayload(appDb, payload, options),
  });

  const authHeader = { Authorization: `Bearer ${adminToken}` };
  return {
    app,
    config,
    authHeader,
    onAuthSaved,
    advanceMs: (ms: number) => { clock += ms; },
  };
}

describe("Admin Bili QR login routes", () => {
  it("requires admin bearer token", async () => {
    const { app } = buildFixture();
    const res = await app.request("/api/v1/admin/bili/qr/generate", { method: "POST" });
    expect(res.status).toBe(401);
  });

  it("reports current auth status without leaking secrets", async () => {
    const { app, config, authHeader } = buildFixture();
    let res = await app.request("/api/v1/admin/bili/auth", { headers: authHeader });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, state: "none" });

    saveBiliAuth(config.biliAuthFile, {
      SESSDATA: "secret-sessdata",
      bili_jct: "secret-jct",
      DedeUserID: "123456",
      buvid3: "b3",
      buvid4: "b4",
      refresh_token: "rt",
      updatedAt: "2026-12-09T02:00:00.000Z",
    });

    res = await app.request("/api/v1/admin/bili/auth", { headers: authHeader });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      ok: true,
      state: "valid",
      uname: "测试账号",
      mid: 123456,
      updatedAt: "2026-12-09T02:00:00.000Z",
    });
    expect(JSON.stringify(body)).not.toContain("secret-sessdata");
  });

  it("generates QR session, polls waiting -> scanned -> confirmed, saves auth and notifies gateway", async () => {
    const pollQrImpl = vi.fn()
      .mockResolvedValueOnce({ status: "waiting", message: "未扫码" })
      .mockResolvedValueOnce({ status: "scanned", message: "已扫码未确认" })
      .mockResolvedValueOnce({
        status: "confirmed",
        credentials: {
          SESSDATA: "fresh-sessdata",
          bili_jct: "fresh-jct",
          DedeUserID: "88888",
          buvid3: "b3",
          buvid4: "b4",
          refresh_token: "fresh-rt",
          updatedAt: "2026-12-09T03:01:00.000Z",
        },
      });

    const { app, config, authHeader, onAuthSaved } = buildFixture({ pollQrImpl });

    const genRes = await app.request("/api/v1/admin/bili/qr/generate", { method: "POST", headers: authHeader });
    expect(genRes.status).toBe(200);
    const genBody = await genRes.json();
    expect(genBody.ok).toBe(true);
    expect(genBody.sessionId).toBeTruthy();
    expect(genBody.url).toContain("passport.bilibili.com");
    expect(genBody.qrDataUrl).toMatch(/^data:image\/png;base64,/);
    expect(genBody.qrSvg).toContain("<svg");
    expect(genBody.expiresInSec).toBe(180);

    const pollUrl = `/api/v1/admin/bili/qr/${genBody.sessionId}/poll`;

    const r1 = await app.request(pollUrl, { method: "POST", headers: authHeader });
    expect(r1.status).toBe(200);
    expect((await r1.json()).status).toBe("waiting");

    const r2 = await app.request(pollUrl, { method: "POST", headers: authHeader });
    expect(r2.status).toBe(200);
    expect((await r2.json()).status).toBe("scanned");

    const r3 = await app.request(pollUrl, { method: "POST", headers: authHeader });
    expect(r3.status).toBe(200);
    const b3 = await r3.json();
    expect(b3).toEqual({
      ok: true,
      status: "confirmed",
      uname: "测试账号",
      mid: 123456,
      updatedAt: "2026-12-09T03:01:00.000Z",
    });
    expect(JSON.stringify(b3)).not.toContain("fresh-sessdata");

    const saved = loadBiliAuth(config.biliAuthFile);
    expect(saved?.SESSDATA).toBe("fresh-sessdata");
    expect(onAuthSaved).toHaveBeenCalledTimes(1);

    // Session is consumed after confirmation.
    const r4 = await app.request(pollUrl, { method: "POST", headers: authHeader });
    expect(r4.status).toBe(404);
  });

  it("does not overwrite existing credentials when verification fails", async () => {
    const pollQrImpl = vi.fn().mockResolvedValueOnce({
      status: "confirmed",
      credentials: {
        SESSDATA: "bad-sessdata",
        bili_jct: "",
        DedeUserID: "",
        buvid3: "",
        buvid4: "",
        refresh_token: "",
        updatedAt: "2026-12-09T03:01:00.000Z",
      },
    });
    const checkAuthImpl = vi.fn().mockResolvedValueOnce({ state: "expired" as const, message: "Invalid cookie" });

    const { app, config, authHeader, onAuthSaved } = buildFixture({ pollQrImpl, checkAuthImpl });
    saveBiliAuth(config.biliAuthFile, {
      SESSDATA: "old-valid-sessdata",
      bili_jct: "old-jct",
      DedeUserID: "1",
      buvid3: "",
      buvid4: "",
      refresh_token: "",
      updatedAt: "2026-12-08T00:00:00.000Z",
    });

    const gen = await (await app.request("/api/v1/admin/bili/qr/generate", { method: "POST", headers: authHeader })).json();
    const res = await app.request(`/api/v1/admin/bili/qr/${gen.sessionId}/poll`, { method: "POST", headers: authHeader });
    expect(res.status).toBe(502);
    expect((await res.json()).code).toBe("AUTH_VERIFY_FAILED");
    expect(JSON.parse(readFileSync(config.biliAuthFile, "utf8")).SESSDATA).toBe("old-valid-sessdata");
    expect(onAuthSaved).not.toHaveBeenCalled();
  });

  it("handles local expiration and session cancellation", async () => {
    const { app, authHeader, advanceMs } = buildFixture();

    const gen1 = await (await app.request("/api/v1/admin/bili/qr/generate", { method: "POST", headers: authHeader })).json();
    advanceMs(181_000);
    const expRes = await app.request(`/api/v1/admin/bili/qr/${gen1.sessionId}/poll`, { method: "POST", headers: authHeader });
    expect(expRes.status).toBe(200);
    expect((await expRes.json()).status).toBe("expired");

    const gen2 = await (await app.request("/api/v1/admin/bili/qr/generate", { method: "POST", headers: authHeader })).json();
    const delRes = await app.request(`/api/v1/admin/bili/qr/${gen2.sessionId}`, { method: "DELETE", headers: authHeader });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ ok: true, deleted: true });

    const missingRes = await app.request(`/api/v1/admin/bili/qr/${gen2.sessionId}`, { method: "DELETE", headers: authHeader });
    expect(missingRes.status).toBe(404);
  });
});
