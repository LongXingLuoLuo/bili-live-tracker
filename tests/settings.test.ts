import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/api/app.js";
import { BilibiliClient } from "../src/bili/client.js";
import { loadBiliGatewayConfig, loadConfig } from "../src/config.js";
import { createDatabase } from "../src/db/client.js";
import { upsertAlertChannel } from "../src/db/repositories/alerts.js";
import { BiliGatewayService, MultiChannelAlertNotifier } from "../src/gateway/index.js";
import { buildDefaultRuntimeSettings, RuntimeSettingsManager } from "../src/settings/runtime.js";
import { TrackerScheduler } from "../src/tracker/scheduler.js";
import { WebhookWorker } from "../src/webhook/worker.js";

const tempDirs: string[] = [];
function createTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "bili-tracker-settings-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("externalized config loading", () => {
  it("supports *_FILE secrets, custom COVERS_DIR, DATA_DIR-relative BILI_AUTH_FILE, and new timeout/alert vars", () => {
    const dir = createTempDir();
    const adminFile = path.join(dir, "admin.secret");
    const publicFile = path.join(dir, "public.secret");
    const gwFile = path.join(dir, "gw.secret");
    const smtpFile = path.join(dir, "smtp.secret");
    writeFileSync(adminFile, "admin-from-file\n");
    writeFileSync(publicFile, "public-from-file\r\n");
    writeFileSync(gwFile, "gw-from-file ");
    writeFileSync(smtpFile, "smtp-pass-from-file\n");

    const env: NodeJS.ProcessEnv = {
      DATA_DIR: path.join(dir, "custom-data"),
      COVERS_DIR: path.join(dir, "custom-covers"),
      ADMIN_API_TOKEN_FILE: adminFile,
      PUBLIC_API_KEY_FILE: publicFile,
      BILI_GATEWAY_ENABLED: "true",
      BILI_GATEWAY_TOKEN_FILE: gwFile,
      BILI_BATCH_DELAY_MS: "250",
      BILI_USER_AGENT: "CustomAgent/1.0",
      BILI_GATEWAY_TIMEOUT_MS: "20000",
      ALERT_HTTP_TIMEOUT_MS: "7500",
      ALERT_COOKIE_EXPIRED_COOLDOWN_MS: "3600000",
      ALERT_RISK_CONTROL_COOLDOWN_MS: "600000",
      ALERT_MESSAGE_PREFIX: "[ops]",
      ALERT_SMTP_PASS_FILE: smtpFile,
    };

    const config = loadConfig(env);
    expect(config.adminApiToken).toBe("admin-from-file");
    expect(config.publicApiKey).toBe("public-from-file");
    expect(config.coversDir).toBe(path.join(dir, "custom-covers"));
    expect(config.biliAuthFile).toBe(path.join(dir, "custom-data", "bili-auth.json"));
    expect(config.biliBatchDelayMs).toBe(250);
    expect(config.biliUserAgent).toBe("CustomAgent/1.0");

    const gw = loadBiliGatewayConfig(env);
    expect(gw.biliGatewayToken).toBe("gw-from-file");
    expect(gw.biliAuthFile).toBe(path.join(dir, "custom-data", "bili-auth.json"));
    expect(gw.biliGatewayTimeoutMs).toBe(20000);
    expect(gw.alertHttpTimeoutMs).toBe(7500);
    expect(gw.alertCookieExpiredCooldownMs).toBe(3600000);
    expect(gw.alertRiskControlCooldownMs).toBe(600000);
    expect(gw.alertMessagePrefix).toBe("[ops]");
    expect(gw.alertSmtpPass).toBe("smtp-pass-from-file");

    // Direct env var takes precedence over *_FILE
    expect(loadConfig({ ADMIN_API_TOKEN: "direct-token", ADMIN_API_TOKEN_FILE: adminFile }).adminApiToken).toBe("direct-token");
  });
});

describe("Admin settings API and hot reload", () => {
  const adminToken = "test-admin-secret";
  const authHeaders = { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" };

  it("reads, patches, persists, validates, and resets runtime settings via Admin API", async () => {
    const appDb = createDatabase(":memory:");
    const config = loadConfig({ ADMIN_API_TOKEN: adminToken });
    const defaults = buildDefaultRuntimeSettings(config);
    const settingsManager = new RuntimeSettingsManager(appDb, defaults);
    const onChangeSpy = vi.fn();
    settingsManager.onChange(onChangeSpy);

    const app = createApp({
      appDb,
      config,
      settingsManager,
      getPollerStatus: () => ({ lastPollAt: null, lastSuccessAt: null, consecutiveFailures: 0, currentIntervalMs: 45000 }),
      triggerPoll: vi.fn(),
      resolveChannelByUid: vi.fn(),
      importDanmakus: vi.fn(),
    });

    try {
      // Unauthenticated rejected
      const unauth = await app.request("/api/v1/admin/settings");
      expect(unauth.status).toBe(401);

      // Initial GET returns env defaults
      const initialRes = await app.request("/api/v1/admin/settings", { headers: { Authorization: `Bearer ${adminToken}` } });
      expect(initialRes.status).toBe(200);
      const initial = await initialRes.json();
      expect(initial.ok).toBe(true);
      expect(initial.values.pollIntervalMs).toBe(45000);
      expect(initial.values.alertMessagePrefix).toBe("[bili-live-tracker]");
      expect(initial.sources.pollIntervalMs).toBe("env");
      expect(initial.overrides).toEqual({});

      // PATCH updates multiple runtime fields including alert & gateway settings
      const patchRes = await app.request("/api/v1/admin/settings", {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({
          pollIntervalMs: 30000,
          downloadCovers: true,
          biliGatewayMinDelayMs: 4000,
          biliGatewayMaxDelayMs: 7000,
          alertRiskControlCooldownMs: 60000,
          alertMessagePrefix: "[prod-alert]",
        }),
      });
      expect(patchRes.status).toBe(200);
      const patched = await patchRes.json();
      expect(patched.values.pollIntervalMs).toBe(30000);
      expect(patched.values.downloadCovers).toBe(true);
      expect(patched.values.biliGatewayMinDelayMs).toBe(4000);
      expect(patched.values.biliGatewayMaxDelayMs).toBe(7000);
      expect(patched.values.alertRiskControlCooldownMs).toBe(60000);
      expect(patched.values.alertMessagePrefix).toBe("[prod-alert]");
      expect(patched.sources.pollIntervalMs).toBe("db");
      expect(patched.sources.sampleIntervalMs).toBe("env");
      expect(onChangeSpy).toHaveBeenCalledTimes(1);

      // Persists across manager reload from SQLite
      const reloaded = new RuntimeSettingsManager(appDb, defaults);
      expect(reloaded.getEffective().pollIntervalMs).toBe(30000);
      expect(reloaded.getEffective().alertMessagePrefix).toBe("[prod-alert]");

      // Rejects invalid range (max < min) and unknown keys
      const badRange = await app.request("/api/v1/admin/settings", {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({ biliGatewayMaxDelayMs: 1000 }),
      });
      expect(badRange.status).toBe(400);

      const unknownKey = await app.request("/api/v1/admin/settings", {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({ host: "0.0.0.0" }),
      });
      expect(unknownKey.status).toBe(400);

      // PATCH with null clears single override back to env default
      const clearOne = await app.request("/api/v1/admin/settings", {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({ pollIntervalMs: null }),
      });
      expect(clearOne.status).toBe(200);
      const afterClearOne = await clearOne.json();
      expect(afterClearOne.values.pollIntervalMs).toBe(45000);
      expect(afterClearOne.sources.pollIntervalMs).toBe("env");
      expect(afterClearOne.sources.downloadCovers).toBe("db");

      // DELETE single key & unknown key
      const badDelete = await app.request("/api/v1/admin/settings/notAKey", {
        method: "DELETE",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(badDelete.status).toBe(400);

      const delOne = await app.request("/api/v1/admin/settings/downloadCovers", {
        method: "DELETE",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(delOne.status).toBe(200);
      expect((await delOne.json()).sources.downloadCovers).toBe("env");

      // DELETE all resets remaining overrides
      const delAll = await app.request("/api/v1/admin/settings", {
        method: "DELETE",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(delAll.status).toBe(200);
      const afterResetAll = await delAll.json();
      expect(afterResetAll.overrides).toEqual({});
      expect(afterResetAll.values.alertMessagePrefix).toBe("[bili-live-tracker]");
    } finally {
      appDb.close();
    }
  });

  it("hot-reloads scheduler, webhook worker, gateway client, and alert notifier options", async () => {
    const appDb = createDatabase(":memory:");
    const config = loadConfig({});
    let nowMs = 1_000_000;

    const biliClient = new BilibiliClient({ timeoutMs: 8000, batchDelayMs: 500 });
    const scheduler = new TrackerScheduler({ appDb, config, biliClient, now: () => nowMs });
    scheduler.updateConfig({ pollIntervalMs: 12000 });
    expect(scheduler.getStatus().currentIntervalMs).toBe(12000);

    const worker = new WebhookWorker({ appDb, timeoutMs: 10000, pollIntervalMs: 5000 });
    worker.updateOptions({ timeoutMs: 3000, pollIntervalMs: 2000 });

    const seenUserAgents: string[] = [];
    const gateway = new BiliGatewayService({
      credentials: { SESSDATA: "s", bili_jct: "", DedeUserID: "", buvid3: "", buvid4: "", refresh_token: "", updatedAt: "" },
      minDelayMs: 0,
      maxDelayMs: 0,
      userAgent: "InitialUA/1.0",
      fetchImpl: (async (_input, init) => {
        const headers = init?.headers as Record<string, string>;
        seenUserAgents.push(headers["User-Agent"]);
        return new Response(JSON.stringify({ code: 0, data: { isLogin: true, mid: 1, uname: "u" } }), { status: 200 });
      }) as typeof fetch,
    });
    await gateway.getStatus({ refreshAuth: true });
    gateway.updateOptions({ userAgent: "UpdatedUA/2.0" });
    await gateway.getStatus({ refreshAuth: true });
    expect(seenUserAgents).toEqual(["InitialUA/1.0", "UpdatedUA/2.0"]);

    // Alert notifier hot-reload: messagePrefix and cooldownMs
    const sentPayloads: Array<{ message?: string }> = [];
    const nowIso = new Date(nowMs).toISOString();
    upsertAlertChannel(appDb.db, {
      id: "qq-group",
      name: "QQ",
      type: "onebot",
      config_json: JSON.stringify({ apiUrl: "http://127.0.0.1:3000", targetType: "group", targetId: "12345" }),
      categories_json: JSON.stringify(["risk_control"]),
      enabled: 1,
      created_at: nowIso,
      updated_at: nowIso,
    });
    const notifier = new MultiChannelAlertNotifier({
      db: appDb.db,
      nowImpl: () => nowMs,
      fetchImpl: (async (_url, init) => {
        sentPayloads.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response(JSON.stringify({ status: "ok", retcode: 0 }), { status: 200 });
      }) as typeof fetch,
    });

    const first = await notifier.sendAlert("risk_control", "Subj", "Body");
    expect(first.sent).toBe(true);
    expect(sentPayloads[0]?.message).toBe("[bili-live-tracker][risk_control] Subj\nBody");

    // Still within default 3h cooldown
    nowMs += 60_000;
    const second = await notifier.sendAlert("risk_control", "Subj", "Body");
    expect(second).toEqual({ sent: false, skippedReason: "cooldown" });

    // Hot-update cooldown to 30s and custom prefix -> alert sends immediately with new prefix
    notifier.updateOptions({ cooldownMs: { risk_control: 30_000 }, messagePrefix: "[custom]" });
    const third = await notifier.sendAlert("risk_control", "Subj", "Body");
    expect(third.sent).toBe(true);
    expect(sentPayloads[1]?.message).toBe("[custom][risk_control] Subj\nBody");

    appDb.close();
  });

  it("hot-toggles BILI_GATEWAY_ENABLED, rotates PUBLIC_API_KEY and BILI_GATEWAY_TOKEN, and masks secrets in API responses", async () => {
    const appDb = createDatabase(":memory:");
    const config = loadConfig({ ADMIN_API_TOKEN: adminToken });
    const defaults = buildDefaultRuntimeSettings(config, { biliGatewayEnabled: false, biliGatewayToken: "" });
    const settingsManager = new RuntimeSettingsManager(appDb, defaults);
    const service = new BiliGatewayService({ credentials: null });

    const app = createApp({
      appDb,
      config,
      settingsManager,
      biliGateway: {
        token: () => settingsManager.getEffective().biliGatewayToken.trim(),
        enabled: () => {
          const s = settingsManager.getEffective();
          return s.biliGatewayEnabled && Boolean(s.biliGatewayToken.trim());
        },
        service,
      },
      getPollerStatus: () => ({ lastPollAt: null, lastSuccessAt: null, consecutiveFailures: 0, currentIntervalMs: 45000 }),
      triggerPoll: vi.fn(),
      resolveChannelByUid: vi.fn(),
      importDanmakus: vi.fn(),
    });

    try {
      // Initially public API is open and gateway is disabled (404 + omitted from /health)
      expect((await app.request("/api/v1/channels")).status).toBe(200);
      expect((await app.request("/api/bili/status")).status).toBe(404);
      const healthBefore = await (await app.request("/health")).json();
      expect(healthBefore.biliGateway).toBeUndefined();

      // Cannot enable gateway without a token
      const enableWithoutToken = await app.request("/api/v1/admin/settings", {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({ biliGatewayEnabled: true }),
      });
      expect(enableWithoutToken.status).toBe(400);

      // Hot-enable gateway with token and set publicApiKey
      const enableRes = await app.request("/api/v1/admin/settings", {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({
          publicApiKey: "pub_secret_123456",
          biliGatewayEnabled: true,
          biliGatewayToken: "gw_secret_987654",
        }),
      });
      expect(enableRes.status).toBe(200);
      const enableBody = await enableRes.json();
      // Secrets are masked, never returned in plaintext
      expect(enableBody.values.publicApiKey).toBe("pub_...3456");
      expect(enableBody.values.biliGatewayToken).toBe("gw_s...7654");
      expect(enableBody.overrides.publicApiKey).toBe("pub_...3456");
      expect(enableBody.secretStatus).toEqual({ hasPublicApiKey: true, hasBiliGatewayToken: true });

      // Public API now requires new key
      expect((await app.request("/api/v1/channels")).status).toBe(401);
      expect((await app.request("/api/v1/channels", { headers: { Authorization: "Bearer pub_secret_123456" } })).status).toBe(200);

      // Gateway is now active and visible in /health
      expect((await app.request("/api/bili/status")).status).toBe(401);
      expect((await app.request("/api/bili/status", { headers: { Authorization: "Bearer gw_secret_987654" } })).status).toBe(200);
      const healthActive = await (await app.request("/health")).json();
      expect(healthActive.biliGateway?.enabled).toBe(true);

      // Cannot clear biliGatewayToken while gateway is enabled
      const clearTokenWhileEnabled = await app.request("/api/v1/admin/settings/biliGatewayToken", {
        method: "DELETE",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(clearTokenWhileEnabled.status).toBe(400);

      // Hot-disable gateway and clear publicApiKey back to open access
      const disableRes = await app.request("/api/v1/admin/settings", {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({ biliGatewayEnabled: false, publicApiKey: "" }),
      });
      expect(disableRes.status).toBe(200);
      expect((await app.request("/api/v1/channels")).status).toBe(200);
      expect((await app.request("/api/bili/status", { headers: { Authorization: "Bearer gw_secret_987654" } })).status).toBe(404);
      const healthAfter = await (await app.request("/health")).json();
      expect(healthAfter.biliGateway).toBeUndefined();
    } finally {
      appDb.close();
    }
  });
});
