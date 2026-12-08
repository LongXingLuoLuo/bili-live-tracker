import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import type { AppDependencies } from "../app.js";
import { adminAuthMiddleware } from "../middleware/auth.js";
import { deleteChannel, getChannelByUid, updateChannel, upsertChannel } from "../../db/repositories/channels.js";
import { normalizeHttpsUrl } from "../../utils/time.js";
import { deleteSessionsByUid } from "../../db/repositories/sessions.js";
import { deleteSubscription, getDeliveryById, getDeliveryStatsBySubscription, getSubscriptionById,
  listSubscriptions, resetDeliveryForRetry, upsertSubscription, type WebhookSubscriptionRow } from "../../db/repositories/webhooks.js";

const numericId = z.union([z.string(), z.number().int().nonnegative().safe()]).transform(String)
  .transform(v => v.trim()).pipe(z.string().regex(/^\d+$/, "Must be a numeric string"));
const channelSchema = z.object({
  uid: numericId, roomId: numericId.optional(), uname: z.string().optional(), faceUrl: z.string().nullable().optional(),
  tags: z.array(z.string()).optional(), enabled: z.boolean().optional(), meta: z.record(z.string(), z.unknown()).optional(),
});
const patchSchema = z.object({ enabled: z.boolean().optional(), uname: z.string().optional(),
  tags: z.array(z.string()).optional(), meta: z.record(z.string(), z.unknown()).optional() });
const webhookSchema = z.object({
  id: z.string().min(1).optional(), name: z.string().min(1), streamerUid: z.string().nullable().optional(),
  url: z.string().url().refine(v => { try { return ["http:", "https:"].includes(new URL(v).protocol); } catch { return false; } }, "URL must use HTTP or HTTPS"),
  authToken: z.string().nullable().optional(), format: z.enum(["generic", "feishu", "wecom", "dingtalk"]).optional(),
  events: z.array(z.enum(["live_start", "live_update", "live_end"])).optional(), enabled: z.boolean().optional(),
});

async function parseBody(c: Context): Promise<{ body: unknown; invalid: false } | { invalid: true }> {
  try { return { body: await c.req.json(), invalid: false }; } catch { return { invalid: true }; }
}
function maskSubscription(row: WebhookSubscriptionRow) {
  const { auth_token: token, ...safe } = row;
  return { ...safe, hasAuthToken: !!token, authTokenMasked: token ? (token.length <= 8 ? "***" : `${token.slice(0, 4)}...${token.slice(-4)}`) : null };
}

export function createAdminRoutes(deps: AppDependencies): Hono {
  const app = new Hono();
  const db = deps.appDb.db;
  app.use("/api/v1/admin/*", adminAuthMiddleware(deps.config.adminApiToken));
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
  return app;
}
