import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import type { AppDependencies } from "../app.js";
import { adminAuthMiddleware } from "../middleware/auth.js";
import { deleteChannel, getChannelByUid, updateChannel, upsertChannel } from "../../db/repositories/channels.js";
import { normalizeHttpsUrl } from "../../utils/time.js";
import { deleteSessionsByUid } from "../../db/repositories/sessions.js";
import { deleteAlertChannel, getAlertChannelById, listAlertChannels, upsertAlertChannel,
  type AlertCategory, type AlertChannelConfig, type AlertChannelRow } from "../../db/repositories/alerts.js";
import { deleteSubscription, getDeliveryById, getDeliveryStatsBySubscription, getSubscriptionById,
  listSubscriptions, resetDeliveryForRetry, upsertSubscription, type WebhookSubscriptionRow } from "../../db/repositories/webhooks.js";
import {
  BiliQrLoginManager,
  MultiChannelAlertNotifier,
  QrAuthVerificationError,
  QrSessionNotFoundError,
} from "../../gateway/index.js";
import { buildDefaultRuntimeSettings, isRuntimeSettingKey, RuntimeSettingsManager } from "../../settings/runtime.js";

const numericId = z.union([z.string(), z.number().int().nonnegative().safe()]).transform(String)
  .transform(v => v.trim()).pipe(z.string().regex(/^\d+$/, "Must be a numeric string"));
const channelSchema = z.object({
  uid: numericId, roomId: numericId.optional(), uname: z.string().optional(), faceUrl: z.string().nullable().optional(),
  tags: z.array(z.string()).optional(), enabled: z.boolean().optional(), meta: z.record(z.string(), z.unknown()).optional(),
});
const patchSchema = z.object({ enabled: z.boolean().optional(), uname: z.string().optional(),
  tags: z.array(z.string()).optional(), meta: z.record(z.string(), z.unknown()).optional() });
const httpUrl = z.string().url().refine(v => { try { return ["http:", "https:"].includes(new URL(v).protocol); } catch { return false; } }, "URL must use HTTP or HTTPS");
const webhookSchema = z.object({
  id: z.string().min(1).optional(), name: z.string().min(1), streamerUid: z.string().nullable().optional(),
  url: httpUrl,
  authToken: z.string().nullable().optional(), format: z.enum(["generic", "feishu", "wecom", "dingtalk"]).optional(),
  events: z.array(z.enum(["live_start", "live_update", "live_end"])).optional(), enabled: z.boolean().optional(),
});

const alertCategories = ["cookie_expired", "risk_control"] as const;
const alertChannelFields = {
  categories: z.array(z.enum(alertCategories)).min(1).optional(),
  enabled: z.boolean().optional(),
};
const alertConfigInput = z.record(z.string(), z.unknown());
const alertChannelSchema = z.object({
  id: z.string().min(1).optional(),
  name: z.string().min(1),
  type: z.enum(["smtp", "onebot", "webhook"]),
  config: alertConfigInput,
  ...alertChannelFields,
});
const alertChannelPatchSchema = z.object({
  name: z.string().min(1).optional(),
  config: alertConfigInput.optional(),
  ...alertChannelFields,
});
const alertHttpUrl = httpUrl.refine(value => {
  const url = URL.parse(value);
  return url !== null && !url.username && !url.password;
}, "URL must not contain user info");
const optionalToken = z.string().nullable().transform(token => token || null).optional();
const alertConfigSchemas = {
  smtp: z.object({
    host: z.string().trim().toLowerCase().min(1),
    port: z.number().int().min(1).max(65535).default(465),
    secure: z.boolean().default(true),
    user: z.string().trim().min(1),
    pass: z.string().refine(pass => pass.trim().length > 0, "Password must not be blank"),
    from: z.string().optional(),
    to: z.string().optional(),
  }),
  onebot: z.object({
    apiUrl: alertHttpUrl.refine(value => !/[?#]/.test(URL.parse(value)?.href ?? ""),
      "OneBot URL must not contain a query or fragment"),
    accessToken: optionalToken,
    targetType: z.enum(["private", "group"]),
    targetId: z.union([z.string().regex(/^\d+$/), z.number().int()]).transform(String)
      .refine(id => Number.isSafeInteger(Number(id)) && Number(id) > 0, "Must be a positive safe integer"),
  }),
  webhook: z.object({
    url: alertHttpUrl,
    authToken: optionalToken,
    format: z.enum(["generic", "feishu", "wecom", "dingtalk"]).default("generic"),
  }),
};
const alertSecretKeys = { smtp: "pass", onebot: "accessToken", webhook: "authToken" } as const;
const alertTestSchema = z.object({ subject: z.string().optional(), text: z.string().optional() });
const alertChannelsPath = "/api/v1/admin/alerts/channels";
const alertNotFound = { ok: false, error: "Alert channel not found" };

async function parseBody(c: Context, allowEmpty = false): Promise<{ body: unknown; invalid: false } | { invalid: true }> {
  try {
    if (allowEmpty) {
      const raw = await c.req.text();
      return { body: raw === "" ? {} : JSON.parse(raw), invalid: false };
    }
    return { body: await c.req.json(), invalid: false };
  } catch { return { invalid: true }; }
}
function maskSecret(secret: string | null | undefined): string | null {
  if (!secret) return null;
  return secret.length <= 8 ? "***" : `${secret.slice(0, 4)}...${secret.slice(-4)}`;
}
function maskSubscription(row: WebhookSubscriptionRow) {
  const { auth_token: token, ...safe } = row;
  return { ...safe, hasAuthToken: Boolean(token), authTokenMasked: maskSecret(token) };
}
function parseStoredJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}
const alertCategoryList = z.array(z.enum(alertCategories)).min(1);

function alertDestination(type: AlertChannelRow["type"], config: Record<string, unknown>): string | undefined {
  if (type === "smtp") {
    if (typeof config.host !== "string" || typeof config.user !== "string") return undefined;
    return JSON.stringify([config.host.trim().toLowerCase(), config.port ?? 465, config.secure ?? true, config.user.trim()]);
  }
  const value = type === "onebot" ? config.apiUrl : config.url;
  const url = typeof value === "string" ? URL.parse(value) : null;
  if (!url) return undefined;
  return type === "onebot" ? url.origin + url.pathname.replace(/\/+$/, "") : url.href;
}

function validateAlertConfig(
  type: AlertChannelRow["type"], input: Record<string, unknown>, existing: AlertChannelRow | undefined, patch = false,
) {
  const stored = alertConfigInput.safeParse(existing?.type === type ? parseStoredJson(existing.config_json) : undefined);
  const previous = stored.success ? stored.data : {};
  const config = patch ? { ...previous, ...input } : { ...input };
  const key = alertSecretKeys[type];
  if (input[key] === undefined && existing?.type === type) {
    const destination = alertDestination(type, config);
    config[key] = destination !== undefined && destination === alertDestination(type, previous)
      ? previous[key] : type === "smtp" ? undefined : null;
  }
  return alertConfigSchemas[type].safeParse(config);
}

function maskAlertSecret(secret: string | null | undefined): string | null {
  if (!secret) return null;
  return secret.length <= 12 ? "***" : `${secret.slice(0, 2)}...${secret.slice(-2)}`;
}
function maskAlertChannel(row: AlertChannelRow) {
  const { config_json, categories_json, enabled, ...safe } = row;
  const validated = alertConfigSchemas[row.type].safeParse(parseStoredJson(config_json));
  const categories = alertCategoryList.safeParse(parseStoredJson(categories_json));
  if (!validated.success || !categories.success) {
    return { ...safe, config: null, categories: [], enabled: Boolean(enabled), invalid: true };
  }
  const { pass, accessToken, authToken, ...config } = validated.data as AlertChannelConfig &
    Partial<Record<typeof alertSecretKeys[keyof typeof alertSecretKeys], string | null>>;
  const maskedFields = {
    smtp: { hasPass: Boolean(pass), passMasked: maskAlertSecret(pass) },
    onebot: { hasAccessToken: Boolean(accessToken), accessTokenMasked: maskAlertSecret(accessToken) },
    webhook: { hasAuthToken: Boolean(authToken), authTokenMasked: maskAlertSecret(authToken) },
  };
  return { ...safe, config: { ...config, ...maskedFields[row.type] },
    categories: categories.data, enabled: Boolean(enabled) };
}

export function createAdminRoutes(deps: AppDependencies): Hono {
  const app = new Hono();
  const db = deps.appDb.db;
  const alertNotifier = deps.alertNotifier ?? new MultiChannelAlertNotifier({ db });
  const settingsManager = deps.settingsManager ?? new RuntimeSettingsManager(deps.appDb, buildDefaultRuntimeSettings(deps.config));
  let lastAlertRevision = 0;
  function saveAlertChannel(
    id: string, name: string, type: AlertChannelRow["type"], config: AlertChannelConfig,
    categories: AlertCategory[] | undefined, enabled: boolean | undefined, existing: AlertChannelRow | undefined,
  ) {
    // Keep revisions distinct for writes and delete/recreate operations within one millisecond.
    const previousRevision = existing ? Date.parse(existing.updated_at) : NaN;
    lastAlertRevision = Math.max(Date.now(), lastAlertRevision + 1, (Number.isFinite(previousRevision) ? previousRevision : 0) + 1);
    const now = new Date(lastAlertRevision).toISOString();
    const storedCategories = alertCategoryList.safeParse(existing && parseStoredJson(existing.categories_json));
    const row: AlertChannelRow = {
      id, name, type, config_json: JSON.stringify(config),
      categories_json: JSON.stringify(categories ?? (storedCategories.success ? storedCategories.data : alertCategories)),
      enabled: enabled === undefined ? existing?.enabled ?? 1 : Number(enabled),
      created_at: existing?.created_at ?? now, updated_at: now,
    };
    upsertAlertChannel(db, row);
    return maskAlertChannel(row);
  }
  app.use("/api/v1/admin/*", adminAuthMiddleware(deps.config.adminApiToken));
  app.get("/api/v1/admin/settings", c => c.json({ ok: true, ...settingsManager.getMaskedSnapshot() }));
  app.patch("/api/v1/admin/settings", async c => {
    const parsed = await parseBody(c);
    if (parsed.invalid) return c.json({ ok: false, error: "Invalid JSON body" }, 400);
    const result = settingsManager.patch(parsed.body);
    if (!result.ok) return c.json({ ok: false, error: result.error }, 400);
    return c.json({ ok: true, ...settingsManager.getMaskedSnapshot() });
  });
  app.delete("/api/v1/admin/settings", c => {
    settingsManager.reset();
    return c.json({ ok: true, ...settingsManager.getMaskedSnapshot() });
  });
  app.delete("/api/v1/admin/settings/:key", c => {
    const key = c.req.param("key");
    if (!isRuntimeSettingKey(key)) return c.json({ ok: false, error: `Unknown setting key: ${key}` }, 400);
    const result = settingsManager.patch({ [key]: null });
    if (!result.ok) return c.json({ ok: false, error: result.error }, 400);
    return c.json({ ok: true, ...settingsManager.getMaskedSnapshot() });
  });
  app.get(alertChannelsPath, c => c.json({
    ok: true, items: listAlertChannels(db).map(maskAlertChannel), envSmtpFallback: alertNotifier.getEnvFallbackStatus(),
  }));
  app.post(alertChannelsPath, async c => {
    const parsed = await parseBody(c);
    if (parsed.invalid) return c.json({ ok: false, error: "Invalid JSON body" }, 400);
    const result = alertChannelSchema.safeParse(parsed.body);
    if (!result.success) return c.json({ ok: false, error: result.error.message }, 400);
    const { id = randomUUID(), name, type, categories, enabled, config } = result.data;
    const existing = getAlertChannelById(db, id);
    const validated = validateAlertConfig(type, config, existing);
    if (!validated.success) return c.json({ ok: false, error: validated.error.message }, 400);
    return c.json({ ok: true, item: saveAlertChannel(id, name, type, validated.data, categories, enabled, existing) });
  });
  app.patch(`${alertChannelsPath}/:id`, async c => {
    const id = c.req.param("id");
    const parsed = await parseBody(c);
    if (parsed.invalid) return c.json({ ok: false, error: "Invalid JSON body" }, 400);
    if (parsed.body && typeof parsed.body === "object" && Object.hasOwn(parsed.body, "type")) {
      return c.json({ ok: false, error: "Cannot modify type via PATCH. Use POST to replace the channel." }, 400);
    }
    const existing = getAlertChannelById(db, id);
    if (!existing) return c.json(alertNotFound, 404);
    const result = alertChannelPatchSchema.safeParse(parsed.body);
    if (!result.success) return c.json({ ok: false, error: result.error.message }, 400);
    const { name = existing.name, categories, enabled, config } = result.data;
    const validated = validateAlertConfig(existing.type, config ?? {}, existing, true);
    if (!validated.success) return c.json({ ok: false, error: validated.error.message }, 400);
    return c.json({ ok: true, item: saveAlertChannel(id, name, existing.type, validated.data, categories, enabled, existing) });
  });
  app.delete(`${alertChannelsPath}/:id`, c => {
    if (!deleteAlertChannel(db, c.req.param("id"))) return c.json(alertNotFound, 404);
    return c.json({ ok: true, deleted: true });
  });
  app.post(`${alertChannelsPath}/:id/test`, async c => {
    const parsed = await parseBody(c, true);
    const row = getAlertChannelById(db, c.req.param("id"));
    if (!row) return c.json(alertNotFound, 404);
    if (parsed.invalid) return c.json({ ok: false, error: "Invalid JSON body" }, 400);
    const options = alertTestSchema.safeParse(parsed.body);
    if (!options.success) return c.json({ ok: false, error: options.error.message }, 400);
    const result = await alertNotifier.sendTest(row, options.data);
    if (!result.ok) return c.json({ ok: false, sent: false, error: result.error ?? "Failed to send test alert" }, 502);
    return c.json({ ok: true, sent: true });
  });
  app.post("/api/v1/admin/channels", async c => {
    const parsed = await parseBody(c);
    if (parsed.invalid) return c.json({ ok: false, error: "Invalid JSON body" }, 400);
    const result = channelSchema.safeParse(parsed.body);
    if (!result.success) return c.json({ ok: false, error: result.error.message }, 400);
    const value = result.data;
    const existing = getChannelByUid(db, value.uid);
    const resolved = !value.roomId && !existing?.room_id ? await deps.resolveChannelByUid(value.uid) : null;
    const roomId = value.roomId ?? existing?.room_id ?? resolved?.roomId;
    if (!roomId) return c.json({ ok: false, error: "Unable to resolve roomId for uid" }, 400);
    const now = new Date().toISOString();
    upsertChannel(db, { uid: value.uid, room_id: roomId, uname: value.uname ?? existing?.uname ?? resolved?.uname ?? "",
      face_url: value.faceUrl !== undefined ? normalizeHttpsUrl(value.faceUrl) : existing?.face_url ?? resolved?.faceUrl ?? null,
      face_hash: existing?.face_hash ?? null, enabled: value.enabled === undefined ? existing?.enabled ?? 1 : Number(value.enabled),
      tags_json: value.tags === undefined ? existing?.tags_json ?? "[]" : JSON.stringify(value.tags),
      meta_json: value.meta === undefined ? existing?.meta_json ?? "{}" : JSON.stringify(value.meta),
      created_at: existing?.created_at ?? now, updated_at: now });
    return c.json({ ok: true, item: getChannelByUid(db, value.uid) });
  });
  app.patch("/api/v1/admin/channels/:uid", async c => {
    const uid = c.req.param("uid");
    if (!getChannelByUid(db, uid)) return c.json({ ok: false, error: "Channel not found" }, 404);
    const parsed = await parseBody(c);
    if (parsed.invalid) return c.json({ ok: false, error: "Invalid JSON body" }, 400);
    const result = patchSchema.safeParse(parsed.body);
    if (!result.success) return c.json({ ok: false, error: result.error.message }, 400);
    const v = result.data;
    updateChannel(db, uid, { enabled: v.enabled === undefined ? undefined : Number(v.enabled), uname: v.uname,
      tags_json: v.tags === undefined ? undefined : JSON.stringify(v.tags),
      meta_json: v.meta === undefined ? undefined : JSON.stringify(v.meta), updated_at: new Date().toISOString() });
    return c.json({ ok: true, item: getChannelByUid(db, uid) });
  });
  app.delete("/api/v1/admin/channels/:uid", c => {
    const uid = c.req.param("uid");
    const result = deps.appDb.transaction(() => {
      if (!deleteChannel(db, uid)) return null;
      return { purgedSessions: c.req.query("purgeSessions") === "1" ? deleteSessionsByUid(db, uid) : 0 };
    });
    if (!result) return c.json({ ok: false, error: "Channel not found" }, 404);
    return c.json({ ok: true, deleted: true, ...result });
  });
  app.get("/api/v1/admin/webhooks", c => {
    const stats = new Map(getDeliveryStatsBySubscription(db).map(s => [s.subscriptionId, s]));
    const items = listSubscriptions(db).map(row => {
      const s = stats.get(row.id);
      return { ...maskSubscription(row), pendingDeliveries: s?.pendingDeliveries ?? 0, deadLetterDeliveries: s?.deadLetterDeliveries ?? 0 };
    });
    return c.json({ ok: true, items });
  });
  app.post("/api/v1/admin/webhooks", async c => {
    const parsed = await parseBody(c);
    if (parsed.invalid) return c.json({ ok: false, error: "Invalid JSON body" }, 400);
    const result = webhookSchema.safeParse(parsed.body);
    if (!result.success) return c.json({ ok: false, error: result.error.message }, 400);
    const v = result.data;
    const id = v.id ?? randomUUID();
    const existing = getSubscriptionById(db, id);
    const now = new Date().toISOString();
    const row: WebhookSubscriptionRow = { id, name: v.name, streamer_uid: v.streamerUid === undefined ? existing?.streamer_uid ?? null : v.streamerUid,
      url: v.url, auth_token: v.authToken === undefined ? existing?.auth_token ?? null : v.authToken || null,
      format: v.format ?? existing?.format ?? "generic",
      events_json: v.events === undefined ? existing?.events_json ?? JSON.stringify(["live_start", "live_update", "live_end"]) : JSON.stringify(v.events),
      enabled: v.enabled === undefined ? existing?.enabled ?? 1 : Number(v.enabled), created_at: existing?.created_at ?? now, updated_at: now };
    upsertSubscription(db, row);
    return c.json({ ok: true, item: maskSubscription(row) });
  });
  app.delete("/api/v1/admin/webhooks/:id", c => {
    if (!deleteSubscription(db, c.req.param("id"))) return c.json({ ok: false, error: "Webhook not found" }, 404);
    return c.json({ ok: true, deleted: true });
  });
  app.post("/api/v1/admin/webhooks/deliveries/:id/retry", c => {
    const rawId = c.req.param("id");
    const id = Number(rawId);
    if (!/^\d+$/.test(rawId) || !Number.isSafeInteger(id) || id < 1) return c.json({ ok: false, error: "Invalid delivery id" }, 400);
    if (!getDeliveryById(db, id)) return c.json({ ok: false, error: "Delivery not found" }, 404);
    const now = Date.now();
    if (!resetDeliveryForRetry(db, id, now, new Date(now).toISOString())) return c.json({ ok: false, error: "Delivery cannot be retried" }, 409);
    deps.onDeliveryRetryRequested?.();
    return c.json({ ok: true, deliveryId: id });
  });
  app.post("/api/v1/admin/poll", async c => c.json({ ok: true, ...await deps.triggerPoll(c.req.query("uid")) }));
  app.post("/api/v1/admin/import/danmakus", async c => {
    const parsed = await parseBody(c);
    if (parsed.invalid) return c.json({ ok: false, error: "Invalid JSON body" }, 400);
    const body = parsed.body;
    const streamerUid = body !== null && typeof body === "object" && "streamerUid" in body && typeof body.streamerUid === "string" ? body.streamerUid : undefined;
    try {
      return c.json({ ok: true, ...deps.importDanmakus(body, { streamerUid, maxItems: 2000 }) });
    } catch (error) {
      if (error instanceof Error && /limit|max(?:imum)?|too many|2000/i.test(error.message)) return c.json({ ok: false, error: error.message }, 400);
      throw error;
    }
  });

  const qrLogin = deps.biliQrLogin ?? new BiliQrLoginManager({
    authFile: deps.config.biliAuthFile,
    onAuthSaved: async () => {
      if (deps.biliGateway?.service) {
        await deps.biliGateway.service.getStatus({ refreshAuth: false });
      }
    },
  });

  app.get("/api/v1/admin/bili/auth", async c => {
    try {
      return c.json({ ok: true, ...await qrLogin.getAuthStatus() });
    } catch (error) {
      return c.json({ ok: false, code: "UPSTREAM_ERROR", error: error instanceof Error ? error.message : String(error) }, 502);
    }
  });

  app.post("/api/v1/admin/bili/qr/generate", async c => {
    try {
      return c.json({ ok: true, ...await qrLogin.generate() });
    } catch (error) {
      return c.json({ ok: false, code: "UPSTREAM_ERROR", error: error instanceof Error ? error.message : String(error) }, 502);
    }
  });

  app.post("/api/v1/admin/bili/qr/:sessionId/poll", async c => {
    try {
      return c.json({ ok: true, ...await qrLogin.poll(c.req.param("sessionId")) });
    } catch (error) {
      if (error instanceof QrSessionNotFoundError) {
        return c.json({ ok: false, code: "SESSION_NOT_FOUND", error: error.message }, 404);
      }
      if (error instanceof QrAuthVerificationError) {
        return c.json({ ok: false, code: "AUTH_VERIFY_FAILED", error: error.message }, 502);
      }
      return c.json({ ok: false, code: "UPSTREAM_ERROR", error: error instanceof Error ? error.message : String(error) }, 502);
    }
  });

  app.delete("/api/v1/admin/bili/qr/:sessionId", c => {
    if (!qrLogin.cancel(c.req.param("sessionId"))) {
      return c.json({ ok: false, code: "SESSION_NOT_FOUND", error: "QR login session not found" }, 404);
    }
    return c.json({ ok: true, deleted: true });
  });

  return app;
}
