import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/api/app.js";
import { loadConfig } from "../src/config.js";
import { createDatabase } from "../src/db/client.js";
import {
  deleteAlertChannel, getAlertChannelById, upsertAlertChannel,
  type AlertCategory, type AlertChannelRow,
} from "../src/db/repositories/alerts.js";
import {
  ALERT_COOLDOWN_MS, MultiChannelAlertNotifier, SmtpAlertNotifier,
} from "../src/gateway/notifier.js";

const path = "/api/v1/admin/alerts/channels";
const adminToken = "alerts-admin-test-token";
const timestamp = "2026-01-01T00:00:00.000Z";
const categories: AlertCategory[] = ["cookie_expired", "risk_control"];
const subject = "Gateway notice";
const message = "Inspect the upstream response.";
const formattedMessage = `[bili-live-tracker][risk_control] ${subject}\n${message}`;
const onebot = {
  apiUrl: "https://napcat.example.test",
  targetType: "private",
  targetId: "12345",
  accessToken: "napcat-example-token",
};
const smtp = {
  host: "smtp.example.test", port: 465, secure: true,
  user: "alerts@example.test", pass: "smtp-example-password",
};
const webhook = {
  url: "https://hooks.example.test/alerts", format: "generic", authToken: "hook-example-token",
};

let appDb: ReturnType<typeof createDatabase>;
beforeEach(() => { appDb = createDatabase(":memory:"); });
afterEach(() => { appDb.close(); });

function addChannel(
  id: string, type: AlertChannelRow["type"], config: object,
  options: { categories?: AlertCategory[]; enabled?: number } = {},
) {
  const row: AlertChannelRow = {
    id, name: id, type, config_json: JSON.stringify(config),
    categories_json: JSON.stringify(options.categories ?? categories),
    enabled: options.enabled ?? 1, created_at: timestamp, updated_at: timestamp,
  };
  upsertAlertChannel(appDb.db, row);
  return row;
}

function fixture() {
  let now = Date.parse(timestamp);
  const nowImpl = () => now;
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ status: "ok", retcode: 0 }));
  const sendMail = vi.fn(async () => {});
  const createSmtpTransport = vi.fn(() => ({ sendMail }));
  const fallbackMail = vi.fn(async () => {});
  const envSmtpFallback = new SmtpAlertNotifier({
    ...smtp, from: "", to: "", transport: { sendMail: fallbackMail }, nowImpl,
  });
  const notifier = new MultiChannelAlertNotifier({
    db: appDb.db, fetchImpl, createSmtpTransport, envSmtpFallback, nowImpl,
  });

  return {
    notifier, fetchImpl, sendMail, createSmtpTransport, fallbackMail,
    send: (category: AlertCategory = "risk_control") => notifier.sendAlert(category, subject, message),
    advance: (ms: number) => { now += ms; },
    requests: () => fetchImpl.mock.calls.map(([url, init]) => ({
      url: String(url), method: init?.method,
      contentType: new Headers(init?.headers).get("content-type"),
      authorization: new Headers(init?.headers).get("authorization"),
      body: JSON.parse(String(init?.body)),
    })),
  };
}

function apiFixture() {
  const downstream = fixture();
  const app = createApp({
    appDb, config: loadConfig({ ADMIN_API_TOKEN: adminToken }), alertNotifier: downstream.notifier,
    getPollerStatus: vi.fn(), triggerPoll: vi.fn(), resolveChannelByUid: vi.fn(), importDanmakus: vi.fn(),
  });

  return {
    ...downstream,
    request: (method: string, suffix = "", body?: object, authenticated = true) => app.request(path + suffix, {
      method,
      headers: {
        ...(authenticated ? { Authorization: `Bearer ${adminToken}` } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  };
}

async function json(response: Response | Promise<Response>, status = 200) {
  const result = await response;
  expect(result.status).toBe(status);
  return result.json();
}

describe("OneBot v11", () => {
  it.each([
    { targetType: "private", target: { user_id: 12345 }, accessToken: onebot.accessToken },
    { targetType: "group", target: { group_id: 12345 }, accessToken: undefined },
  ])("sends a $targetType alert to the matching action", async ({ targetType, target, accessToken }) => {
    const f = fixture();
    addChannel("napcat", "onebot", { ...onebot, apiUrl: onebot.apiUrl + "/bot///", targetType, accessToken });
    f.fetchImpl.mockResolvedValueOnce(Response.json({ status: "async", retcode: 0 }));

    expect(await f.send()).toEqual({ sent: true });
    expect(f.requests()).toEqual([{
      url: `${onebot.apiUrl}/bot/send_${targetType}_msg`, method: "POST", contentType: "application/json",
      authorization: accessToken ? `Bearer ${accessToken}` : null,
      body: { ...target, message: formattedMessage },
    }]);
  });

  it.each([
    ["HTTP 500", () => new Response(null, { status: 500 }), "HTTP 500"],
    ["HTTP 200 HTML", () => new Response("<html>OK</html>"), "OneBot request failed"],
    ["empty response", () => new Response(null), "OneBot request failed"],
    ["empty JSON object", () => Response.json({}), "OneBot request failed"],
    ["string retcode", () => Response.json({ status: "ok", retcode: "0" }), "OneBot request failed"],
    ["status failed", () => Response.json({ status: "failed", retcode: 1400, wording: "Rejected" }),
      "OneBot request failed: Rejected, retcode=1400"],
    ["nonzero retcode", () => Response.json({ status: "ok", retcode: 100 }), "OneBot request failed: retcode=100"],
  ] as const)("rejects %s and allows an immediate retry", async (_label, response, error) => {
    const f = fixture();
    addChannel("napcat", "onebot", onebot);
    f.fetchImpl.mockResolvedValueOnce(response());

    expect(await f.send()).toEqual({ sent: false, skippedReason: "error", error: `napcat: ${error}` });
    expect(await f.send()).toEqual({ sent: true });
    expect(f.fetchImpl.mock.calls).toHaveLength(2);
  });
});

describe("SMTP and webhook delivery", () => {
  it.each([
    { label: "user defaults", config: { ...smtp, from: "" }, from: smtp.user, to: smtp.user },
    {
      label: "explicit addresses", config: { ...smtp, from: "sender@example.test", to: "ops@example.test" },
      from: "sender@example.test", to: "ops@example.test",
    },
  ])("sends SMTP with $label", async ({ config, from, to }) => {
    const f = fixture();
    addChannel("mail", "smtp", config);

    expect(await f.send()).toEqual({ sent: true });
    expect(f.createSmtpTransport.mock.calls).toEqual([[config]]);
    expect(f.sendMail.mock.calls).toEqual([[{ from, to, subject, text: message }]]);
    expect(f.fallbackMail.mock.calls).toHaveLength(0);
  });

  it.each([
    { format: "generic", body: {
      service: "bili-live-tracker", event: "gateway_alert", category: "risk_control", subject, message,
      timestamp,
    } },
    { format: "feishu", body: { msg_type: "text", content: { text: formattedMessage } } },
    { format: "wecom", body: { msgtype: "text", text: { content: formattedMessage } } },
    { format: "dingtalk", body: { msgtype: "text", text: { content: formattedMessage } } },
  ])("posts the $format payload with its bearer token", async ({ format, body }) => {
    const f = fixture();
    addChannel("hook", "webhook", { ...webhook, format });

    expect(await f.send()).toEqual({ sent: true });
    expect(f.requests()).toEqual([{
      url: webhook.url, method: "POST", contentType: "application/json",
      authorization: `Bearer ${webhook.authToken}`, body,
    }]);
  });
});

describe("alert dispatch", () => {
  it("uses env SMTP only while the database has no channels", async () => {
    const f = fixture();
    expect(f.notifier.getEnvFallbackStatus()).toEqual({ configured: true, active: true });
    expect(await f.send()).toEqual({ sent: true });

    addChannel("disabled", "webhook", webhook, { enabled: 0 });
    expect(f.notifier.getEnvFallbackStatus()).toEqual({ configured: true, active: false });
    f.advance(ALERT_COOLDOWN_MS.risk_control);
    expect(await f.send()).toEqual({ sent: false, skippedReason: "not_configured" });
    expect(f.fallbackMail.mock.calls).toHaveLength(1);
    expect(f.fetchImpl.mock.calls).toHaveLength(0);

    deleteAlertChannel(appDb.db, "disabled");
    expect(f.notifier.getEnvFallbackStatus()).toEqual({ configured: true, active: true });
    expect(await f.send()).toEqual({ sent: true });
    expect(f.fallbackMail.mock.calls).toHaveLength(2);
  });

  it("delivers only categories subscribed by the channel", async () => {
    const f = fixture();
    addChannel("risk-only", "webhook", webhook, { categories: ["risk_control"] });

    expect(await f.send("cookie_expired")).toEqual({ sent: false, skippedReason: "not_configured" });
    expect(f.fetchImpl.mock.calls).toHaveLength(0);
    expect(f.fallbackMail.mock.calls).toHaveLength(0);
    expect(await f.send()).toEqual({ sent: true });
    expect(f.fetchImpl.mock.calls).toHaveLength(1);
  });

  it("tracks cooldown separately by channel and category and expires at the boundary", async () => {
    const f = fixture();
    const secondUrl = webhook.url + "/second";
    addChannel("first", "webhook", webhook);
    expect(await f.send()).toEqual({ sent: true });
    expect(await f.send()).toEqual({ sent: false, skippedReason: "cooldown" });

    addChannel("second", "webhook", { ...webhook, url: secondUrl });
    expect(await f.send()).toEqual({ sent: true });
    expect(await f.send("cookie_expired")).toEqual({ sent: true });

    f.advance(ALERT_COOLDOWN_MS.risk_control - 1);
    expect(await f.send()).toEqual({ sent: false, skippedReason: "cooldown" });
    f.advance(1);
    expect(await f.send()).toEqual({ sent: true });
    expect(await f.send("cookie_expired")).toEqual({ sent: false, skippedReason: "cooldown" });
    expect(f.requests().map(({ url, body }) => [url, body.category])).toEqual([
      [webhook.url, "risk_control"], [secondUrl, "risk_control"],
      [webhook.url, "cookie_expired"], [secondUrl, "cookie_expired"],
      [webhook.url, "risk_control"], [secondUrl, "risk_control"],
    ]);
  });

  it("returns sent when one channel fails and another succeeds", async () => {
    const f = fixture();
    const failedUrl = webhook.url + "/failed";
    const workingUrl = webhook.url + "/working";
    addChannel("failed", "webhook", { ...webhook, url: failedUrl });
    addChannel("working", "webhook", { ...webhook, url: workingUrl });
    f.fetchImpl.mockImplementation(async input =>
      String(input) === failedUrl ? new Response(null, { status: 500 }) : new Response(null, { status: 204 }),
    );

    expect(await f.send()).toEqual({ sent: true });
    expect(await f.send()).toEqual({ sent: false, skippedReason: "error", error: "failed: HTTP 500" });
    expect(f.requests().map(({ url }) => url)).toEqual([failedUrl, workingUrl, failedUrl]);
  });

  it("sends tests before and during cooldown without starting or extending it", async () => {
    const f = fixture();
    const row = addChannel("hook", "webhook", webhook);
    expect(await f.notifier.sendTest(row, { subject, text: message })).toEqual({ ok: true });
    expect(await f.send()).toEqual({ sent: true });
    f.advance(ALERT_COOLDOWN_MS.risk_control - 1);
    expect(await f.notifier.sendTest(row)).toEqual({ ok: true });
    expect(await f.send()).toEqual({ sent: false, skippedReason: "cooldown" });
    f.advance(1);
    expect(await f.send()).toEqual({ sent: true });

    expect(f.requests().map(({ body }) => body.category)).toEqual(["test", "risk_control", "test", "risk_control"]);
    expect(f.requests()[0]?.body).toMatchObject({ subject, message });
  });
});

const channelCases = [
  {
    type: "onebot", config: onebot, secretKey: "accessToken", hasKey: "hasAccessToken",
    maskedKey: "accessTokenMasked", mask: "na...en", secret: onebot.accessToken,
  },
  {
    type: "smtp", config: smtp, secretKey: "pass", hasKey: "hasPass",
    maskedKey: "passMasked", mask: "sm...rd", secret: smtp.pass,
  },
  {
    type: "webhook", config: webhook, secretKey: "authToken", hasKey: "hasAuthToken",
    maskedKey: "authTokenMasked", mask: "ho...en", secret: webhook.authToken,
  },
] as const;

describe("admin alert channels API", () => {
  it.each([
    ["GET", ""], ["POST", ""], ["PATCH", "/hook"], ["DELETE", "/hook"], ["POST", "/hook/test"],
  ])("requires admin authentication for %s %s", async (method, suffix) => {
    const f = apiFixture();
    await json(f.request(method, suffix, undefined, false), 401);
    expect(f.fetchImpl.mock.calls).toHaveLength(0);
  });

  it.each(channelCases)("creates, lists and masks a $type channel", async ({
    type, config, secretKey, hasKey, maskedKey, mask, secret,
  }) => {
    const f = apiFixture();
    expect(await json(f.request("GET"))).toEqual({
      ok: true, items: [], envSmtpFallback: { configured: true, active: true },
    });
    const created = await json(f.request("POST", "", { id: type, name: type, type, config, enabled: false }));
    const listed = await json(f.request("GET"));
    expect(listed).toEqual({
      ok: true, items: [created.item], envSmtpFallback: { configured: true, active: false },
    });

    const publicConfig: Record<string, unknown> = { ...config };
    delete publicConfig[secretKey];
    expect(created).toMatchObject({
      ok: true, item: {
        id: type, name: type, type, categories, enabled: false,
        config: { ...publicConfig, [hasKey]: true, [maskedKey]: mask },
      },
    });
    for (const item of [created.item, listed.items[0]]) {
      expect(item.config).not.toHaveProperty(secretKey);
      expect(item).not.toHaveProperty("config_json");
      expect(JSON.stringify(item)).not.toContain(secret);
    }
  });

  it.each(channelCases)("preserves the $type secret during POST upsert and PATCH", async ({ type, config, secretKey }) => {
    const f = apiFixture();
    const publicConfig: Record<string, unknown> = { ...config };
    delete publicConfig[secretKey];
    const original = await json(f.request("POST", "", { id: type, name: "Original", type, config }));
    const equivalentDestination = type === "smtp" ? { host: " SMTP.EXAMPLE.TEST ", user: ` ${smtp.user} ` }
      : type === "onebot" ? { apiUrl: "https://NAPCAT.example.test:443///" }
      : { url: "https://HOOKS.example.test:443/alerts" };
    const updated = await json(f.request("POST", "", {
      id: type, name: "Updated", type, config: { ...publicConfig, ...equivalentDestination },
    }));
    expect(updated.item).toMatchObject({ id: type, name: "Updated", created_at: original.item.created_at });
    const expectedConfig = type === "smtp" ? config : { ...config, ...equivalentDestination };
    expect(JSON.parse(getAlertChannelById(appDb.db, type)!.config_json)).toEqual(expectedConfig);
    const patchConfig = type === "smtp" ? { to: "ops@example.test" }
      : type === "onebot" ? { targetId: 98765 } : { format: "feishu" };
    const { item } = await json(f.request("PATCH", `/${type}`, { enabled: false, config: patchConfig }));
    expect(item).toMatchObject({ id: type, name: "Updated", enabled: false, categories });
    const row = getAlertChannelById(appDb.db, type)!;
    const expectedPatch = type === "onebot" ? { targetId: "98765" } : patchConfig;
    expect(JSON.parse(row.config_json)).toEqual({ ...expectedConfig, ...expectedPatch });
    expect((await json(f.request("GET"))).items).toEqual([item]);
  });

  describe.each(["POST", "PATCH"])("%s destination changes", method => {
    it.each([
      { host: "other.example.test" }, { port: 587 }, { secure: false }, { user: "other@example.test" },
    ])("requires an explicit SMTP password when changing %j", async change => {
      const f = apiFixture();
      addChannel("mail", "smtp", smtp);
      const { pass: _pass, ...publicConfig } = smtp;
      const update = (config: object) => method === "POST"
        ? f.request(method, "", { id: "mail", name: "Mail", type: "smtp", config: { ...publicConfig, ...config } })
        : f.request(method, "/mail", { config });
      await json(update(change), 400);
      expect(JSON.parse(getAlertChannelById(appDb.db, "mail")!.config_json)).toEqual(smtp);
      const { item } = await json(update({ ...change, pass: "123456789012" }));
      expect(item.config.passMasked).toBe("***");
    });

    it.each([
      { type: "onebot", config: onebot, key: "accessToken", change: { apiUrl: onebot.apiUrl + "/other" } },
      { type: "webhook", config: webhook, key: "authToken", change: { url: webhook.url + "?key=new" } },
    ] as const)("clears the old $type token when omitted", async ({ type, config, key, change }) => {
      const f = apiFixture();
      addChannel(type, type, config);
      const update = (fields: object) => {
        const input: Record<string, unknown> = { ...config, ...change };
        delete input[key];
        return method === "POST"
          ? f.request(method, "", { id: type, name: type, type, config: { ...input, ...fields } })
          : f.request(method, `/${type}`, { config: { ...change, ...fields } });
      };
      await json(update({}));
      expect(JSON.parse(getAlertChannelById(appDb.db, type)!.config_json)[key]).toBeNull();
      addChannel(type, type, config);
      await json(update({ [key]: "replacement" }));
      expect(JSON.parse(getAlertChannelById(appDb.db, type)!.config_json)[key]).toBe("replacement");
    });
  });

  it("isolates corrupt rows and repairs inherited categories via POST and PATCH", async () => {
    const f = apiFixture();
    const badConfig = addChannel("bad-config", "webhook", webhook);
    const badCategories = addChannel("bad-categories", "webhook", webhook, { enabled: 0 });
    upsertAlertChannel(appDb.db, { ...badConfig, config_json: "{" });
    upsertAlertChannel(appDb.db, { ...badCategories, categories_json: "{" });
    addChannel("valid", "webhook", webhook);
    const { items } = await json(f.request("GET"));
    expect(items.slice(0, 2)).toEqual([badCategories, badConfig].map(row => ({
      id: row.id, name: row.name, type: row.type, config: null, categories: [],
      enabled: Boolean(row.enabled), invalid: true, created_at: timestamp, updated_at: timestamp,
    })));
    expect(items[2]).toMatchObject({ id: "valid", categories });
    for (const method of ["POST", "PATCH"]) {
      upsertAlertChannel(appDb.db, { ...badCategories, categories_json: "{" });
      const { item } = await json(method === "POST"
        ? f.request(method, "", { id: badCategories.id, name: "Repaired", type: "webhook", config: webhook })
        : f.request(method, `/${badCategories.id}`, { name: "Repaired" }));
      expect(item.categories).toEqual(categories);
      expect(item).not.toHaveProperty("invalid");
    }
  });

  it("releases cooldown after updating or recreating a channel in the same millisecond", async () => {
    const f = apiFixture();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(timestamp));
    try {
      const payload = { id: "hook", name: "Hook", type: "webhook", config: webhook };
      await json(f.request("POST", "", payload));
      expect(await f.send()).toEqual({ sent: true });
      expect(await f.send()).toEqual({ sent: false, skippedReason: "cooldown" });
      const url = webhook.url + "/updated";
      await json(f.request("PATCH", "/hook", { config: { url } }));
      expect(await f.send()).toEqual({ sent: true });
      await json(f.request("DELETE", "/hook"));
      await json(f.request("POST", "", payload));
      expect(await f.send()).toEqual({ sent: true });
      expect(f.requests().map(request => request.url)).toEqual([webhook.url, url, webhook.url]);
    } finally {
      clock.mockRestore();
    }
  });

  it.each(["smtp", "webhook", null])("rejects PATCH containing type=%s", async type => {
    const f = apiFixture();
    const original = addChannel("hook", "webhook", webhook);
    expect(await json(f.request("PATCH", "/hook", { type }), 400)).toMatchObject({
      error: expect.stringContaining("Use POST"),
    });
    expect(getAlertChannelById(appDb.db, "hook")).toEqual(original);
  });

  it.each([
    { type: "onebot", config: onebot, key: "accessToken", hasKey: "hasAccessToken", maskedKey: "accessTokenMasked" },
    { type: "webhook", config: webhook, key: "authToken", hasKey: "hasAuthToken", maskedKey: "authTokenMasked" },
  ])("clears $key with null or an empty string via POST and PATCH", async ({ type, config, key, hasKey, maskedKey }) => {
    const f = apiFixture();
    for (const method of ["POST", "PATCH"]) {
      for (const value of [null, ""]) {
        const payload = { id: type, name: type, type, config };
        await json(f.request("POST", "", payload));
        const change = { [key]: value };
        const { item } = await json(method === "POST"
          ? f.request(method, "", { ...payload, config: { ...config, ...change } })
          : f.request(method, `/${type}`, { config: change }));
        expect(item.config).toMatchObject({ [hasKey]: false, [maskedKey]: null });
        expect(item.config).not.toHaveProperty(key);
        expect(JSON.parse(getAlertChannelById(appDb.db, type)!.config_json)[key]).toBeNull();
      }
    }
  });

  it("rejects clearing the SMTP password and preserves the saved configuration", async () => {
    const f = apiFixture();
    const payload = { id: "mail", name: "Mail", type: "smtp", config: smtp };
    await json(f.request("POST", "", payload));
    expect(await json(f.request("POST", "", { ...payload, config: { ...smtp, pass: "" } }), 400))
      .toMatchObject({ ok: false });
    expect(await json(f.request("PATCH", "/mail", { config: { pass: "" } }), 400))
      .toMatchObject({ ok: false });
    expect(JSON.parse(getAlertChannelById(appDb.db, "mail")!.config_json)).toEqual(smtp);
  });

  it.each([
    { type: "onebot", config: { ...onebot, targetId: "not-a-number" } },
    { type: "onebot", config: { ...onebot, apiUrl: "ftp://napcat.example.test" } },
    { type: "onebot", config: { ...onebot, apiUrl: "invalid" } },
    { type: "onebot", config: { ...onebot, apiUrl: onebot.apiUrl + "?token=secret" } },
    { type: "onebot", config: { ...onebot, apiUrl: onebot.apiUrl + "#section" } },
    { type: "onebot", config: { ...onebot, apiUrl: "https://user@napcat.example.test" } },
    { type: "webhook", config: { ...webhook, url: "https://:secret@hooks.example.test/alerts" } },
    { type: "webhook", config: { ...webhook, url: "ftp://hooks.example.test" } },
    { type: "webhook", config: webhook, categories: [] },
  ])("rejects invalid $type input ($#)", async (input) => {
    const f = apiFixture();
    expect(await json(f.request("POST", "", { ...input, id: "invalid", name: "Invalid" }), 400))
      .toMatchObject({ ok: false, error: expect.any(String) });
    expect((await json(f.request("GET"))).items).toEqual([]);
  });

  it("rejects an empty category list on PATCH", async () => {
    const f = apiFixture();
    addChannel("hook", "webhook", webhook);
    expect(await json(f.request("PATCH", "/hook", { categories: [] }), 400)).toMatchObject({ ok: false });
    expect((await json(f.request("GET"))).items[0].categories).toEqual(categories);
  });

  it.each([
    ["PATCH", "/missing"], ["POST", "/missing/test"], ["DELETE", "/missing"],
  ])("returns 404 for %s on a missing channel", async (method, suffix) => {
    const f = apiFixture();
    expect(await json(f.request(method, suffix, method === "PATCH" ? {} : undefined), 404))
      .toEqual({ ok: false, error: "Alert channel not found" });
  });

  it("sends a test with an empty body and returns a 502 on downstream failure", async () => {
    const f = apiFixture();
    await json(f.request("POST", "", { id: "napcat", name: "NapCat", type: "onebot", config: onebot }));
    expect(await json(f.request("POST", "/napcat/test"))).toEqual({ ok: true, sent: true });
    expect(f.requests()[0]?.body).toEqual({
      user_id: 12345,
      message: "[bili-live-tracker][test] Bili Live Tracker Test Alert\nThis is a test alert from bili-live-tracker.",
    });

    f.fetchImpl.mockResolvedValueOnce(Response.json({ status: "failed", retcode: 1400, wording: "Rejected" }));
    expect(await json(f.request("POST", "/napcat/test", { subject, text: message }), 502)).toEqual({
      ok: false, sent: false, error: "OneBot request failed: Rejected, retcode=1400",
    });
    expect(f.requests()[1]?.body.message).toBe(`[bili-live-tracker][test] ${subject}\n${message}`);
  });

  it("deletes a channel, restores env fallback and returns 404 when deleted again", async () => {
    const f = apiFixture();
    await json(f.request("POST", "", { id: "hook", name: "Hook", type: "webhook", config: webhook }));
    expect(await json(f.request("DELETE", "/hook"))).toEqual({ ok: true, deleted: true });
    expect(await json(f.request("GET"))).toEqual({
      ok: true, items: [], envSmtpFallback: { configured: true, active: true },
    });
    expect(await json(f.request("DELETE", "/hook"), 404)).toEqual({ ok: false, error: "Alert channel not found" });
  });
});
